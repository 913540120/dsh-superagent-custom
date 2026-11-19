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
  server.chats = [{ chatId: 'oc_one', chatName: 'Dev' }, { chatId: 'oc_two', chatName: 'Dev' }]
  await mount()
  await click('项目')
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
