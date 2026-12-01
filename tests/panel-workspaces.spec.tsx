// @vitest-environment jsdom
import { act } from 'react'
import { expect, it } from 'vitest'
import type { ApiResponse } from '../src/app/api.ts'
import { server } from './fixtures/panel-server.ts'
import { click, find, mount, settle, usePanel } from './fixtures/panel.tsx'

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
