// @vitest-environment jsdom
import { act } from 'react'
import { expect, it, vi } from 'vitest'
import type { ApiResponse } from '../src/app/api.ts'
import { server, ticketSummary } from './fixtures/panel-server.ts'
import { click, field, find, mount, remount, settle, type, usePanel } from './fixtures/panel.tsx'

usePanel()

const page = (name: string, next: number | null = null): ApiResponse<'GET project-workspaces'> => ({
  items: [{ id: name, title: name, path: '/work/' + name, sessions: [{ title: name + ' task', ticketId: 't1', sessionId: 'worker-t1' }] }],
  next_offset: next,
})

function projects() {
  const primary = server.setup.accounts!.repository
  server.projects = { mode: 'parallel', current: primary, operation: null,
    projects: [primary, 'owner/tft', 'owner/play'].map((repository, index) => ({
      repository, repositoryId: String(index + 1), chatId: null, chatName: null,
      runtime: { status: 'online', primary: index === 0, port: index ? 39100 + index : 3082, paused: false },
    })) }
}

// Each registration receives its own container, as when the shell changes its active slot occupant.
function registerWorkspaceSidebar(attach: (target: HTMLDivElement | null) => void) {
  const slot = document.createElement('div')
  document.body.append(slot)
  attach(slot)
  return () => { attach(null); slot.remove() }
}
const sidebar = () => document.querySelector('nav[aria-label="项目工作区"]')
async function view(index: number) {
  await click('项目')
  const buttons = [...document.querySelectorAll<HTMLButtonElement>('button')].filter(b => b.textContent === '查看项目')
  await click(buttons[index]!)
}
async function acknowledge(native: HTMLIFrameElement) {
  const post = vi.spyOn(native.contentWindow!, 'postMessage')
  const send = async (data: object) => {
    await act(async () => {
      window.dispatchEvent(new MessageEvent('message', { origin: window.location.origin, source: native.contentWindow,
        data: { channel: 'dsh-superagent-native/v1', projectId: native.dataset.projectId, ...data } }))
    })
  }
  await send({ type: 'ready' })
  const request = post.mock.calls.at(-1)![0] as { requestId: string; hash: string }
  await send({ type: 'opened', requestId: request.requestId })
  return request.hash
}

it('enters each project conversation with only the project picker and immediately restores its cached native view', async () => {
  projects()
  server.projectWorkspaces = id => page(id === '2' ? 'TFT' : 'Primary')
  await mount(undefined, { registerWorkspaceSidebar })
  let rowClicks = 0
  const track = (event: MouseEvent) => { if ((event.target as Element).closest('.dt-workspace-session')) rowClicks++ }
  document.addEventListener('click', track, true)
  try {
    await type(field<HTMLSelectElement>('项目'), '2')
    const tft = document.querySelector<HTMLIFrameElement>('iframe[data-project-id="2"]')!
    expect(tft).not.toBeNull()
    expect(tft.closest('section')!.hidden).toBe(false)
    expect(document.querySelector<HTMLElement>('.dt-project-panel')!.hidden).toBe(true)
    expect(sidebar()?.textContent).toContain('/work/TFT')
    expect(server.requests.some(row => row.path.startsWith('tickets?') && row.projectId === '2')).toBe(true)
    expect(find('TFT task').getAttribute('aria-current')).toBeNull()
    await acknowledge(tft)
    expect(find('TFT task').getAttribute('aria-current')).toBe('page')
    expect(find('TFT task').closest('details')!.open).toBe(true)

    await type(field<HTMLSelectElement>('项目'), '1')
    const primary = document.querySelector<HTMLIFrameElement>('iframe[data-project-id="1"]')!
    expect(primary).not.toBeNull()
    expect(primary.closest('section')!.hidden).toBe(false)
    expect(tft.closest('section')!.hidden).toBe(true)
    expect(sidebar()?.textContent).toContain('/work/Primary')
    expect(find('Primary task').getAttribute('aria-current')).toBeNull()
    await acknowledge(primary)
    expect(find('Primary task').getAttribute('aria-current')).toBe('page')
    expect(find('Primary task').closest('details')!.open).toBe(true)
    const lookups = server.requests.filter(row => row.path.startsWith('tickets?')).length

    await type(field<HTMLSelectElement>('项目'), '2')
    expect(document.querySelector('iframe[data-project-id="2"]')).toBe(tft)
    expect(tft.closest('section')!.hidden).toBe(false)
    expect(primary.closest('section')!.hidden).toBe(true)
    expect(find('TFT task').getAttribute('aria-current')).toBe('page')
    expect(find('TFT task').closest('details')!.open).toBe(true)
    expect(server.requests.filter(row => row.path.startsWith('tickets?'))).toHaveLength(lookups)
    expect(rowClicks).toBe(0)
    expect(server.opened).toEqual([])
    expect(server.requests.every(row => row.method === 'GET')).toBe(true)
  } finally { document.removeEventListener('click', track, true) }
})

it('restores the verified project conversation after refresh but respects returning to the management panel', async () => {
  projects()
  await mount()
  await type(field<HTMLSelectElement>('项目'), '2')
  const initial = document.querySelector<HTMLIFrameElement>('iframe[data-project-id="2"]')!
  expect(await acknowledge(initial)).toBe('#superagent-worker=t1&session=worker-t1')
  // A newer task must not replace the conversation the operator had actually opened.
  server.tickets.open = [ticketSummary({ id: 'new-task', sessionId: 'worker-new-task' })]
  await remount()
  const restored = document.querySelector<HTMLIFrameElement>('iframe[data-project-id="2"]')!
  expect(restored).not.toBeNull()
  expect(restored).not.toBe(initial)
  expect(field<HTMLSelectElement>('项目').value).toBe('2')
  expect(document.querySelector<HTMLElement>('.dt-project-panel')!.hidden).toBe(true)
  expect(await acknowledge(restored)).toBe('#superagent-worker=t1&session=worker-t1')
  await click('返回项目面板')
  await remount()
  expect(field<HTMLSelectElement>('项目').value).toBe('2')
  expect(document.querySelector<HTMLElement>('.dt-project-panel')!.hidden).toBe(false)
  expect(document.querySelector('iframe[data-project-id]')).toBeNull()
  expect(server.requests.every(row => row.method === 'GET')).toBe(true)
})

it('keeps primary and satellite workspaces in the shell and opens their own native workers without changing documents', async () => {
  projects()
  server.projectWorkspaces = (id, offset) => offset ? page('Archive') : page(id === '2' ? 'TFT' : id === '3' ? 'Play' : 'Primary', 30)
  await mount(undefined, { registerWorkspaceSidebar })
  expect(sidebar()?.textContent).toContain('/work/Primary')
  await view(1)
  expect(sidebar()?.textContent).toContain('/work/TFT')
  await click(sidebar()!.querySelector('summary')!)
  expect(find('TFT task').getAttribute('href')).toBe('/orchestrator/native/2/#superagent-worker=t1&session=worker-t1')
  await click('TFT task')
  const native = document.querySelector<HTMLIFrameElement>('iframe[data-project-id="2"]')!
  expect(native.getAttribute('src')).toBe('/orchestrator/native/2/?superagent-embed=2')
  expect(server.opened).toEqual([])
  await click('查看工单 · TFT task')
  expect(document.querySelector('iframe[data-project-id="2"]')).toBe(native)
  expect(native.closest('section')!.hidden).toBe(true)
  expect(server.requests).toContainEqual({ method: 'GET', path: 'tickets/t1', projectId: '2' })
  await click('下一页')
  expect(sidebar()?.textContent).toContain('/work/Archive')
  await view(2)
  expect(sidebar()?.textContent).toContain('/work/Play')
  expect(find('Play task').getAttribute('href')).toBe('/orchestrator/native/3/#superagent-worker=t1&session=worker-t1')
  expect(sidebar()?.textContent).not.toContain('Archive')
  await view(0)
  expect(sidebar()?.textContent).toContain('/work/Primary')
  expect(server.requests.filter(row => row.path.startsWith('project-workspaces')).map(row => row.projectId))
    .toEqual(expect.arrayContaining([undefined, '2', '3']))
  expect(server.requests.every(row => row.method === 'GET')).toBe(true)
})

it('restores a saved project on mount and discards its late directory listing after a switch', async () => {
  projects()
  let finish!: (row: ReturnType<typeof page>) => void
  const pending = new Promise<ReturnType<typeof page>>(resolve => { finish = resolve })
  server.projectWorkspaces = id => id === '2' ? pending : page('Play')
  sessionStorage.setItem('dsh-superagent/route', JSON.stringify({ route: { page: 'overview' }, stack: [], projectId: '2' }))
  await mount(undefined, { registerWorkspaceSidebar })
  expect(sidebar()).not.toBeNull()
  await view(2)
  await act(async () => { finish(page('Stale TFT')); await pending })
  await settle()
  expect(sidebar()?.textContent).toContain('/work/Play')
  expect(sidebar()?.textContent).not.toContain('Stale TFT')
})
