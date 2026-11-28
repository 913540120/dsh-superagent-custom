// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import type { Call } from '../src/client/api.ts'
import { compactNativeFrame, installNativeEmbedBridge, nativeEmbedHref, nativeEmbedProject, NATIVE_EMBED_CHANNEL,
  NativeEmbeddedSession, type NativeEmbedWindow } from '../src/client/native-embed.tsx'
import type { NativeHost } from '../src/client/native-session.tsx'
import { zh } from '../src/client/locales.ts'
import { translator } from './fixtures/panel.tsx'

const t = translator(zh)
const projectId = '54'
const worker = 'worker-789'
const hash = '#superagent-worker=789&session=' + worker
function fixture() {
  const events = new window.EventTarget()
  const parent = { postMessage: vi.fn() }
  const location = new URL('http://localhost/orchestrator/native/54/?superagent-embed=54')
  const history = { state: null, replaceState: vi.fn() }
  const frame = { parent, location, history, __dshSuperagentStorageProject: projectId,
    addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) } as unknown as NativeEmbedWindow
  const listeners = new Set<() => void>()
  const subscribe = (listener: () => void) => { listeners.add(listener); return () => { listeners.delete(listener) } }
  const sessions = { phase: 'ready', ids: [worker, 'router'], byId: { [worker]: {}, router: {} } }
  const workspaces = { phase: 'ready', state: 'ready', archivedSessionIds: [] }
  const open = vi.fn()
  const host = { sessions: { list: { getSnapshot: () => sessions, subscribe }, refresh: vi.fn(async () => {}) },
    workspaces: { list: { getSnapshot: () => workspaces, subscribe } }, uiWorkspace: { openSession: open } } as unknown as NativeHost
  const project = { repositoryId: projectId, repository: 'owner/project', runtime: { primary: true } }
  const state = { setup: { accounts: { repository: 'owner/project' } }, masterId: 'router' }
  const ticket = { id: '789', sessionId: worker, assignments: [] }
  const call = vi.fn(async (route: string) => route === 'GET projects' ? { projects: [project] } : route === 'GET state' ? state : ticket) as unknown as Call
  const send = (requestId: string, selectedHash = hash, overrides: Record<string, unknown> = {}, origin = location.origin,
    source: unknown = parent) => events.dispatchEvent(new MessageEvent('message', { origin, source: source as Window,
      data: { channel: NATIVE_EMBED_CHANNEL, type: 'open', projectId, requestId, hash: selectedHash, ...overrides } }))
  return { frame, parent, history, host, sessions, project, state, call, open, send, listeners,
    notify: () => { for (const listener of [...listeners]) listener() } }
}
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); document.body.replaceChildren()
  delete (window as NativeEmbedWindow).__dshSuperagentStorageProject
  delete (window as Window & { __superagentNativeDraftDirty?: () => boolean }).__superagentNativeDraftDirty
})

it('accepts embedded mode only on the matching canonical project mount', () => {
  expect(nativeEmbedHref(projectId)).toBe('/orchestrator/native/54/?superagent-embed=54')
  expect(() => nativeEmbedHref('../54')).toThrow()
  const good = new URL(nativeEmbedHref(projectId), 'http://localhost')
  expect(nativeEmbedProject(good, true)).toBe(projectId)
  expect(nativeEmbedProject(good, false)).toBeUndefined()
  expect(nativeEmbedProject(new URL('/?superagent-embed=54', good), true)).toBeUndefined()
  expect(nativeEmbedProject(new URL('/orchestrator/native/54/?superagent-embed=55', good), true)).toBeUndefined()
  expect(nativeEmbedProject(new URL('/orchestrator/native/54/?superagent-embed=54&superagent-embed=54', good), true)).toBeUndefined()
})

it('opens a verified primary-host worker without reloading; rejects non-parent, cross-origin and cross-project commands', async () => {
  const f = fixture()
  const bridge = installNativeEmbedBridge(f.host, f.call, projectId, t, f.frame)
  try {
    expect(f.parent.postMessage).toHaveBeenCalledExactlyOnceWith({ channel: NATIVE_EMBED_CHANNEL, type: 'ready', projectId }, 'http://localhost')
    f.send('other-window', hash, {}, 'http://localhost', {})
    f.send('other-origin', hash, {}, 'https://attacker.invalid')
    f.send('other-project', hash, { projectId: '55' })
    f.send('other-protocol', hash, { channel: 'unrelated' })
    f.send('bad token!')
    expect(f.call).not.toHaveBeenCalled()
    f.send('nav-1')
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledExactlyOnceWith(worker))
    expect(f.history.replaceState).toHaveBeenCalledExactlyOnceWith(null, '', '/orchestrator/native/54/?superagent-embed=54' + hash)
    expect(f.parent.postMessage).toHaveBeenLastCalledWith({ channel: NATIVE_EMBED_CHANNEL, type: 'opened', projectId, requestId: 'nav-1' }, 'http://localhost')
  } finally { bridge.dispose() }
})

it('fails closed before ready if the early project storage isolation did not load', () => {
  const f = fixture()
  f.frame.__dshSuperagentStorageProject = '55'
  expect(() => installNativeEmbedBridge(f.host, f.call, projectId, t, f.frame)).toThrow(zh.nativeEmbedIsolationUnavailable)
  expect(f.parent.postMessage).not.toHaveBeenCalled()
  expect(f.call).not.toHaveBeenCalled()
})

it('supersedes a delayed request and never opens or acknowledges its stale worker', async () => {
  const f = fixture()
  f.sessions.phase = 'pending'
  const bridge = installNativeEmbedBridge(f.host, f.call, projectId, t, f.frame)
  try {
    f.send('first'); f.send('first')
    await vi.waitFor(() => expect(f.listeners.size).toBeGreaterThan(0))
    expect(f.call).toHaveBeenCalledTimes(3)
    f.send('second', '#superagent-master=router')
    await vi.waitFor(() => expect(f.call).toHaveBeenCalledTimes(5))
    f.sessions.phase = 'ready'; f.notify()
    await vi.waitFor(() => expect(f.open).toHaveBeenCalledExactlyOnceWith('router'))
    expect(f.parent.postMessage.mock.calls.map(([message]) => message).filter(message => message.type === 'opened'))
      .toEqual([{ channel: NATIVE_EMBED_CHANNEL, type: 'opened', projectId, requestId: 'second' }])
    expect(f.listeners.size).toBe(0)
    bridge.dispose()
    f.send('after-dispose')
    expect(f.call).toHaveBeenCalledTimes(5)
  } finally { bridge.dispose() }
})

it('reports a bounded timeout and a precise ownership failure without selecting any fallback conversation', async () => {
  vi.useFakeTimers()
  const f = fixture()
  f.sessions.phase = 'pending'
  const bridge = installNativeEmbedBridge(f.host, f.call, projectId, t, f.frame)
  try {
    f.send('timeout')
    await vi.advanceTimersByTimeAsync(30_001)
    expect(f.parent.postMessage).toHaveBeenLastCalledWith({ channel: NATIVE_EMBED_CHANNEL, type: 'error', projectId,
      requestId: 'timeout', error: zh.nativeOpenTimeout }, 'http://localhost')
    expect(f.listeners.size).toBe(0)
    expect(f.open).not.toHaveBeenCalled()
    f.state.setup.accounts.repository = 'foreign/repo'
    f.send('mismatch')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.parent.postMessage).toHaveBeenLastCalledWith({ channel: NATIVE_EMBED_CHANNEL, type: 'error', projectId,
      requestId: 'mismatch', error: zh.nativeProjectMismatch }, 'http://localhost')
    expect(f.open).not.toHaveBeenCalled()
  } finally { bridge.dispose() }
})

it('removes only the embedded left track and preserves right-panel geometry through native layout updates', async () => {
  document.body.innerHTML = '<div style="grid-template-columns:280px minmax(0px, 1fr) minmax(0px, 420px)"><div></div><main></main><aside></aside><div data-shell-overlay></div></div>'
  const frame = document.body.firstElementChild as HTMLElement
  const restore = compactNativeFrame(document)
  expect(frame.style.gridTemplateColumns).toBe('0px minmax(0px, 1fr) minmax(0px, 420px)')
  expect(frame.firstElementChild?.hasAttribute('data-superagent-native-sidebar')).toBe(true)
  frame.style.gridTemplateColumns = '300px minmax(400px, 1fr) minmax(0px, 500px)'
  await vi.waitFor(() => expect(frame.style.gridTemplateColumns).toBe('0px minmax(400px, 1fr) minmax(0px, 500px)'))
  restore()
  expect(frame.style.gridTemplateColumns).toBe('300px minmax(400px, 1fr) minmax(0px, 500px)')
  expect(frame.hasAttribute('data-superagent-native-frame')).toBe(false)
})

it('does not announce ready without isolation, and protects both saved drafts and not-yet-persisted editor input', async () => {
  const f = fixture()
  const outbound = vi.spyOn(window, 'postMessage').mockImplementation(() => {})
  const container = document.createElement('div'); document.body.append(container)
  const root = createRoot(container)
  const nativeWindow = window as NativeEmbedWindow & { __superagentNativeDraftDirty?: () => boolean }
  try {
    await act(async () => { root.render(<NativeEmbeddedSession projectId={projectId} host={f.host} t={t} />) })
    expect(outbound).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(zh.nativeEmbedIsolationUnavailable)
    nativeWindow.__dshSuperagentStorageProject = projectId
    let savedDirty = true
    nativeWindow.__superagentNativeDraftDirty = () => savedDirty
    await act(async () => { root.render(<NativeEmbeddedSession projectId={projectId} host={f.host} t={t} />) })
    expect(outbound).toHaveBeenCalledWith({ channel: NATIVE_EMBED_CHANNEL, type: 'ready', projectId }, window.location.origin)
    expect(outbound).toHaveBeenLastCalledWith({ channel: NATIVE_EMBED_CHANNEL, type: 'draft', projectId, dirty: true }, window.location.origin)
    savedDirty = false
    window.dispatchEvent(new Event('superagent-native-draft-change'))
    expect(outbound).toHaveBeenLastCalledWith({ channel: NATIVE_EMBED_CHANNEL, type: 'draft', projectId, dirty: false }, window.location.origin)
    const editor = document.createElement('textarea'); document.body.append(editor)
    editor.value = 'Unsent input before persistence debounce'
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    expect(outbound).toHaveBeenLastCalledWith({ channel: NATIVE_EMBED_CHANNEL, type: 'draft', projectId, dirty: true }, window.location.origin)
    editor.value = ''
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    expect(outbound).toHaveBeenLastCalledWith({ channel: NATIVE_EMBED_CHANNEL, type: 'draft', projectId, dirty: false }, window.location.origin)
    nativeWindow.__superagentNativeDraftDirty = () => { throw new Error('storage unavailable') }
    window.dispatchEvent(new Event('superagent-native-draft-change'))
    expect(outbound).toHaveBeenLastCalledWith({ channel: NATIVE_EMBED_CHANNEL, type: 'draft', projectId, dirty: true }, window.location.origin)
    await act(async () => root.unmount())
    const count = outbound.mock.calls.length
    editor.dispatchEvent(new Event('input', { bubbles: true }))
    expect(outbound).toHaveBeenCalledTimes(count)
  } finally { await act(async () => root.unmount()); container.remove() }
})
