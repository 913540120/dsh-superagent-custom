// @vitest-environment jsdom
import { act } from 'react'
import { expect, it } from 'vitest'
import { click, field, mount, settle, text, type, usePanel } from './fixtures/panel.tsx'
import { server } from './fixtures/panel-server.ts'

usePanel()
it('registers the exact selected chat and switches, showing the target as current only after verification', async () => {
  const original = server.setup.accounts!.repository
  server.projects = { current: original, operation: null,
    projects: [{ repository: original, repositoryId: '1', chatId: 'oc_one', chatName: 'Dev' }] }
  server.projects.sharedFeishu = { chatId: 'oc_shared', chatName: 'Multi', repositories: [original] }
  server.chats = [{ chatId: 'oc_one', chatName: 'Dev' }, { chatId: 'oc_two', chatName: 'Dev' }, { chatId: 'oc_shared', chatName: 'Multi' }]
  await mount()
  await click('项目')
  expect(text()).toContain('共享派单群 · Multi')
  await click('登记项目')
  const options = field<HTMLSelectElement>('飞书群')
  expect([...options.options].map(option => option.value)).toEqual(['', 'oc_two'])
  await type(field<HTMLInputElement>('GitHub 仓库'), 'owner/second')
  await type(options, 'oc_two')
  await click('登记并切换')
  expect(server.requests.filter(row => row.method === 'POST')).toMatchObject([
    { path: 'projects/register', body: { repository: 'owner/second', chatId: 'oc_two' } },
    { path: 'projects/switch', body: { repository: 'owner/second' } },
  ])
  expect(text()).toContain('正在切换到 owner/second')
  expect(document.querySelectorAll('main button:not(:disabled)')).toHaveLength(0)
  server.projects.operation = { id: 'switch-123', repository: 'owner/second', status: 'succeeded' }
  server.projects.current = 'owner/second'
  server.setup.accounts!.repository = 'owner/second'
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
  expect(text()).not.toContain('正在切换到')
  expect(document.querySelector('.dt-row-actions [title="当前项目"]')?.closest('li')?.textContent).toContain('owner/second')
  await click('查看历史工单')
  expect(server.requests.some(row => row.path.includes('tickets?state=ended'))).toBe(true)
})

it('keeps a switch refusal visible after reopening Projects', async () => {
  server.projects = { current: server.setup.accounts!.repository, projects: [],
    operation: { id: '123', repository: 'owner/second', status: 'failed', error: 'Finish the open ticket.' } }
  await mount()
  await click('项目')
  expect(text()).toContain('Finish the open ticket.')
})

it('views another online project and its stored sessions without restarting or mutating either project', async () => {
  const primary = server.setup.accounts!.repository
  server.projects = { mode: 'parallel', current: primary, operation: null, globalWorkers: { limit: 2, running: 2, queued: 1 }, projects: [
    { repository: primary, repositoryId: '1', chatId: 'oc_one', chatName: 'Dev',
      runtime: { status: 'online', primary: true, port: 3082, paused: false } },
    { repository: 'owner/second', repositoryId: '2', chatId: 'oc_two', chatName: 'Other',
      runtime: { status: 'online', primary: false, port: 39100, paused: false } },
  ] }
  await mount()
  await click('项目')
  const history = [...document.querySelectorAll<HTMLButtonElement>('button')].filter(button => button.textContent === '查看历史工单')
  expect(text()).toContain('整机 Worker 已占用 2 / 2，等待名额 1')
  await click(history[1]!)
  expect(server.requests).toContainEqual({ method: 'GET', path: 'tickets?state=ended&limit=20', projectId: '2' })
  await click('打开主 Session')
  expect(text()).toContain('Saved transcript of master')
  expect(server.opened).toEqual([])
  expect(server.requests).toContainEqual({ method: 'GET', path: 'sessions/master/history', projectId: '2' })
  await click('关闭')
  await click('项目')
  const view = [...document.querySelectorAll<HTMLButtonElement>('button')].filter(button => button.textContent === '查看项目')
  await click(view[0]!)
  await click('打开主 Session')
  expect(server.opened).toEqual(['master'])
  expect(server.requests.filter(row => row.path === 'projects').every(row => !row.projectId)).toBe(true)
  expect(server.requests.every(row => row.method === 'GET')).toBe(true)
})

it('registers an offline project, then starts it separately without changing the browser selection', async () => {
  const primary = server.setup.accounts!.repository
  server.projects = { mode: 'parallel', current: primary, projects: [], operation: null }
  server.chats = [{ chatId: 'oc_two', chatName: 'Engineering' }]
  await mount()
  await click('项目')
  await click('登记项目')
  await type(field<HTMLInputElement>('GitHub 仓库'), 'owner/second')
  await type(field<HTMLSelectElement>('飞书群'), 'oc_two')
  await click('保存项目')
  expect(server.requests.filter(row => row.method === 'POST').map(row => row.path)).toEqual(['projects/register'])
  await click('启动项目')
  expect(server.requests.filter(row => row.method === 'POST').map(row => row.path)).toEqual(['projects/register', 'projects/enable'])
  expect(text()).toContain('正在启动')
  expect(server.projects.current).toBe(primary)
})
