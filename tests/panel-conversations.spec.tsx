// @vitest-environment jsdom
import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { Project } from '../src/app/api.ts'
import { ProjectConversationFrames, useProjectConversations, type ProjectConversations } from '../src/client/project-conversations.tsx'
import { zh } from '../src/client/locales.ts'
import { translator } from './fixtures/panel.tsx'

const CHANNEL = 'dsh-superagent-native/v1'
const t = translator(zh)
const projects: Project[] = ['primary', 'tft', 'play'].map((name, index) => ({
  repositoryId: String(index + 1), repository: 'owner/' + name, chatId: null, chatName: null,
  runtime: { primary: index === 0, status: 'online', port: index ? 39100 + index : 3082, paused: false },
}))
let root: Root | undefined
let container: HTMLDivElement | undefined
let clients: ProjectConversations
function Harness() {
  clients = useProjectConversations(t)
  return <ProjectConversationFrames clients={clients} t={t} />
}
async function mount() {
  container = document.createElement('div'); document.body.append(container)
  root = createRoot(container)
  await act(async () => { root!.render(<Harness />) })
}
const frame = (id: string) => document.querySelector<HTMLIFrameElement>(`iframe[data-project-id="${id}"]`)!
const visible = () => [...document.querySelectorAll<HTMLIFrameElement>('iframe[data-project-id]')]
  .filter(element => !element.closest('section')!.hidden).map(element => element.dataset.projectId)
async function open(index: number, session = 'same-session', ticket = 'ticket') {
  await act(async () => { await clients.open(projects[index]!, session, ticket) })
}
async function event(id: string, data: object, source: MessageEventSource | null = frame(id)?.contentWindow,
  origin = window.location.origin) {
  await act(async () => {
    window.dispatchEvent(new MessageEvent('message', { origin, source, data: { channel: CHANNEL, projectId: id, ...data } }))
  })
}
const loading = (id: string) => frame(id).closest('section')!.querySelector('.dt-native-loading')

afterEach(() => {
  act(() => root?.unmount()); root = undefined; container?.remove(); vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear()
})

type Lookup = { path: string; projectId: string | null; state: string | null; offset: string | null }
function lookups(answer: (request: Lookup) => unknown | Promise<unknown>) {
  const requests: Lookup[] = []
  vi.stubGlobal('fetch', vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input, window.location.origin)
    const request = { path: url.pathname.replace('/orchestrator/api/', ''),
      projectId: new Headers(init.headers).get('x-orchestrator-project'), state: url.searchParams.get('state'), offset: url.searchParams.get('offset') }
    requests.push(request)
    expect(init.method).toBe('GET')
    const value = await answer(request)
    return value instanceof Response ? value : Response.json(value)
  }))
  return requests
}
const list = (...items: object[]) => ({ items, next_offset: null })
const worker = (id: string, updatedAt = '2026-11-30T02:00:00Z') => ({ id, sessionId: 'worker-' + id, updatedAt })
const stored = (id: string) => 'dsh-superagent/last-conversation/' + id

it('opens a cold project directly from its running Worker and preserves the cached view on later project selections', async () => {
  const requests = lookups(request => request.path === 'tickets' ? list(worker('active-' + request.projectId)) : {})
  await mount()
  await act(async () => { await clients.selectProject(projects[1]!) })
  expect(visible()).toEqual(['2'])
  expect(clients.frames[0]!.hash).toBe('#superagent-worker=active-2&session=worker-active-2')
  expect(requests).toEqual([{ path: 'tickets', projectId: '2', state: 'working', offset: '0' }])
  const secondary = frame('2')
  const post = vi.spyOn(secondary.contentWindow!, 'postMessage')
  await event('2', { type: 'ready' })
  const requestId = clients.frames.find(item => item.project.repositoryId === '2')!.requestId
  await event('2', { type: 'opened', requestId })
  await act(async () => { await clients.selectProject(projects[0]!) })
  const count = requests.length, navigations = post.mock.calls.length
  await act(async () => { await clients.selectProject(projects[1]!) })
  expect(visible()).toEqual(['2'])
  expect(frame('2')).toBe(secondary)
  expect(requests).toHaveLength(count)
  expect(post).toHaveBeenCalledTimes(navigations)
})

it('chooses the most recently updated existing Worker without confusing queued tickets with a usable conversation', async () => {
  lookups(request => request.state === 'working' ? list({ id: 'queued' }) : request.state === 'open'
    ? list(worker('old-open', '2026-11-20T01:00:00Z')) : list(worker('recent-ended')))
  await mount()
  await act(async () => { await clients.selectProject(projects[0]!) })
  expect(clients.frames[0]!.hash).toBe('#superagent-worker=recent-ended&session=worker-recent-ended')
})

it('finds an existing Worker behind a page of tickets that have never received a Session', async () => {
  const requests = lookups(request => request.offset === '0' ? { items: [{ id: 'waiting' }], next_offset: 20 }
    : list(worker('running-next-page')))
  await mount()
  await act(async () => { await clients.selectProject(projects[1]!) })
  expect(requests.map(row => row.offset)).toEqual(['0', '20'])
  expect(clients.frames[0]!.hash).toBe('#superagent-worker=running-next-page&session=worker-running-next-page')
})

it('persists only a verified original conversation and restores it after remount instead of replacing it with the latest Worker', async () => {
  const requests = lookups(request => request.path === 'tickets/original'
    ? { id: 'original', sessionId: 'worker-original', assignments: [] } : list(worker('newest')))
  await mount(); await open(1, 'worker-original', 'original')
  expect(sessionStorage.getItem(stored('2'))).toBeNull()
  await event('2', { type: 'ready' })
  await event('2', { type: 'opened', requestId: clients.frames[0]!.requestId })
  expect(JSON.parse(sessionStorage.getItem(stored('2'))!)).toEqual({ sessionId: 'worker-original', ticketId: 'original' })
  act(() => root!.unmount()); root = undefined; container!.remove()
  await mount()
  await act(async () => { await clients.selectProject(projects[1]!) })
  expect(requests).toEqual([{ path: 'tickets/original', projectId: '2', state: null, offset: null }])
  expect(clients.frames[0]!.hash).toBe('#superagent-worker=original&session=worker-original')
})

it('replaces an obsolete or mismatched saved target with a valid project Worker and uses the Router when no Worker exists', async () => {
  sessionStorage.setItem(stored('2'), JSON.stringify({ sessionId: 'foreign-worker', ticketId: 'old' }))
  lookups(request => request.path === 'tickets/old' ? { id: 'old', sessionId: 'own-worker', assignments: [] }
    : request.path === 'state' ? { masterId: 'router-' + request.projectId }
    : request.projectId === '2' ? list(worker('valid')) : list())
  await mount()
  await act(async () => { await clients.selectProject(projects[1]!) })
  expect(clients.frames[0]!.hash).toBe('#superagent-worker=valid&session=worker-valid')
  await act(async () => { await clients.selectProject(projects[0]!) })
  expect(clients.frames.find(item => item.project.repositoryId === '1')!.hash).toBe('#superagent-master=router-1')
})

it('discards a slow project lookup after a later selection or a return to the management panel', async () => {
  let finish!: (value: object) => void
  const pending = new Promise<object>(resolve => { finish = resolve })
  lookups(request => request.projectId === '1' ? pending : list(worker('second')))
  await mount()
  let first!: Promise<void>
  await act(async () => { first = clients.selectProject(projects[0]!) })
  expect(clients.active).toBe('1')
  await act(async () => { await clients.selectProject(projects[1]!) })
  await act(async () => { finish(list(worker('late-first'))); await first })
  expect(clients.active).toBe('2')
  expect(frame('1')).toBeNull()
  expect(clients.frames[0]!.hash).toBe('#superagent-worker=second&session=worker-second')

  let finishNext!: (value: object) => void
  const next = new Promise<object>(resolve => { finishNext = resolve })
  lookups(() => next)
  await act(async () => { first = clients.selectProject(projects[0]!) })
  await act(async () => { clients.hide() })
  await act(async () => { finishNext(list(worker('hidden-first'))); await first })
  expect(clients.active).toBeUndefined()
  expect(frame('1')).toBeNull()
})

it('keeps a cold lookup failure in the selected project view and permits retry without opening an unrelated conversation', async () => {
  let fail = true
  lookups(() => fail ? new Response('unavailable', { status: 503 }) : list(worker('recovered')))
  await mount()
  await act(async () => { await clients.selectProject(projects[1]!) })
  expect(clients.active).toBe('2')
  expect(clients.selection?.error).toBeTruthy()
  expect(frame('2')).toBeNull()
  fail = false
  await act(async () => { await clients.selectProject(projects[1]!) })
  expect(clients.selection?.error).toBeUndefined()
  expect(clients.frames[0]!.hash).toBe('#superagent-worker=recovered&session=worker-recovered')
})

it('reuses both native documents across project selection and panel visits without changing their src', async () => {
  await mount(); await open(0)
  const primary = frame('1'), primaryWindow = primary.contentWindow
  await open(1)
  const secondary = frame('2'), secondaryWindow = secondary.contentWindow
  expect(visible()).toEqual(['2'])
  expect(primary.getAttribute('src')).toBe('/orchestrator/native/1/?superagent-embed=1')
  expect(secondary.getAttribute('src')).toBe('/orchestrator/native/2/?superagent-embed=2')
  for (let n = 0; n < 3; n++) {
    await act(async () => { clients.select('1') })
    expect(visible()).toEqual(['1'])
    await act(async () => { clients.select('2') })
    expect(visible()).toEqual(['2'])
  }
  await act(async () => { clients.hide() })
  expect(document.querySelector<HTMLElement>('.dt-native-frames')!.hidden).toBe(true)
  await open(0)
  expect(visible()).toEqual(['1'])
  expect(frame('1')).toBe(primary); expect(frame('1').contentWindow).toBe(primaryWindow)
  expect(frame('2')).toBe(secondary); expect(frame('2').contentWindow).toBe(secondaryWindow)
  expect(document.querySelectorAll('iframe')).toHaveLength(2)
  expect([...document.querySelectorAll<HTMLIFrameElement>('iframe')].map(element => element.dataset.projectId)).toEqual(['1', '2'])
})

it('requires the matching origin, source frame, project and navigation request before accepting an acknowledgement', async () => {
  await mount(); await open(1, 'worker-old', 'old')
  const secondary = frame('2')
  const post = vi.spyOn(secondary.contentWindow!, 'postMessage')
  await event('2', { type: 'ready' }, secondary.contentWindow, 'https://other.example')
  await event('2', { type: 'ready' }, window)
  await event('1', { type: 'ready' }, secondary.contentWindow)
  expect(post).not.toHaveBeenCalled()
  await event('2', { type: 'ready' })
  expect(post).toHaveBeenCalledOnce()
  const first = post.mock.calls.at(-1)![0] as { requestId: string; hash: string }
  expect(first.hash).toBe('#superagent-worker=old&session=worker-old')
  expect(post.mock.calls.at(-1)![1]).toBe(window.location.origin)
  await event('2', { type: 'opened', requestId: first.requestId }, window)
  expect(loading('2')).not.toBeNull()

  await open(1, 'worker-new', 'new')
  const latest = post.mock.calls.at(-1)![0] as { requestId: string; hash: string }
  expect(latest.requestId).not.toBe(first.requestId)
  expect(latest.hash).toBe('#superagent-worker=new&session=worker-new')
  expect(frame('2')).toBe(secondary)
  await event('2', { type: 'opened', requestId: first.requestId })
  await event('2', { type: 'error', requestId: first.requestId, error: 'Stale project result' })
  expect(loading('2')).not.toBeNull()
  expect(loading('2')!.textContent).not.toContain('Stale project result')
  await event('2', { type: 'opened', requestId: latest.requestId })
  expect(loading('2')).toBeNull()

  await open(0)
  await event('2', { type: 'error', requestId: latest.requestId, error: 'Hidden project error' })
  expect(visible()).toEqual(['1'])
  expect(frame('1').closest('section')!.textContent).not.toContain('Hidden project error')
})

it('reselects the original Worker on an explicit row click even after native navigation changed the selected conversation', async () => {
  await mount(); await open(0)
  const original = frame('1')
  const post = vi.spyOn(original.contentWindow!, 'postMessage')
  await event('1', { type: 'ready' })
  const first = post.mock.calls.at(-1)![0] as { requestId: string; hash: string }
  await event('1', { type: 'opened', requestId: first.requestId })
  await act(async () => { clients.select('1') })
  expect(post).toHaveBeenCalledTimes(1) // Project resume preserves the view, including its current scroll position.
  await open(0)
  const next = post.mock.calls.at(-1)![0] as { requestId: string; hash: string }
  expect(next.hash).toBe(first.hash)
  expect(next.requestId).not.toBe(first.requestId)
  expect(frame('1')).toBe(original)
})

it('never evicts an unknown or dirty native draft and accepts an eviction signal only from its own frame', async () => {
  await mount(); await open(0); await open(1)
  const primary = frame('1'), secondary = frame('2')
  await act(async () => { await expect(clients.open(projects[2]!, 'worker-three', 'three')).rejects.toThrow(zh.projectConversationDrafts) })
  expect(document.querySelectorAll('iframe')).toHaveLength(2)
  await event('1', { type: 'draft', dirty: true })
  await event('2', { type: 'draft', dirty: true })
  await event('1', { type: 'draft', dirty: false }, secondary.contentWindow)
  await event('2', { type: 'draft', dirty: false }, window)
  await act(async () => { await expect(clients.open(projects[2]!, 'worker-three', 'three')).rejects.toThrow(zh.projectConversationDrafts) })
  expect(frame('1')).toBe(primary); expect(frame('2')).toBe(secondary)

  await event('2', { type: 'draft', dirty: false })
  await open(2, 'worker-three', 'three')
  expect(frame('1')).toBe(primary)
  expect(frame('2')).toBeNull()
  expect(visible()).toEqual(['3'])
  expect(document.querySelectorAll('iframe')).toHaveLength(2)
})

it('refuses to open an offline project without discarding the current client', async () => {
  await mount(); await open(0)
  const original = frame('1')
  const offline: Project = { ...projects[1]!, runtime: { ...projects[1]!.runtime!, status: 'offline' } }
  await act(async () => { await expect(clients.open(offline, 'worker', 'ticket')).rejects.toThrow(zh.projectConversationOffline) })
  expect(frame('1')).toBe(original)
  expect(visible()).toEqual(['1'])
})

it('reselects the verified conversation after a child handshake restarts and ignores acknowledgements from its previous generation', async () => {
  await mount(); await open(0, 'worker-original', 'original')
  const original = frame('1')
  const post = vi.spyOn(original.contentWindow!, 'postMessage')
  await event('1', { type: 'ready' })
  const previous = post.mock.calls.at(-1)![0] as { requestId: string; hash: string }
  await event('1', { type: 'opened', requestId: previous.requestId })
  expect(loading('1')).toBeNull()
  await event('1', { type: 'ready' })
  const fresh = post.mock.calls.at(-1)![0] as { requestId: string; hash: string }
  expect(fresh.requestId).not.toBe(previous.requestId)
  expect(fresh.hash).toBe(previous.hash)
  await event('1', { type: 'error', requestId: previous.requestId, error: 'Previous frame failed' })
  expect(loading('1')!.textContent).not.toContain('Previous frame failed')
  await event('1', { type: 'opened', requestId: fresh.requestId })
  expect(loading('1')).toBeNull()
  expect(frame('1')).toBe(original)
})
