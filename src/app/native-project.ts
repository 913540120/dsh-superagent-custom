/** Mount a registered satellite's native DSH Web application on the operator's existing loopback origin. */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-host-webserver'
import { createHash } from 'node:crypto'
import { request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from 'node:http'
import type { Duplex } from 'node:stream'
import { controllerProject, ProjectControllerError, projectManagementEnabled } from './project-controller.ts'

export const NATIVE_PREFIX = '/orchestrator/native/'
const mux = '/api/remote.mux'
const satellitePort = (port: number) => Number.isInteger(port) && port >= 39100 && port <= 39999

function nativePath(raw: string) {
  // Validate the wire path before URL normalization. Never forward a login exchange or another panel/proxy.
  const mark = raw.indexOf('?')
  const path = mark === -1 ? raw : raw.slice(0, mark)
  const query = mark === -1 ? '' : raw.slice(mark)
  const match = /^\/orchestrator\/native\/([1-9][0-9]{0,18})(\/.*)$/.exec(path)
  if (!match || /[#\\\u0000-\u001f]/.test(raw) || /%25|%2f|%5c/i.test(path)) return
  let decoded: string
  try { decoded = decodeURIComponent(match[2]!) } catch { return }
  const parts = decoded.slice(1).split('/')
  if (parts.some((part, i) => part === '.' || part === '..' || (!part && i < parts.length - 1)
      || /[\\?#\u0000-\u001f\u007f]/.test(part))) return
  if ([...new URLSearchParams(query).keys()].some(key => /^(?:token|access_token)$/i.test(key))) return
  const route = match[2]!
  if (!(route === '/' || route === '/api' || route === '/open-in-app/apps' || /^\/(?:plugins|assets|api)\//.test(route)
      || /^\/(?:manifest\.webmanifest|favicon(?:-dark)?\.svg)$/.test(route))) return
  return { id: match[1]!, route, upstream: route + query }
}

function selectedHeaders(headers: IncomingHttpHeaders, names: string[]) {
  const selected: Record<string, string> = {}
  for (const name of names) {
    const value = headers[name]
    if (typeof value === 'string') selected[name] = value
  }
  return selected
}

function errorText(status: number): string {
  if (status === 401) return '项目会话需要有效的 DSH 浏览器登录。请返回主面板重新登录。'
  if (status === 403) return '当前浏览器请求无权访问项目会话。'
  if (status === 404) return '此项目会话地址不存在。'
  return '项目运行实例暂时不可用。请返回主面板检查项目状态。'
}

function deny(res: ServerResponse, status: number) {
  if (res.destroyed) return
  if (res.headersSent) { res.destroy(); return }
  res.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store',
    'referrer-policy': 'no-referrer', 'x-content-type-options': 'nosniff' })
  res.end(errorText(status))
}

const failureStatus = (err: unknown) => err instanceof ProjectControllerError ? err.status : 503

/** No source credentials are generated. The satellite checks the same authority-bound cookie on its index and Gateway. */
export function nativeProjectMount(ctx: Context) {
  const upgradeRoutes = new Map<string, () => void>()
  const sockets = new Set<Duplex>()
  // A cold page requests many plugin chunks at once. Share only overlapping ownership lookups, never a stale answer.
  const checking = new Map<string, Promise<number>>()
  let disposed = false

  function resolvePort(id: string): Promise<number> {
    const existing = checking.get(id)
    if (existing) return existing
    const pending = controllerProject(id).then(project => {
      const runtime = project.runtime
      if (project.repositoryId !== id || runtime?.status !== 'online' || runtime.primary !== false
          || !runtime.port || !satellitePort(runtime.port))
        throw new ProjectControllerError(503, 'Project is unavailable')
      return runtime.port
    }).finally(() => checking.delete(id))
    checking.set(id, pending)
    return pending
  }

  function browserHeaders(req: IncomingMessage) {
    if (disposed || !projectManagementEnabled() || ctx.webServer.port !== 3082)
      throw new ProjectControllerError(404, 'No native project mount')
    const { host, origin, cookie } = req.headers
    const site = req.headers['sec-fetch-site']
    if ((host !== '127.0.0.1:3082' && host !== 'localhost:3082') || (origin && origin !== 'http://' + host)
        || (site !== undefined && site !== 'same-origin' && site !== 'none' && !(site === 'same-site' && origin === 'http://' + host)))
      throw new ProjectControllerError(403, 'Invalid request origin')
    const connection = ctx.get('connection') as { browserPeer?: { id: string };
      admit?(req: IncomingMessage): { rejection: number } | { peer: { id: string } } } | undefined
    if (!connection?.admit || !connection.browserPeer?.id) throw new ProjectControllerError(503, 'Native authentication unavailable')
    const admission = connection.admit(req)
    if ('rejection' in admission) throw new ProjectControllerError(admission.rejection, 'DSH rejected request')
    if (admission.peer.id !== connection.browserPeer.id) throw new ProjectControllerError(403, 'Browser owner required')
    // The DSH cookie name is scoped to Host including port. Never send other local app cookies or Authorization.
    const name = 'dsh-auth-' + createHash('sha256').update(host).digest('base64url') + '='
    const credentials = cookie?.split(';').map(part => part.trim()).filter(part => part.startsWith(name))
    if (credentials?.length !== 1) throw new ProjectControllerError(401, 'Missing browser session')
    return { host, cookie: credentials[0]!, ...selectedHeaders(req.headers, ['origin', 'sec-fetch-site']) }
  }

  async function http(req: IncomingMessage, res: ServerResponse) {
    try {
      const headers = browserHeaders(req)
      const path = nativePath(req.url ?? '')
      if (path?.route === '/open-in-app/apps' && req.method !== 'GET') return deny(res, 404)
      if (!path || !(req.method === 'GET' || req.method === 'HEAD' ||
          (req.method === 'POST' && (path.route === '/api' || path.route.startsWith('/api/')))))
        return deny(res, 404)
      const port = await resolvePort(path.id)
      if (disposed || res.destroyed) return deny(res, 503)
      if (path.route === '/' && !upgradeRoutes.has(path.id)) {
        const dispose = ctx.webServer.registerUpgrade({ path: NATIVE_PREFIX + path.id + mux,
          handler: (request, socket, head) => upgrade(path.id, request, socket, head) })
        upgradeRoutes.set(path.id, dispose)
      }
      const target = request({ hostname: '127.0.0.1', port, method: req.method, path: path.upstream, headers: {
        ...headers, ...selectedHeaders(req.headers, ['accept', 'content-type', 'content-length', 'if-none-match', 'range']),
      } }, reply => {
        const status = reply.statusCode ?? 502
        // Never copy a Set-Cookie, cross-mount redirect or a launch/login response into the shared origin.
        if ((status >= 300 && status < 400 && status !== 304) || status === 401 || status === 403 ||
            (path.route === '/' && status >= 400)) {
          reply.resume(); deny(res, status >= 400 ? status : 502); return
        }
        const immutable = (path.route.startsWith('/assets/') || path.route.startsWith('/plugins/')) &&
          reply.headers['cache-control']?.split(',').some(directive => directive.trim() === 'immutable')
        res.writeHead(status, { ...selectedHeaders(reply.headers, ['content-type', 'etag', 'content-range',
          'accept-ranges', 'content-encoding', 'content-security-policy']), 'x-content-type-options': 'nosniff',
          'cache-control': immutable ? 'private, max-age=31536000, immutable' : 'private, no-store', 'referrer-policy': 'no-referrer' })
        reply.once('error', () => res.destroy())
        reply.pipe(res)
      })
      target.on('error', () => deny(res, 503))
      target.setTimeout(120_000, () => target.destroy(new Error('Native request timed out')))
      res.once('close', () => target.destroy())
      req.pipe(target)
    } catch (err) { deny(res, failureStatus(err)) }
  }

  async function upgrade(id: string, req: IncomingMessage, socket: Duplex, head: Buffer) {
    function reject(status: number) {
      if (!socket.destroyed) socket.end('HTTP/1.1 ' + status + ' Rejected\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    }
    try {
      const headers = browserHeaders(req)
      const path = nativePath(req.url ?? '')
      if (path?.id !== id || path.upstream !== mux || req.method !== 'GET' ||
          req.headers.upgrade?.toLowerCase() !== 'websocket' || !req.headers['sec-websocket-key'] ||
          req.headers['sec-websocket-version'] !== '13') return reject(400)
      const port = await resolvePort(id)
      if (disposed || socket.destroyed) return reject(503)
      const target = request({ hostname: '127.0.0.1', port, path: mux, headers: { ...headers,
        connection: 'Upgrade', upgrade: 'websocket',
        ...selectedHeaders(req.headers, ['sec-websocket-key', 'sec-websocket-version', 'sec-websocket-protocol', 'sec-websocket-extensions']),
      } })
      target.setTimeout(15_000, () => target.destroy(new Error('Native upgrade timed out')))
      socket.once('close', () => target.destroy())
      target.once('error', () => reject(503))
      target.once('response', reply => { reply.resume(); reject(reply.statusCode === 401 || reply.statusCode === 403 ? reply.statusCode : 502) })
      target.once('upgrade', (reply, upstream, pending) => {
        if (disposed || socket.destroyed || reply.statusCode !== 101 || reply.headers.upgrade?.toLowerCase() !== 'websocket') {
          upstream.destroy(); reject(502); return
        }
        upstream.setTimeout(0)
        const handshake = selectedHeaders(reply.headers, ['sec-websocket-accept', 'sec-websocket-protocol', 'sec-websocket-extensions'])
        socket.write(['HTTP/1.1 101 Switching Protocols', 'Connection: Upgrade', 'Upgrade: websocket',
          ...Object.entries(handshake).map(([key, value]) => key + ': ' + value), '', ''].join('\r\n'))
        sockets.add(socket)
        socket.once('close', () => { sockets.delete(socket); upstream.destroy() })
        upstream.once('close', () => socket.destroy())
        socket.once('error', () => upstream.destroy())
        upstream.once('error', () => socket.destroy())
        if (head.length) upstream.write(head)
        if (pending.length) socket.write(pending)
        socket.pipe(upstream).pipe(socket)
      })
      target.end()
    } catch (err) { reject(failureStatus(err)) }
  }

  return { http, dispose() {
    disposed = true
    for (const unregister of upgradeRoutes.values()) unregister()
    upgradeRoutes.clear()
    for (const socket of sockets) socket.destroy()
  } }
}
