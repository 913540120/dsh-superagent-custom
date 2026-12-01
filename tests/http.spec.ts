import { expect, it, vi } from 'vitest'
import { z } from 'zod'
import { registerHttp } from '../src/app/http.ts'
import { PromptConflict } from '../src/app/prompts.ts'
import { SettingsConflict } from '../src/app/settings.ts'
import type { HttpHost } from '../src/app/http.ts'
import { SettingsSchema } from '../src/policy.ts'
import { SetupError } from '../src/setup.ts'
import * as projects from '../src/app/project-controller.ts'

type Handler = (req: unknown, res: unknown) => Promise<void>
type Headers = Record<string, string | undefined>
/** Mount management HTTP routes on a fake web server and return a request helper that includes default panel headers. */
function serve(runtime: Partial<Record<keyof HttpHost, unknown>>, host = '127.0.0.1', sessionController = {}, port = 3082, workspaceRegistry = {}) {
  let handler: Handler = async () => {}
  const ctx = { sessionController, workspaceRegistry, webServer: { host, port, register: (route: { handler: Handler }) => { handler = route.handler; return () => {} } } }
  registerHttp(ctx as never, { ready: Promise.resolve(), ...runtime } as unknown as HttpHost)
  return async (method: string, path: string, body?: unknown, headers: Headers = {}) => {
    let status = 0, text = ''
    const chunks = body === undefined ? [] : [Buffer.from(typeof body === 'string' ? body : JSON.stringify(body))]
    const sent = Object.fromEntries(Object.entries({ host: `127.0.0.1:${port}`, 'x-orchestrator-request': '1', ...headers }).filter(([,
      value]) => value !== undefined))
    const req = { method, url: `/orchestrator/api/${path}`, headers: sent, async *[Symbol.asyncIterator]() { yield* chunks } }
    await handler(req, { writeHead: (code: number) => { status = code }, end: (data: string) => { text = data } })
    return { status, body: JSON.parse(text) as Record<string, unknown> }
  }
}

it('pages the satellite registry and opens only Workers known to that project', async () => {
  const workerTitles = vi.fn(() => new Map([['mine', 'Current task']]))
  const run = { store: { read: { workerTitles } }, configured: () => true, deployment: { repository: 'owner/tft' } }
  const registry = { list: vi.fn(() => [
    { id: 'a', path: '/a', title: 'Empty', sessionIds: [] },
    { id: 'b', path: '/b', title: 'With Workers', sessionIds: ['manual', 'worker-mine', 'worker-foreign'] },
  ]) }
  vi.stubEnv('DSH_SUPERAGENT_MANAGED_PROJECTS', '1')
  try {
    const satellite = serve(run, '127.0.0.1', {}, 39101, registry)
    expect((await satellite('GET', 'project-workspaces', undefined, { 'x-orchestrator-expected-repository': 'owner/sdk' })).status).toBe(409)
    expect(registry.list).not.toHaveBeenCalled()
    expect((await satellite('GET', 'project-workspaces?limit=1')).body).toEqual({
      items: [{ id: 'a', path: '/a', title: 'Empty', sessions: [] }], next_offset: 1,
    })
    expect((await satellite('GET', 'project-workspaces?offset=1&limit=1')).body).toEqual({
      items: [{ id: 'b', path: '/b', title: 'With Workers', sessions: [{ ticketId: 'mine', sessionId: 'worker-mine', title: 'Current task' }] }], next_offset: null,
    })
    expect(workerTitles.mock.calls).toEqual([[[]], [['mine', 'foreign']]])
    expect((await satellite('POST', 'project-workspaces')).status).toBe(404)
    vi.stubEnv('DSH_SUPERAGENT_MANAGED_PROJECTS', '0')
    expect((await satellite('GET', 'project-workspaces')).status).toBe(404)
  } finally { vi.unstubAllEnvs() }
})

it('filters the managed primary registry to its own Workers before paging, without leaking foreign or empty paths', async () => {
  const workerTitles = vi.fn(() => new Map([['own-a', 'SDK first'], ['own-b', 'SDK second']]))
  const run = { store: { read: { workerTitles } }, configured: () => true, deployment: { repository: 'owner/sdk' } }
  const registry = { list: vi.fn(() => [
    { id: 'foreign', path: '/private/tft', title: 'Legacy TFT', sessionIds: ['worker-foreign'] },
    { id: 'empty', path: '/old/manual', title: 'Old empty', sessionIds: ['manual'] },
    { id: 'a', path: '/sdk/a', title: 'SDK A', sessionIds: ['worker-own-a', 'worker-foreign'] },
    { id: 'foreign-2', path: '/private/other', title: 'Another legacy', sessionIds: ['worker-foreign'] },
    { id: 'b', path: '/sdk/b', title: 'SDK B', sessionIds: ['worker-own-b'] },
  ]) }
  vi.stubEnv('DSH_SUPERAGENT_MANAGED_PROJECTS', '1')
  try {
    const primary = serve(run, '127.0.0.1', {}, 3082, registry)
    expect((await primary('GET', 'project-workspaces?limit=1')).body).toEqual({
      items: [{ id: 'a', path: '/sdk/a', title: 'SDK A', sessions: [{ ticketId: 'own-a', sessionId: 'worker-own-a', title: 'SDK first' }] }],
      next_offset: 1,
    })
    expect((await primary('GET', 'project-workspaces?offset=1&limit=1')).body).toEqual({
      items: [{ id: 'b', path: '/sdk/b', title: 'SDK B', sessions: [{ ticketId: 'own-b', sessionId: 'worker-own-b', title: 'SDK second' }] }],
      next_offset: null,
    })
    expect((await primary('GET', 'project-workspaces?offset=2&limit=1')).body).toEqual({ items: [], next_offset: null })
    expect(workerTitles.mock.calls).toEqual(Array.from({ length: 3 }, () => [['foreign', 'own-a', 'own-b']]))
    workerTitles.mockReturnValueOnce(new Map())
    expect((await primary('GET', 'project-workspaces')).body).toEqual({ items: [], next_offset: null })
    registry.list.mockClear()
    vi.stubEnv('DSH_SUPERAGENT_MANAGED_PROJECTS', '0')
    expect((await primary('GET', 'project-workspaces')).status).toBe(404)
    vi.stubEnv('DSH_SUPERAGENT_MANAGED_PROJECTS', '1')
    expect((await serve({ ...run, configured: () => false }, '127.0.0.1', {}, 3082, registry)('GET', 'project-workspaces')).status).toBe(404)
    expect((await serve(run, '127.0.0.1', {}, 3083, registry)('GET', 'project-workspaces')).status).toBe(404)
    expect(registry.list).not.toHaveBeenCalled()
  } finally { vi.unstubAllEnvs() }
})

it('reads only the project Router and its own tickets, including earlier pages of an archived session', async () => {
  const inspected: string[] = []
  const events = Array.from({ length: 20 }, (_, index) => ({ type: 'user/message',
    data: { role: 'user', content: [{ type: 'text', text: `message ${index}` }] } }))
  const call = serve({ masterId: 'router-b', store: { tickets: { get: (id: string) => id === 'own' ? { id } : undefined } } },
    '127.0.0.1', { inspect: async (id: string) => { inspected.push(id); return { events } } })
  expect((await call('GET', 'sessions/worker-own/history')).body).toMatchObject({ entries: [
    ...events.slice(4).map((_, index) => ({ index: index + 4, role: 'user', text: `message ${index + 4}` })),
  ], before: 4 })
  expect((await call('GET', 'sessions/worker-own/history?before=4')).body).toMatchObject({ entries:
    events.slice(0, 4).map((_, index) => ({ index, text: `message ${index}` })), before: null })
  expect((await call('GET', 'sessions/router-b/history')).status).toBe(200)
  expect((await call('GET', 'sessions/router-a/history')).status).toBe(404)
  expect((await call('GET', 'sessions/worker-other/history')).status).toBe(404)
  expect(inspected).toEqual(['worker-own', 'worker-own', 'router-b'])
})

it('refuses a project mismatch before any forwarded mutation can run', async () => {
  const call = serve({ configured: () => true, deployment: { repository: 'owner/other' } })
  expect((await call('POST', 'executor/pause', { paused: true }, { 'x-orchestrator-expected-repository': 'owner/wanted' })).status).toBe(409)
  expect((await call('GET', 'state', undefined, { 'x-orchestrator-project': 'localhost:3000' })).status).toBe(400)
  expect((await call('GET', 'projects', undefined, { 'x-orchestrator-project': '2' })).status).toBe(400)
})

it('uses the selected project lookup and preserves identity and readiness checks', async () => {
  const project = { repositoryId: '22', repository: 'owner/correct', chatName: 'chat', chatId: 'oc_chat', runtime: {
    status: 'online' as const, port: 3082, primary: true, paused: false,
  } }
  const selected = vi.spyOn(projects, 'controllerProject').mockResolvedValue(project)
  const catalog = vi.spyOn(projects, 'controllerRequest')
  try {
    const call = serve({ configured: () => true, deployment: { repository: project.repository }, models: () => ({}) })
    const get = () => call('GET', 'models', undefined, { 'x-orchestrator-project': '22' })
    expect((await get()).status).toBe(200)
    selected.mockResolvedValueOnce({ ...project, repositoryId: '33' })
    expect((await get()).status).toBe(409)
    selected.mockResolvedValueOnce({ ...project, runtime: { ...project.runtime, status: 'offline', port: null } })
    expect((await get()).status).toBe(503)
    expect(selected.mock.calls).toEqual([['22'], ['22'], ['22']])
    expect(catalog).not.toHaveBeenCalled()
  } finally {
    selected.mockRestore()
    catalog.mockRestore()
  }
})

it('rejects malformed global onboarding before forwarding to the deployment controller', async () => {
  vi.stubEnv('DSH_SUPERAGENT_MANAGED_PROJECTS', '1')
  try {
    const call = serve({})
    const route = 'projects/configure'
    const draft = { repository: 'owner/project', chatId: null, revision: null,
      shared: { chatId: 'oc_group', description: 'Example client', signals: ['example'], allowedUsers: ['ou_user'] } }
    // A null/null binding is valid for first-primary GitHub-only bootstrap;
    // the deployment controller verifies the primary state and refuses unbinding.
    for (const invalid of [{ ...draft, repository: '../project' }, { ...draft, chatId: 'oc_group' },
      { ...draft, shared: { ...draft.shared, allowedUsers: [] } }, { ...draft, socketPath: '/tmp/socket' }]) {
      expect((await call('POST', route, invalid)).status).toBe(400)
    }
    expect((await call('POST', route, draft, { origin: 'https://other.example' })).status).toBe(403)
    expect((await call('POST', route, draft, { 'x-orchestrator-project': '2' })).status).toBe(400)
    expect((await call('GET', 'projects/invalid/receipts')).status).toBe(400)
  } finally { vi.unstubAllEnvs() }
})

it('answers each kind of failure with its own status', async () => {
  const saves: unknown[] = []
  const call = serve({
    store: { tickets: { get: () => undefined }, blockRevision: () => 0 },
    sources: { instances: () => [{ id: 'github' }] },
    settings: { save: async (...args: unknown[]) => {
      saves.push(args)
      if (args[1] === 'stale') throw new SettingsConflict('Settings changed. Reload before saving.')
      if (args[1] === 'invalid') z.object({ maxWorkers: z.number() }).parse({})
      if (args[1] === 'refused') throw new SetupError('agentCliUnset')
      if (args[1] === 'broken') throw new Error('disk full')
      return { saved: true, revision: 1, restarting: false }
    } },
  })
  expect(await call('PUT', 'settings/executor', { value: 'stale', revision: 0 })).toMatchObject({ status: 409 })
  expect(await call('PUT', 'settings/executor', { value: 'invalid', revision: 0 })).toMatchObject({ status: 400, body: { issues: [{ path: 'maxWorkers' }] } })
  expect(await call('PUT', 'settings/source:github', { value: 'refused', revision: 0 })).toMatchObject({ status: 400, body: { setup: { code: 'agentCliUnset', place: 'github' } } })
  expect(await call('PUT', 'settings/executor', { value: 'broken', revision: 0 })).toEqual({ status: 500, body: { error: 'disk full' } })
  // Block names are validated before calling settings.save: reject unknown blocks or non-existent Sources.
  expect(await call('PUT', 'settings/pause', { value: {}, revision: 0 })).toMatchObject({ status: 400 })
  expect(await call('PUT', 'settings/source:feishu', { value: {}, revision: 0 })).toEqual({ status: 404, body: { error: 'Source not found' } })
  expect(saves).toHaveLength(4)
  expect(await call('POST', 'tickets/t9/retry')).toEqual({ status: 404, body: { error: 'Ticket not found' } })
  expect(await call('GET', 'nothing/here')).toEqual({ status: 404, body: { error: 'Unknown operation' } })
  expect(await call('POST', 'executor/pause', 'not json')).toEqual({ status: 400, body: { error: 'The request body is not JSON' } })
})

it('decodes path parameters and parses each route\'s query', async () => {
  const seen: unknown[] = []
  const call = serve({
    store: { settings: () => SettingsSchema.parse({}),
      read: { decisions: (filter: unknown, offset: number, limit: number) => { seen.push({ filter, offset, limit }); return { items: [], more: false } } } },
    links: () => () => ({ url: '', label: { zh: '', en: '' } }),
    engine: { unsubscribe: (key: string) => { seen.push(key); return true } },
    sessions: { delivery: async () => 'injected' },
  })
  expect(await call('POST', `threads/${encodeURIComponent('feishu:oc_1:om/root')}/unsubscribe`)).toMatchObject({ status: 200, body: { context_delivery: 'injected' } })
  // Invalid offsets default to 0, and limits above the route maximum are clamped.
  expect(await call('GET', 'decisions?kind=accept%2Creopen&limit=500&offset=x&window=24h')).toEqual({ status: 200, body: { items: [], next_offset: null } })
  expect(seen).toEqual(['feishu:oc_1:om/root', { filter: { kinds: ['accept', 'reopen'], since: expect.any(String) }, offset: 0, limit: 200 }])
})

it('answers only a same-origin request from the panel on the loopback address', async () => {
  const call = serve({ sessions: { delivery: async () => 'injected' }, engine: { unsubscribe: () => true } })
  const post = (headers: Headers) => call('POST', 'threads/github%3A1/unsubscribe', undefined, headers)
  for (const headers of [{ 'x-orchestrator-request': undefined }, { host: 'evil.example:3082' }, { host: '127.0.0.1:9999' },
    { origin: 'http://evil.example' }, { host: 'localhost:3082', origin: 'http://127.0.0.1:3082' }]) {
    expect(await post(headers), JSON.stringify(headers)).toEqual({ status: 403,
      body: { error: 'Same-origin management request required' } })
  }
  expect(await post({ host: 'localhost:3082', origin: 'http://localhost:3082' })).toMatchObject({ status: 200 })
  // Management routes require a loopback Web server.
  expect(() => serve({}, '0.0.0.0')).toThrow('Orchestrator management requires a loopback Web server')
})

it('answers a prompt save that lost a race with 409, and a settings body over 128 KiB with 400', async () => {
  const saves: unknown[] = []
  const call = serve({
    machine: { promptMaxChars: { get: () => 100_000 } },
    store: { atomic: (work: () => unknown) => work(), blockRevision: () => 0 },
    prompts: { save: () => { throw new PromptConflict('Prompt version changed to 3; compare the latest version before saving') } },
    sessions: { notify: () => {}, delivery: async () => 'injected' },
    settings: { save: async (...args: unknown[]) => { saves.push(args); return { saved: true, revision: 1, restarting: false } } },
  })
  expect(await call('PUT', 'prompts', { config: {}, baseRevision: 2 }))
    .toEqual({ status: 409, body: { error: 'Prompt version changed to 3; compare the latest version before saving' } })
  const value = { prepare: 'x'.repeat(128 * 1024) }
  expect(await call('PUT', 'settings/executor', { value, revision: 0 })).toEqual({ status: 400,
    body: { error: `Request exceeds ${128 * 1024} bytes` } })
  expect(saves).toEqual([])
})
