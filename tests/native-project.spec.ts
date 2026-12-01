import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { WebUpgradeRoute } from '@deepseek-ai/dsh-host-webserver'
import { expect, it, vi } from 'vitest'
import { nativeProjectMount, NATIVE_PREFIX } from '../src/app/native-project.ts'
import * as controller from '../src/app/project-controller.ts'

const host = '127.0.0.1:3082'
const cookie = 'dsh-auth-' + createHash('sha256').update(host).digest('base64url') + '=isolated-test'
const root = NATIVE_PREFIX + '42/'
const mux = root + 'api/remote.mux'

async function listen(server: Server, port: number) {
  await new Promise<void>((resolve, reject) => {
    const failed = (error: Error) => { server.off('listening', ready); reject(error) }
    const ready = () => { server.off('error', failed); resolve() }
    server.once('error', failed).once('listening', ready).listen(port, '127.0.0.1')
  })
  return (server.address() as AddressInfo).port
}

function call(port: number, path: string, headers: Record<string, string> = {}, body?: string) {
  return new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
    const req = request({ hostname: '127.0.0.1', port, path, method: body === undefined ? 'GET' : 'POST', headers: { host, cookie, ...headers } }, res => {
      const chunks: Buffer[] = []
      res.on('data', chunk => chunks.push(chunk)).once('end', () => resolve({
        status: res.statusCode!, headers: res.headers, text: Buffer.concat(chunks).toString(),
      })).once('error', reject)
    })
    req.once('error', reject).end(body)
  })
}

it('opens a cookie-authenticated native index and a live duplex mux on the original browser authority', async () => {
  vi.stubEnv('DSH_SUPERAGENT_MANAGED_PROJECTS', '1')
  const seen: { path: string; headers: IncomingHttpHeaders }[] = []
  let allowSatellite = true
  let html = 'native root'
  let csp: string | undefined
  const target = createServer((req, res) => {
    seen.push({ path: req.url!, headers: req.headers })
    if (!allowSatellite || req.headers.host !== host || req.headers.cookie !== cookie) { res.writeHead(401).end(); return }
    if (req.method === 'POST' && req.url === '/api') { req.pipe(res); return }
    res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': 'unexpected=wrong',
      ...csp ? { 'content-security-policy': csp } : {},
      'cache-control': 'public, max-age=31536000, immutable' }).end(html)
  })
  target.on('upgrade', (req, socket) => {
    seen.push({ path: req.url!, headers: req.headers })
    if (!allowSatellite || req.headers.cookie !== cookie) { socket.end('HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n'); return }
    const key = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64')
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + key + '\r\n\r\n')
    socket.on('data', chunk => socket.write(chunk))
    socket.on('end', () => socket.destroy())
  })
  const routes = new Map<string, WebUpgradeRoute>()
  const mounted = nativeProjectMount({ get: () => ({ browserPeer: { id: 'browser' }, admit: (req: { headers: IncomingHttpHeaders }) =>
    req.headers.cookie === cookie + '-api' ? { peer: { id: 'api' } } :
      req.headers.cookie?.includes(cookie) ? { peer: { id: 'browser' } } : { rejection: 401 } }),
    webServer: { port: 3082, registerUpgrade: (route: WebUpgradeRoute) => {
      routes.set(route.path, route); return () => routes.delete(route.path)
    } } } as never)
  const primary = createServer(mounted.http)
  primary.on('upgrade', (req, socket, head) => {
    const route = routes.get(req.url!)
    if (route) void route.handler(req, socket, head)
    else socket.destroy()
  })
  try {
    let targetPort = 39621
    for (;;) {
      try { await listen(target, targetPort); break }
      catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EADDRINUSE' || ++targetPort > 39640) throw err }
    }
    const project = { repositoryId: '42', repository: 'sample/project', chatId: null, chatName: null,
      runtime: { status: 'online' as const, port: targetPort, primary: false, paused: false } }
    const lookup = vi.spyOn(controller, 'controllerProject').mockResolvedValue(project)
    const port = await listen(primary, 0)
    for (const path of [root + '?token=sensitive', root + 'orchestrator/api/state', root + 'connect', root + '/api',
      root + 'assets/%2e%2e/file', root + 'assets/%252e%252e/file', root + 'api%2fother', root + 'file:///sample',
      root + '?superagent-embed=43', root + '?superagent-embed=42&superagent-embed=42', root + 'api?superagent-embed=42']) {
      expect((await call(port, path)).status, path).toBe(404)
    }
    expect((await call(port, root, { cookie: 'unrelated=1' })).status).toBe(401)
    expect((await call(port, root, { cookie: cookie + '-api' })).status).toBe(403)
    expect((await call(port, root, { origin: 'http://elsewhere' })).status).toBe(403)
    expect((await call(port, root, { 'sec-fetch-site': 'cross-site' })).status).toBe(403)
    expect((await call(port, root, { 'sec-fetch-site': 'same-site' })).status).toBe(403)
    expect(lookup).not.toHaveBeenCalled()
    expect(seen).toHaveLength(0)
    const result = await call(port, root, { cookie: 'other=private; ' + cookie, authorization: 'Bearer private' })
    expect(result).toMatchObject({ status: 200, text: 'native root' })
    expect(result.headers['set-cookie']).toBeUndefined()
    expect(seen[0]).toMatchObject({ path: '/', headers: { host, cookie } })
    expect(seen[0]!.headers.authorization).toBeUndefined()
    expect(result.headers['cache-control']).toContain('no-store')
    html = '<!doctype html><html><head><script type="module" src="./assets/native.js"></script></head><body>native</body></html>'
    csp = "default-src 'self'; script-src 'self'; frame-ancestors 'self'"
    const embed = await call(port, root + '?superagent-embed=42')
    expect(embed.status).toBe(200)
    expect(embed.text).toContain('<head><script src="./assets/superagent-embed.js"></script><script type="module"')
    expect(embed.headers['content-security-policy']).toBe(csp)
    expect(embed.headers['cache-control']).toContain('no-store')
    expect((await call(port, root)).text).toBe(html) // Standalone native deep links remain untouched.
    const countBeforeBootstrap = seen.length
    const bootstrap = await call(port, root + 'assets/superagent-embed.js')
    expect(bootstrap.status).toBe(200)
    expect(bootstrap.headers['content-type']).toContain('text/javascript')
    expect(bootstrap.text).toContain('__dshSuperagentStorageProject')
    expect(seen).toHaveLength(countBeforeBootstrap)
    lookup.mockResolvedValueOnce({ ...project, runtime: { ...project.runtime, primary: true, port: 3082 } })
    expect((await call(port, root + 'assets/superagent-embed.js')).status).toBe(200)
    expect((await call(port, root + 'assets/superagent-embed.js', { cookie: 'unrelated=1' })).status).toBe(401)
    csp = "default-src 'none'"
    expect((await call(port, root + '?superagent-embed=42')).status).toBe(503)
    csp = undefined
    html = '<html><head><meta http-equiv="Content-Security-Policy" content="script-src none"></head></html>'
    expect((await call(port, root + '?superagent-embed=42')).status).toBe(503)
    html = '<html><head></head><body>' + 'x'.repeat(2 * 1024 * 1024) + '</body></html>'
    expect((await call(port, root + '?superagent-embed=42')).status).toBe(503)
    html = 'native root'
    expect((await call(port, root + 'plugins/??example/client.js&rev=0')).headers['cache-control']).toContain('immutable')
    expect((await call(port, root + 'api', { 'content-type': 'application/json' }, '{"client":"RPC"}')).text).toBe('{"client":"RPC"}')
    expect((await call(port, root + 'open-in-app/apps')).status).toBe(200)
    expect((await call(port, root + 'open-in-app/apps', {}, '{}')).status).toBe(404)
    expect((await call(port, root + 'open-in-app/open', {}, '{}')).status).toBe(404)
    expect([...routes.keys()]).toEqual([mux])
    const ws = request({ hostname: '127.0.0.1', port, path: mux, headers: { host, cookie, origin: 'http://' + host,
      connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==' } })
    const upgraded = once(ws, 'upgrade')
    ws.end()
    const [, socket] = await upgraded
    try {
      const bounced = once(socket, 'data')
      socket.write(Buffer.from([0x81, 4, 0x74, 0x65, 0x73, 0x74]))
      expect((await bounced)[0]).toEqual(Buffer.from([0x81, 4, 0x74, 0x65, 0x73, 0x74]))
      expect(seen.at(-1)).toMatchObject({ path: '/api/remote.mux', headers: { host, cookie, origin: 'http://' + host } })
    } finally { socket.destroy() }
    allowSatellite = false
    expect((await call(port, root)).status).toBe(401)
    for (const invalid of [{ ...project, repositoryId: '77' }, { ...project, runtime: { ...project.runtime, primary: true } },
      { ...project, runtime: { ...project.runtime, port: 3456 } }, { ...project, runtime: { ...project.runtime, status: 'offline' as const } }]) {
      const requests = seen.length
      lookup.mockResolvedValueOnce(invalid)
      expect((await call(port, root)).status).toBe(503)
      expect(seen).toHaveLength(requests)
    }
  } finally {
    mounted.dispose()
    primary.closeAllConnections(); target.closeAllConnections()
    await Promise.all([primary, target].map(server => server.listening ? new Promise(resolve => server.close(resolve)) : undefined))
    vi.restoreAllMocks(); vi.unstubAllEnvs()
  }
})
