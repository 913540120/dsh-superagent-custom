import { expect, it, vi } from 'vitest'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import { classifyProjectIntent, createProjectIntentAdvisor } from '../src/sources/feishu-project-intent.ts'

const projects = [
  { repository: 'owner/tft', allowedUsers: ['ou_secret'], intent: { description: '自走棋游戏的队伍组合、羁绊、强化和对局数据', signals: ['云顶之弈', 'TFT'] } },
  { repository: 'owner/sdk', intent: { description: '面向云上智能体的应用开发套件和执行环境', signals: ['AgentArtsRuntimeApp', '智能体运行时'] } },
]
const matches = (taskEvidence: string, profileEvidence: string) => [
  { id: 'p1', fit: 'strong', taskEvidence, profileEvidence }, { id: 'p2', fit: 'none', taskEvidence: '', profileEvidence: '' },
]
const response = (rows: ReturnType<typeof matches>) => JSON.stringify({ decision: 'route', matches: rows })
const unclear = { method: 'clarify' }

it.each(['', '【Q4-HEAD-1120B】'])('accepts ordinary requests with or without the optional audit tag %j', async tag => {
  const bot = 'SuperAgent 编程助手'
  const ask = (request: string) => classifyProjectIntent('@' + bot + ' ' + tag + request, projects, undefined, undefined, bot)
  expect(await ask('帮我查 AgentArtsRuntimeApp 在哪里定义')).toEqual({ method: 'profile', repository: 'owner/sdk' })
  expect(await ask('帮我查云顶之弈的阵容统计')).toEqual({ method: 'profile', repository: 'owner/tft' })
  expect(await ask('请读取 README 第一行')).toEqual(unclear)
})

it('routes a distinctive configured subject locally but not a substring or collision', async () => {
  const advisor = vi.fn(async () => '')
  expect(await classifyProjectIntent('请查云顶之弈最近版本常见搭配', projects, advisor)).toEqual({ repository: 'owner/tft', method: 'profile' })
  expect(advisor).not.toHaveBeenCalled()
  expect(await classifyProjectIntent('Run the GTFT command', projects, advisor)).toEqual(unclear)
  expect(await classifyProjectIntent('请检查云顶之弈与智能体运行时两个模块', projects, advisor)).toEqual(unclear)
  expect(await classifyProjectIntent('修复云顶之弈', [projects[0]!, { repository: 'unprofiled' }])).toEqual(unclear)
})

it('routes domain paraphrases only with one strong match, exact supporting quotes and coverage of all candidates', async () => {
  const text = '请列出适合四费棋子的主 C 队伍'
  const rows = matches('四费棋子', '自走棋游戏')
  expect(await classifyProjectIntent(text, projects, async () => response(rows))).toEqual({ method: 'model', repository: 'owner/tft' })
  for (const failed of [
    matches('不存在的引用', '自走棋游戏'), matches('四费棋子', '不存在的描述'), [rows[0]!], [rows[0]!, rows[0]!],
    [rows[0]!, { ...rows[1]!, fit: 'possible' }], [{ ...rows[0]!, id: 'owner/other' }, rows[1]!],
  ]) expect(await classifyProjectIntent(text, projects, async () => response(failed))).toEqual(unclear)
})

it('asks about generic, negated and cross-domain requests, and abstains when the advisor fails', async () => {
  for (const [text, evidence] of [
    ['【验收-104】只读：帮我运行测试', '运行测试'],
    ['检查 README 【编号-44】', '【编号-44】'],
    ['不是要处理云顶之弈，这次只要检查一下构建。', '云顶之弈'],
    ['这单与云顶之弈无关，请只检查测试。', '云顶之弈无关'],
  ]) expect(await classifyProjectIntent(text!, projects, async () => response(matches(evidence!, '自走棋游戏')))).toEqual(unclear)
  expect(await classifyProjectIntent('调查两个项目的关系', projects, async () => { throw new Error('offline') })).toEqual(unclear)
  expect(await classifyProjectIntent('部署这部分改动', projects, async () => 'not a decision')).toEqual(unclear)
  await expect(classifyProjectIntent('测试', projects, undefined, AbortSignal.abort())).rejects.toBeDefined()
})

it('excludes the bot display name, audit tags and return codes while preserving domain subjects in brackets', async () => {
  const botName = 'SuperAgent 编程助手', prefix = '@' + botName + ' 【R4-TFT-81】'
  const advisor = vi.fn(async () => response(matches('SuperAgent 编程助手', '自走棋游戏')))
  expect(await classifyProjectIntent(prefix + '请读取当前仓库 README 第一行。', projects, advisor, undefined, botName)).toEqual(unclear)
  expect(advisor).not.toHaveBeenCalled()
  expect(await classifyProjectIntent(prefix + '请定位神秘对象', projects, advisor, undefined, botName)).toEqual(unclear)
  expect(advisor.mock.calls[0]).toBeDefined()
  expect(await classifyProjectIntent(prefix + '【云顶之弈】请核对英雄搭配。', projects, advisor, undefined, botName)).toEqual({ repository: 'owner/tft', method: 'profile' })
})

it('limits an advisory call to an anonymous eligible catalog and one root message, and ignores partial answers', async () => {
  const text = '查一下四费棋子的组合', raw = response(matches('四费棋子', '自走棋游戏'))
  let options: GenerateOptions | undefined
  let truncated = false
  const stream = async function* (input: GenerateOptions): AsyncGenerator<StreamChunk, void, unknown> {
    options = input
    yield { type: 'text-delta', index: 0, text: raw }
    yield { type: 'finish', reason: { kind: truncated ? 'max-tokens' : 'stop' } }
  }
  const advisor = createProjectIntentAdvisor({ stream }, () => ({ provider: 'provider', model: 'model' }))
  expect(await classifyProjectIntent(text, projects, advisor)).toEqual({ method: 'model', repository: 'owner/tft' })
  expect(options).toMatchObject({ provider: 'provider', model: 'model', tools: [] })
  expect(options!.messages).toHaveLength(1)
  expect(options!.messages[0]!.role).toBe('user')
  expect(options).not.toHaveProperty('sessionId')
  const payload = JSON.stringify(options!.messages)
  for (const privateField of ['ou_secret', 'owner/tft', 'owner/sdk']) expect(payload).not.toContain(privateField)
  truncated = true
  expect(await classifyProjectIntent(text, projects, advisor)).toEqual(unclear)
})
