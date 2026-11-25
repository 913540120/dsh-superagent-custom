// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, expect, it, vi } from 'vitest'
import type { Call } from '../src/client/api.ts'
import { apply } from '../src/client/index.tsx'
import { NativeSessionLaunch, nativeSessionHref, openProjectConversation, type NativeHost } from '../src/client/native-session.tsx'
import { zh } from '../src/client/locales.ts'
import { initialLocation, remember } from '../src/client/route.ts'
import { translator } from './fixtures/panel.tsx'

const t = translator(zh)
const id = 'worker-789'
const projectId = '54'
const fragment = new URL(nativeSessionHref(projectId, id, '789'), 'http://localhost').hash
function fixture() {
  const listeners = new Set<() => void>()
  const subscribe = (cb: () => void) => { listeners.add(cb); return () => { listeners.delete(cb) } }
  const sessions = { phase: 'ready', ids: [id, 'router'], byId: { [id]: {}, router: {} } }
  const workspaces = { phase: 'ready', state: 'ready', archivedSessionIds: [] as string[] }
  const open = vi.fn()
  const host = { sessions: { list: { getSnapshot: () => sessions, subscribe }, refresh: vi.fn(async () => {}) },
    workspaces: { list: { getSnapshot: () => workspaces, subscribe } }, uiWorkspace: { openSession: open } } as unknown as NativeHost
  const repository = 'owner/project'
  const project = { repositoryId: projectId, repository, runtime: { primary: false } }
  const ticket = { id: '789', sessionId: id, assignments: [] }
  const state = { setup: { accounts: { repository } }, masterId: 'router' }
  const answer = (route: string) => route === 'GET projects' ? { projects: [project] } : route === 'GET state' ? state : ticket
  const call = vi.fn(async (route: string) => answer(route)) as unknown as Call
  return { sessions, workspaces, host, open, ticket, project, state, call, answer, listeners,
    notify: () => { for (const cb of [...listeners]) cb() } }
}
const signal = () => new AbortController().signal
afterEach(() => { window.history.replaceState(null, '', '/'); sessionStorage.clear(); vi.unstubAllGlobals(); vi.useRealTimers() })

it('opens the exact authorized worker once both native catalogs hydrate', async () => {
  const f = fixture()
  f.sessions.phase = 'pending'; f.workspaces.phase = 'pending'
  const result = openProjectConversation(f.host, f.call, projectId, fragment, t, signal())
  await vi.waitFor(() => expect(f.listeners.size).toBeGreaterThan(0))
  f.sessions.phase = 'ready'; f.notify()
  expect(f.open).not.toHaveBeenCalled()
  f.workspaces.phase = 'ready'; f.notify()
  await result
  expect(f.call).toHaveBeenCalledWith('GET tickets/:id', { id: '789' })
  expect(f.open).toHaveBeenCalledExactlyOnceWith(id)
  expect(f.listeners.size).toBe(0)
})

it('rejects foreign, archived, fallback-only and malformed links without selecting another session', async () => {
  const f = fixture()
  const check = (hash = fragment) => openProjectConversation(f.host, f.call, projectId, hash, t, signal())
  f.state.setup.accounts.repository = 'other/project'
  await expect(check()).rejects.toThrow(zh.nativeProjectMismatch)
  f.state.setup.accounts.repository = 'owner/project'
  f.ticket.sessionId = 'worker-other'
  await expect(check()).rejects.toThrow(zh.nativeSessionMismatch)
  f.ticket.sessionId = id; f.workspaces.archivedSessionIds.push(id); f.sessions.ids = []
  await expect(check()).rejects.toThrow(zh.nativeSessionArchived)
  f.workspaces.archivedSessionIds = []
  await expect(check()).rejects.toThrow(zh.sessionNotListed)
  await expect(check('#superagent-master=router-other')).rejects.toThrow(zh.nativeSessionMismatch)
  await expect(check('')).rejects.toThrow(zh.nativeLinkInvalid)
  expect(f.open).not.toHaveBeenCalled()
})

it('recovers a missed initial list RPC once the workspace stream is online, and never busy-polls it', async () => {
  const f = fixture()
  f.sessions.phase = 'pending'; f.workspaces.phase = 'pending'
  const result = openProjectConversation(f.host, f.call, projectId, fragment, t, signal())
  await vi.waitFor(() => expect(f.listeners.size).toBeGreaterThan(0))
  f.notify()
  expect(f.host.sessions.refresh).not.toHaveBeenCalled()
  f.workspaces.phase = 'ready'; f.notify(); f.notify()
  expect(f.host.sessions.refresh).toHaveBeenCalledOnce()
  expect(f.open).not.toHaveBeenCalled()
  f.sessions.phase = 'ready'; f.notify()
  await result
  expect(f.open).toHaveBeenCalledExactlyOnceWith(id)
})

it('can open the verified router and stop a pending worker selection when navigation is cancelled', async () => {
  const f = fixture()
  await openProjectConversation(f.host, f.call, projectId, '#superagent-master=router', t, signal())
  expect(f.open).toHaveBeenCalledExactlyOnceWith('router')
  f.sessions.phase = 'pending'
  const controller = new AbortController()
  const result = openProjectConversation(f.host, f.call, projectId, fragment, t, controller.signal)
  await vi.waitFor(() => expect(f.listeners.size).toBeGreaterThan(0))
  controller.abort(); await result
  expect(f.open).toHaveBeenCalledTimes(1)
  expect(f.listeners.size).toBe(0)
})

it('shows a recoverable error on a cold start with offline RPC, keeps the same return project, then retries the exact link', async () => {
  const f = fixture()
  f.sessions.phase = 'pending'
  window.history.replaceState(null, '', '/orchestrator/native/54/' + fragment)
  let fetches: string[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
    const path = url.replace('/orchestrator/api/', '')
    const headers = new Headers(init.headers)
    expect(headers.get('x-orchestrator-project')).toBe(path === 'projects' ? null : projectId)
    fetches.push(path)
    return Response.json(f.answer('GET ' + path))
  }))
  vi.useFakeTimers()
  const container = document.createElement('div'); document.body.append(container)
  const view = createRoot(container)
  try {
    await act(async () => { view.render(<NativeSessionLaunch projectId={projectId} host={f.host} t={t} />) })
    expect(document.querySelector('[role="dialog"]')).toBeTruthy()
    await act(async () => { await vi.advanceTimersByTimeAsync(30_001) })
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(zh.nativeOpenTimeout)
    expect(document.querySelector('a')?.getAttribute('href')).toBe('/#superagent-project=54')
    expect(f.open).not.toHaveBeenCalled()
    f.sessions.phase = 'ready'; fetches = []
    const retry = [...document.querySelectorAll('button')].find(button => button.textContent === zh.nativeRetry)!
    await act(async () => { retry.click() })
    expect(fetches).toEqual(['projects', 'state', 'tickets/789'])
    expect(f.open).toHaveBeenCalledExactlyOnceWith(id)
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    // Following another link in the same mounted shell validates it anew. Browsing archived rows is an explicit choice.
    f.workspaces.archivedSessionIds.push('router')
    window.history.replaceState(null, '', '/orchestrator/native/54/#superagent-master=router')
    await act(async () => { window.dispatchEvent(new Event('hashchange')) })
    expect(document.querySelector('[role="alert"]')?.textContent).toBe(zh.nativeSessionArchived)
    const browse = [...document.querySelectorAll('a')].find(link => link.textContent === zh.nativeBrowseWorkspaces)!
    expect(browse.getAttribute('href')).toBe('/orchestrator/native/54/#superagent-workspaces')
    window.history.replaceState(null, '', browse.href)
    await act(async () => { window.dispatchEvent(new Event('hashchange')) })
    expect(document.querySelector('[role="dialog"]')).toBeNull()
    expect(f.open).toHaveBeenCalledTimes(1)
  } finally { act(() => view.unmount()); container.remove() }
})

it('returns to the saved primary-panel route for the requested project instead of the last native DSH selection', () => {
  const active: string[] = []
  const registrar = { inject: (_name: string, register: () => void) => register(), register: () => () => {} }
  const ctx = { effect: (effect: () => unknown) => effect(), locale: { register: () => {}, bind: () => t },
    slots: registrar, layout: { selectPanel: (panel: string) => active.push(panel) } }
  remember({ projectId, route: { page: 'execution', id: '789' }, stack: [] })
  window.history.replaceState(null, '', '/#superagent-project=54')
  apply(ctx as never)
  expect(active).toEqual(['dsh-superagent'])
  expect(initialLocation().route).toEqual({ page: 'execution', id: '789' })
  expect(window.location.hash).toBe('')
})
