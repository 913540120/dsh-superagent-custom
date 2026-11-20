import { request } from 'node:http'
import { z } from 'zod'
import type { ApiResponse, Project } from './api.ts'

export const projectManagementEnabled = () => process.env.DSH_SUPERAGENT_MANAGED_PROJECTS === '1'
const socketPath = '/run/superagent-projects.sock'
const endpoints = {
  'GET projects': '/projects', 'GET projects/chats': '/chats',
  'POST projects/register': '/projects/register', 'POST projects/switch': '/projects/switch', 'POST projects/enable': '/projects/enable',
} as const
const repository = z.string().max(140).regex(/^[a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+$/)
const select = z.object({ repository }).strict()
const register = select.extend({ chatId: z.string().max(128).regex(/^oc_[a-zA-Z0-9]+$/) }).strict()

/** An operator-visible validation, conflict, or availability error returned by the project controller. */
export class ProjectControllerError extends Error {
  constructor(readonly status: number, message: string) { super(message) }
}

function requireController(): void {
  if (!projectManagementEnabled()) throw new ProjectControllerError(404, 'Project management is disabled on this deployment.')
}

/** Only registered operations reach the controller. Clients supply data, never a socket, port or command. */
export async function controllerRequest<K extends keyof typeof endpoints>(route: K, value?: unknown): Promise<ApiResponse<K>> {
  requireController()
  const body = route === 'POST projects/register' ? JSON.stringify(register.parse(value))
    : route.startsWith('POST ') ? JSON.stringify(select.parse(value)) : undefined
  return requestController(endpoints[route], body)
}

/** Resolve one registered runtime without probing unrelated services. */
export async function controllerProject(id: string): Promise<Project> {
  requireController()
  return requestController(`/projects/${encodeURIComponent(id)}`)
}

function requestController<T>(path: string, body?: string): Promise<T> {
  return new Promise((resolve, reject) => {
    const fail = () => reject(new ProjectControllerError(503, 'Project controller unavailable.'))
    const req = request({ socketPath, path, method: body ? 'POST' : 'GET',
      headers: body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {} }, res => {
      let size = 0
      const chunks: Buffer[] = []
      res.on('data', (chunk: Buffer) => {
        size += chunk.length
        if (size > 1024 * 1024) req.destroy(new Error('Project response too large'))
        else chunks.push(chunk)
      })
      res.on('error', fail)
      res.on('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString('utf8'))
          if (res.statusCode && res.statusCode >= 200 && res.statusCode < 300) resolve(result as T)
          else reject(new ProjectControllerError(res.statusCode ?? 503, typeof result?.error === 'string' ? result.error : 'Project request failed.'))
        } catch { fail() }
      })
    })
    req.on('error', fail)
    req.setTimeout(120_000, () => req.destroy(new Error('Project request timed out')))
    req.end(body)
  })
}
