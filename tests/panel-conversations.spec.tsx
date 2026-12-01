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
  act(() => root?.unmount()); root = undefined; container?.remove(); vi.restoreAllMocks()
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
