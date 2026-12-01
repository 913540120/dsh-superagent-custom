// @vitest-environment jsdom
import { act } from 'react'
import { expect, it } from 'vitest'
import { click, field, find, mount, settle, text, type, usePanel } from './fixtures/panel.tsx'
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
  expect(find('打开主 Session').tagName).toBe('BUTTON')
  await click('打开主 Session')
  expect(document.querySelector('iframe[data-project-id="2"]')?.getAttribute('src'))
    .toBe('/orchestrator/native/2/?superagent-embed=2')
  expect(server.opened).toEqual([])
  await click('返回项目面板')
  await click('项目')
  const view = [...document.querySelectorAll<HTMLButtonElement>('button')].filter(button => button.textContent === '查看项目')
  await click(view[0]!)
  await click('打开主 Session')
  expect(document.querySelector('iframe[data-project-id="1"]')?.getAttribute('src'))
    .toBe('/orchestrator/native/1/?superagent-embed=1')
  expect(server.opened).toEqual([])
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

it('shows memory admission waits separately from running Workers and removes the warning after recovery', async () => {
  server.projects = { mode: 'parallel', current: server.setup.accounts!.repository, operation: null, projects: [],
    globalWorkers: { limit: 4, running: 2, queued: 1, memory: { limitPercent: 60, usedPercent: 62.125, blocked: true } } }
  await mount()
  await click('项目')
  expect(text()).toContain('整机 Worker 已占用 2 / 4，等待名额 1')
  expect(text()).toContain('整机内存占用 62.1%，新 Worker 启动阈值 60%')
  expect(text()).toContain('新 Worker 等待内存回落；已运行的任务继续执行')
  server.projects.globalWorkers!.memory = { limitPercent: 60, usedPercent: 35, blocked: false }
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
  expect(text()).toContain('整机内存占用 35.0%，新 Worker 启动阈值 60%')
  expect(text()).not.toContain('新 Worker 等待内存回落')
  expect(server.requests.every(row => row.method === 'GET')).toBe(true)
})

it('reports unavailable memory checks without suggesting existing tasks were stopped', async () => {
  server.projects = { mode: 'parallel', current: server.setup.accounts!.repository, operation: null, projects: [],
    globalWorkers: { limit: 4, running: 2, queued: 1, memory: { limitPercent: 60, usedPercent: null, blocked: true } } }
  await mount()
  await click('项目')
  expect(text()).toContain('整机内存占用 未知，新 Worker 启动阈值 60%')
  expect(text()).toContain('新 Worker 等待内存检查恢复；已运行的任务继续执行')
})

const sharedProjects = () => ({
  mode: 'parallel' as const, current: 'owner/first', projects: [], operation: null,
  sharedFeishu: { chatId: 'oc_shared', chatName: '多项目群', repositories: ['owner/first'],
    allowedUsers: [{ id: 'ou_alice', name: 'Alice' }] },
})
const checkbox = (id: string) => [...document.querySelectorAll<HTMLInputElement>('input[type=checkbox]')]
  .find(element => element.parentElement?.textContent?.includes(id))!
const saveButton = () => document.querySelector<HTMLButtonElement>('form button[type=submit]')!

it('registers a third repository using only the existing shared chat, without selecting a dedicated chat or starting a worker', async () => {
  server.projects = sharedProjects()
  await mount()
  await click('项目')
  await click('登记项目')
  expect(field<HTMLSelectElement>('飞书接入方式').value).toBe('shared')
  expect(text()).toContain('多项目群')
  await type(field('GitHub 仓库'), 'owner/playground')
  await type(field('项目用途'), '验证编程助手和演示派单')
  await type(field('识别特征词'), '项目验收\n演示工单\n项目验收')
  expect(saveButton().disabled).toBe(true)
  await click(checkbox('ou_alice'))
  await click('保存项目')
  expect(server.requests.filter(row => row.method === 'POST')).toEqual([{
    method: 'POST', path: 'projects/configure', body: {
      repository: 'owner/playground', revision: null, chatId: null,
      shared: { chatId: 'oc_shared', description: '验证编程助手和演示派单', signals: ['项目验收', '演示工单'], allowedUsers: ['ou_alice'] },
    },
  }])
  expect(server.requests.some(row => row.path === 'projects/chats')).toBe(false)
  expect(text()).toContain('共享接入待生效')
  expect(text()).toContain('启动项目')
  expect(text()).toContain('实际可派活人员 · Alice')
})

it('edits a registered project in place, keeping its dedicated chat and missing grants visible until saved', async () => {
  const projects = sharedProjects()
  server.projects = { ...projects, projects: [{
    repository: 'owner/first', repositoryId: '99', chatId: 'oc_team', chatName: '项目群',
    routingRevision: 'v1', availableUsers: [{ id: 'ou_jane', name: 'Jane' }],
    runtime: { status: 'online', primary: true, paused: false, port: 3082 },
    shared: { chatId: 'oc_shared', description: '演示仓', signals: ['演示工单'], allowedUsers: ['ou_jane', 'ou_old'],
      effectiveUsers: ['ou_jane'], status: 'blocked', reason: '部分派活人员缺少项目授权' },
  }] }
  server.chats = [{ chatId: 'oc_team', chatName: '项目群' }, { chatId: 'oc_shared', chatName: '多项目群' }]
  await mount()
  await click('项目')
  expect(text()).toContain('尚未生效的人员 · ou_old')
  expect(text()).toContain('部分派活人员缺少项目授权')
  await click('配置飞书接入')
  expect(field<HTMLInputElement>('GitHub 仓库').readOnly).toBe(true)
  expect(field<HTMLSelectElement>('飞书接入方式').value).toBe('both')
  expect(field<HTMLSelectElement>('飞书群').value).toBe('oc_team')
  expect(checkbox('ou_jane').checked).toBe(true)
  expect(checkbox('ou_old').checked).toBe(true)
  expect(checkbox('ou_alice')).toBeUndefined()
  await click(checkbox('ou_old'))
  await type(field('识别特征词'), '验收工单')
  await click('保存项目')
  expect(server.requests.filter(row => row.method === 'POST')).toMatchObject([{ path: 'projects/configure', body: {
    repository: 'owner/first', chatId: 'oc_team', revision: 'v1',
    shared: { chatId: 'oc_shared', signals: ['验收工单'], allowedUsers: ['ou_jane'] },
  } }])
  expect(server.projects.projects[0]?.repositoryId).toBe('99')
  expect(text()).toContain('共享接入已生效')
  expect(text()).not.toContain('ou_old')
})

it('retains an open routing draft on a concurrent update and reloads the latest configuration before saving', async () => {
  const data = sharedProjects()
  server.projects = { ...data, projects: [{ repository: 'owner/first', repositoryId: '1', chatId: 'oc_one', chatName: '一群',
    routingRevision: 'rev1', availableUsers: data.sharedFeishu.allowedUsers }] }
  server.chats = [{ chatId: 'oc_one', chatName: '一群' }]
  await mount()
  await click('项目')
  await click('配置飞书接入')
  await type(field('飞书接入方式'), 'both')
  await type(field('项目用途'), '本地未提交的内容')
  server.projects.projects[0]!.routingRevision = 'rev2'
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')) })
  await settle()
  expect(text()).toContain('项目配置已更新')
  expect(field<HTMLTextAreaElement>('项目用途').value).toBe('本地未提交的内容')
  expect(saveButton().matches(':disabled')).toBe(true)
  await click('重新载入配置')
  expect(field<HTMLSelectElement>('飞书接入方式').value).toBe('dedicated')
  await click('保存项目')
  expect(server.requests.filter(row => row.method === 'POST')).toMatchObject([{ path: 'projects/configure', body: {
    revision: 'rev2', shared: null, chatId: 'oc_one',
  } }])
})

it('reserves a dormant dedicated chat for its original repository and offers that chat when re-enabled', async () => {
  const data = sharedProjects()
  server.projects = { ...data, projects: [{ repository: 'owner/first', repositoryId: '1', chatId: null, chatName: null,
    reservedChat: { chatId: 'oc_old', chatName: '历史专属群' },
    routingRevision: 'rev1', availableUsers: data.sharedFeishu.allowedUsers,
    shared: { chatId: 'oc_shared', description: '演示仓', signals: ['演示工单'], allowedUsers: ['ou_alice'], effectiveUsers: ['ou_alice'] },
  }] }
  server.chats = [{ chatId: 'oc_old', chatName: '历史专属群' }, { chatId: 'oc_new', chatName: '可用群' }, { chatId: 'oc_shared', chatName: '多项目群' }]
  await mount()
  await click('项目')
  await click('登记项目')
  await type(field('飞书接入方式'), 'dedicated')
  expect([...field<HTMLSelectElement>('飞书群').options].map(item => item.value)).toEqual(['', 'oc_new'])
  await click('取消')
  await click('配置飞书接入')
  await type(field('飞书接入方式'), 'both')
  expect(field<HTMLSelectElement>('飞书群').value).toBe('oc_old')
  expect(field<HTMLSelectElement>('飞书群').disabled).toBe(true)
  await click('保存项目')
  expect(server.requests.filter(row => row.method === 'POST')).toMatchObject([{ path: 'projects/configure', body: {
    chatId: 'oc_old', revision: 'rev1', shared: { chatId: 'oc_shared' },
  } }])
})

it('loads receipts only on demand and opens a linked ticket inside the project that received the message', async () => {
  const data = sharedProjects()
  server.projects = { ...data, projects: [{ repository: 'owner/playground', repositoryId: '99',
    chatId: null, chatName: null, routingRevision: 'v1', availableUsers: data.sharedFeishu.allowedUsers,
    runtime: { status: 'online', primary: false, paused: false, port: 39101 },
    shared: { chatId: 'oc_shared', description: '演示仓', signals: ['演示工单'], allowedUsers: ['ou_alice'], effectiveUsers: ['ou_alice'] },
  }] }
  server.projectReceipts = { '99': [
    { messageId: 'om_denied', status: 'rejected', rejection: 'project_allowlist', text: '一个被拒绝的请求', ticketId: null },
    { messageId: 'om_ok', status: 'processed', rejection: null, text: '读取演示工单', ticketId: 't1' },
  ] }
  await mount()
  await click('项目')
  expect(server.requests.some(request => request.path.endsWith('/receipts'))).toBe(false)
  await click('最近共享群派单')
  expect(server.requests).toContainEqual({ method: 'GET', path: 'projects/99/receipts' })
  expect(text()).toContain('项目派活名单拒绝')
  expect(text()).toContain('读取演示工单')
  await click('查看工单 · t1')
  expect(server.requests).toContainEqual({ method: 'GET', path: 'tickets/t1', projectId: '99' })
})
