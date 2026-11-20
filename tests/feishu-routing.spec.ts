import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openProjectRegistry } from './fixtures/project-registry.ts'
import { routedFeishuKind } from '../src/sources/feishu.ts'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { SharedFeishuRouting } from '../src/sources/feishu-routing.ts'
import { feishuTrigger } from '../src/sources/feishu-trigger.ts'

const sdk = 'owner/agentarts-sdk-python', tft = 'owner/tftagent', chatId = 'oc_shared'
const manifest = { chatId, since: '2026-01-01T00:00:00Z', projects: [
  { repository: tft, allowedUsers: ['ou_both', 'ou_tft'] }, { repository: sdk, allowedUsers: ['ou_both'] },
] }
let dir: string, db: string
const handles: SharedFeishuRouting[] = []
function open(config = manifest) {
  const pool = new SharedFeishuRouting(db, config)
  handles.push(pool)
  return pool
}
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'feishu-routing-')); db = join(dir, 'routing.sqlite') })
afterEach(() => { for (const handle of handles.splice(0)) handle.close(); rmSync(dir, { recursive: true, force: true }) })
function message(name: string, text: string, args: Record<string, unknown> = {}) {
  return feishuTrigger({ message_id: 'om_' + name, sender_type: 'user', sender_id: 'ou_both', create_time: '2026-01-02T00:00:00Z',
    chat_id: chatId, chat_type: 'group', content: text, mentions: [{ id: 'ou_robot' }], ...args }, 'ou_robot', 'cli_robot')!
}
it('binds independent roots and native topic aliases to the selected repository and normalizes follow-ups', () => {
  const ingress = open(), second = open()
  const a = message('a', '@SuperAgent 项目：TFTAGENT 请读 README', { root_id: 'om_a', thread_id: 'omt_a' })
  const b = message('b', '@SuperAgent 请检查 owner/agentarts-sdk-python 的版本', { root_id: '', parent_id: '' })
  ingress.route(a); ingress.route(b)
  const reply = message('c', '请顺便比较 agentarts-sdk-python', { parent_id: 'om_a', mentions: [] })
  ingress.route(reply)
  ingress.route(message('d', '接着核对', { thread_id: 'omt_a', mentions: [] }))
  ingress.route(message('e', '继续', { parent_id: 'om_d', mentions: [] }))
  expect(second.pending(sdk).map(t => t.id)).toEqual([b.id])
  const tickets = second.pending(tft)
  expect(tickets.map(t => t.meta.messageId)).toEqual(['om_a', 'om_c', 'om_d', 'om_e'])
  expect(tickets.every(t => t.ticketTopicRoot === a.id && t.meta.sharedFeishuRoot === 'om_a'
    && t.threads[0]?.id === chatId + ':om_a')).toBe(true)
  expect(tickets[1]!.meta.rootId).toBe('om_a')
  expect(second.hasTopic(chatId, 'omt_a')).toBe(true)
  expect(second.owns(tft, chatId, 'om_c')).toBe(true)
  expect(second.owns(sdk, chatId, 'om_c')).toBe(false)
  expect(second.owns(tft, 'oc_other', 'om_c')).toBe(false)
})

it('drops unknown, ambiguous and unauthorized roots and never admits nonhuman, private or pre-activation messages', () => {
  const r = open()
  for (const [n, text] of ['检查其它项目', 'tftagent 和 agentarts-sdk-python', 'other/tftagent',
    '项目：wrong 请参考 tftagent', 'my-tftagent', 'tftagent123', 'tftagent.py'].entries()) r.route(message('rejected' + n, text))
  for (const [n, args] of [
    { mentions: [] }, { chat_id: 'oc_other' }, { sender_type: 'bot' }, { chat_type: 'p2p' },
    { sender_id: 'ou_unlisted' }, { create_time: '2025-12-31T23:59:59Z' },
  ].entries()) r.route(message('invalid' + n, 'tftagent', args))
  r.route(message('unlisted', 'agentarts-sdk-python', { sender_id: 'ou_tft' }))
  expect(r.pending(sdk)).toEqual([])
  expect(r.pending(tft)).toEqual([])
  r.route(message('valid', 'tftagent')); r.route(message('ok', 'owner/agentarts-sdk-python.'))
  r.route(message('notAllowed', '现在操作 tftagent', { parent_id: 'om_ok', sender_id: 'ou_tft' }))
  expect(r.pending(tft).map(t => t.meta.messageId)).toEqual(['om_valid'])
  expect(r.pending(sdk).map(t => t.meta.messageId)).toEqual(['om_ok'])
})

it('handles duplicate short names by requiring the exact owner/name', () => {
  const r = open({ ...manifest, projects: [...manifest.projects, { repository: 'another/tftagent', allowedUsers: ['ou_both'] }] })
  r.route(message('ambiguous', 'tftagent')); r.route(message('clear', 'another/tftagent'))
  expect(r.pending(tft)).toEqual([])
  expect(r.pending('another/tftagent').map(t => t.meta.messageId)).toEqual(['om_clear'])
})

it('retains a not-yet-routed reply across restart, preserves root-first order and ignores conflicting root/topic evidence', () => {
  const r = open()
  const a = message('a', 'tftagent', { root_id: 'om_a', thread_id: 'omt_a' })
  const b = message('b', 'SDK', { root_id: 'om_a', parent_id: 'om_a', mentions: [] })
  r.route(message('c', '第二次追问', { parent_id: 'om_b', mentions: [] })); r.route(b)
  r.route(message('d', '同一话题的追问', { thread_id: 'omt_a', mentions: [] }))
  expect(r.pending(tft)).toEqual([])
  handles.pop()!.close()
  const restarted = open()
  restarted.route(a)
  expect(restarted.pending(tft).map(t => t.meta.messageId)).toEqual(['om_a', 'om_b', 'om_d', 'om_c'])
  restarted.route(message('other', 'agentarts-sdk-python', { root_id: 'om_other', thread_id: 'omt_other' }))
  restarted.route(message('conflict', 'tftagent', { root_id: 'om_a', parent_id: 'om_other' }))
  restarted.route(message('conflict2', 'agentarts-sdk-python', { root_id: 'om_missing', thread_id: 'omt_a' }))
  expect(restarted.pending(tft).length).toBe(4)
  expect(restarted.pending(sdk).length).toBe(1)
})

it('deduplicates backfill against live delivery across acknowledgements, target runtimes and restarts', () => {
  const ingress = open(), target = open(), a = message('a', 'tftagent')
  ingress.route(a)
  target.ack(sdk, a.id)
  expect(target.pending(tft).length).toBe(1)
  target.ack(tft, a.id)
  // History may know the topic ID before or after the live event.
  ingress.route(message('a', 'agentarts-sdk-python', { thread_id: 'omt_later' }))
  expect(target.hasTopic(chatId, 'omt_later')).toBe(true)
  expect(target.owns(tft.toUpperCase(), chatId, 'om_a')).toBe(true)
  expect(target.pending(sdk)).toEqual([])
  expect(target.pending(tft)).toEqual([])
  ingress.route(message('b', 'follow', { thread_id: 'omt_later', mentions: [] }))
  expect(open().pending(tft).map(t => t.meta.messageId)).toEqual(['om_b'])
})

it('honours project removal without deleting history or delivering its inbox to another project', () => {
  const first = open()
  first.route(message('a', 'tftagent'))
  const reconfigured = open({ ...manifest, projects: manifest.projects.filter(p => p.repository === sdk) })
  expect(reconfigured.owns(tft, chatId, 'om_a')).toBe(false)
  expect(reconfigured.pending(tft)).toEqual([])
  expect(reconfigured.pending(sdk)).toEqual([])
  expect(open().owns(tft, chatId, 'om_a')).toBe(true)
})

it('applies a panel registration to live runtimes, fences old messages and preserves previous topic ownership', () => {
  const path = join(dir, 'registry.sqlite')
  const baseline = { ...manifest, intentSince: manifest.since }
  const ingress = new SharedFeishuRouting(db, baseline, path), satellite = new SharedFeishuRouting(db, baseline, path)
  handles.push(ingress, satellite)
  const third = 'owner/superagent-playground', since = '2026-01-01T12:00:00Z'
  const kind = routedFeishuKind(satellite, () => third)
  const local = kind.schema.parse({ chats: [{ chatId: 'oc_before', listen: 'mentions' }], otherChats: 'none', directMessages: false })
  const allowedChat = (chatId: string) => kind.scope!({ meta: { chatId, direct: false } }, local).listened
  expect(satellite.config.projects).toHaveLength(2)
  const registry = openProjectRegistry(path)
  try {
    ingress.route(message('old', '项目：tftagent 原任务', { thread_id: 'omt_old', root_id: 'om_old' }))
    expect(satellite.config.projects).toHaveLength(2)
    const put = registry.prepare('INSERT INTO projectRouting VALUES (?,?,?,?,?,?,?,?,?,?)')
    registry.exec('BEGIN IMMEDIATE')
    put.run(third, chatId, '演示工单自动化', '["演示工单"]', '["ou_both"]', null, since, JSON.stringify({ ou_both: since }), null, 'version1')
    expect(ingress.config.projects).toHaveLength(2)
    registry.exec('COMMIT')
    const receipts = new DatabaseSync(db, { readOnly: true })
    try {
      const revisions = () => receipts.prepare('SELECT role,revision FROM feishu_config_applied ORDER BY role').all()
      expect(revisions()).toEqual([])
      ingress.confirmLoaded(tft, true)
      expect(revisions()).toEqual([{ role: 'ingress', revision: 'version1' }])
      satellite.confirmLoaded(third, false)
      expect(revisions()).toEqual([{ role: 'ingress', revision: 'version1' }, { role: 'target', revision: 'version1' }])
      const version = receipts.prepare('PRAGMA data_version')
      const before = version.get()
      satellite.confirmLoaded(third, false)
      expect(version.get()).toEqual(before)
      registry.exec("UPDATE projectRouting SET revision='version2'")
      ingress.confirmLoaded(tft, true)
      expect(revisions()).toEqual([{ role: 'ingress', revision: 'version2' }, { role: 'target', revision: 'version1' }])
    } finally { receipts.close() }
    expect(allowedChat('oc_before')).toBe(false)
    const early = message('early', '项目：superagent-playground', { create_time: '2026-01-01T01:00:00Z' })
    ingress.route(early)
    ingress.route(message('new', '项目：superagent-playground 帮我读 README'))
    ingress.route(message('reply', '也叫 superagent-playground', { thread_id: 'omt_old', mentions: [] }))
    expect(ids(satellite, third)).toEqual(['om_new'])
    expect(ids(satellite, tft)).toEqual(['om_old', 'om_reply'])
    ingress.route(message('semantic', '请检查演示工单的说明'))
    const [task] = ingress.pendingIntents()
    expect(task?.projects.find(p => p.repository === third)?.intent?.signals).toEqual(['演示工单'])
    ingress.resolveIntent('om_semantic', third)
    expect(ids(satellite, third)).toEqual(['om_new', 'om_semantic'])
    registry.prepare('UPDATE projectRouting SET dedicatedChatId=?').run('oc_after')
    expect(allowedChat('oc_after')).toBe(true)
    expect(allowedChat('oc_before')).toBe(false)
    registry.exec('UPDATE projectRouting SET sharedChatId=NULL')
    expect(satellite.owns(third, chatId, 'om_new')).toBe(false)
    registry.prepare('UPDATE projectRouting SET sharedChatId=?').run(chatId)
    expect(satellite.owns(third, chatId, 'om_new')).toBe(true)
    registry.exec("UPDATE projectRouting SET signals='invalid'")
    expect(() => satellite.pending(third)).toThrow()
    registry.exec("UPDATE projectRouting SET signals='[\"演示工单\"]'")
    expect(ids(satellite, third)).toEqual(['om_new', 'om_semantic'])
    expect(ids(satellite, sdk)).toEqual([])
  } finally { registry.close() }
})

it('waits for the real topic root when a thread-only mention names a different project', () => {
  const r = open()
  r.route(message('sdk', 'agentarts-sdk-python'))
  r.route(message('maybe', '@SuperAgent tftagent', { thread_id: 'omt_unknown' }))
  expect(r.hasTopic(chatId, 'omt_unknown')).toBe(false)
  expect(r.pending(tft)).toEqual([])
  expect(r.owns(tft, chatId, 'om_maybe')).toBe(false)
  r.route(message('sdk', 'agentarts-sdk-python', { thread_id: 'omt_unknown', root_id: 'om_sdk' }))
  expect(r.pending(sdk).map(t => t.meta.messageId)).toEqual(['om_sdk', 'om_maybe'])
  expect(r.pending(sdk)[1]?.meta.sharedFeishuRoot).toBe('om_sdk')
  expect(r.pending(tft)).toEqual([])
  // The same incomplete metadata can also describe a new root; verification must unblock it exactly once.
  const fresh = message('fresh', '@SuperAgent tftagent', { thread_id: 'omt_fresh' })
  r.route(fresh)
  r.route(message('freshreply', 'follow without a project token', { thread_id: 'omt_fresh', mentions: [] }))
  expect(r.pending(tft)).toEqual([])
  r.route(message('fresh', '@SuperAgent tftagent', { root_id: 'om_fresh' }))
  r.route(fresh)
  expect(r.pending(tft).map(t => t.meta.messageId)).toEqual(['om_fresh', 'om_freshreply'])
  expect(r.pending(tft)[0]?.meta.threadId).toBe('omt_fresh')
})

const intentSince = '2026-01-01T12:00:00Z'
const semantic = { ...manifest, intentSince }
const ids = (r: SharedFeishuRouting, repository: string) => r.pending(repository).map(t => t.meta.messageId)

it('uses the named project even when the requester mentions another repository for reference', () => {
  const r = open(semantic)
  r.route(message('docs', '项目：agentarts-sdk-python，请在文档中提一下如何与 tftagent 配合。'))
  r.route(message('two', '项目：tftagent，项目：agentarts-sdk-python，请分别检查接口。'))
  r.route(message('missing', '项目：agentarts-sdk-pythn，请参考 tftagent 的接口。'))
  r.route(message('denied', '项目：agentarts-sdk-python，请参考 tftagent 的接口。', { sender_id: 'ou_tft' }))
  expect(ids(r, sdk)).toEqual(['om_docs'])
  expect(ids(r, tft)).toEqual([])
  expect(r.pendingQuestions().map(item => item.rootId).sort()).toEqual(['om_missing', 'om_two'])
})

it('does not assign a task to the only named repository when the requester excludes it', () => {
  const r = open(semantic)
  r.route(message('definition', '不要改 tftagent，请查 AgentArtsRuntimeApp 的定义。'))
  r.route(message('reference', '参考 tftagent 的帮助页，请检查这个运行时的文档。'))
  r.route(message('not_selected', '不要改项目：tftagent，请查 AgentArtsRuntimeApp 的定义。'))
  r.route(message('readonly', 'tftagent 请检查 README，不要改文件。'))
  expect(ids(r, tft)).toEqual(['om_readonly'])
  const available = [...ids(r, sdk), ...r.pendingIntents().map(item => item.rootId), ...r.pendingQuestions().map(item => item.rootId)]
  expect(available.sort()).toEqual(['om_definition', 'om_not_selected', 'om_reference'])
})

it('delivers a new repository-name answer to a later worker question in an already confirmed topic', () => {
  const r = open(semantic)
  const root = message('readme', '请更新 README 里的集成说明。', { root_id: 'om_readme', thread_id: 'omt_readme' })
  r.route(root)
  r.resolveIntent('om_readme', null)
  r.ackQuestion('om_readme', 'om_choose_project', 'omt_readme')
  const choice = message('choose_sdk', 'agentarts-sdk-python', { parent_id: 'om_choose_project', thread_id: 'omt_readme', mentions: [] })
  r.route(choice)
  expect(ids(r, sdk)).toEqual(['om_readme'])
  r.ack(sdk, root.id)

  // The worker subsequently asks which repository the documentation should use as its example.
  const answer = message('example_repo', 'tftagent', { parent_id: 'om_worker_question', root_id: 'om_readme', thread_id: 'omt_readme', mentions: [] })
  r.route(answer)
  r.route(choice)
  r.route(answer)
  r.route(message('repeat_choice', 'tftagent', { parent_id: 'om_choose_project', thread_id: 'omt_readme', mentions: [] }))
  r.route(message('thread_answer', 'tftagent', { thread_id: 'omt_readme', mentions: [] }))
  expect(ids(r, sdk)).toEqual(['om_example_repo', 'om_thread_answer'])
  expect(ids(r, tft)).toEqual([])
})

it('keeps explicit roots authoritative, rejects a pre-activation replay and resolves a classified root once', () => {
  const primary = open(semantic), satellite = open(semantic)
  primary.route(message('old', '核对棋盘', { create_time: '2026-01-01T04:00:00Z' }))
  primary.route(message('one', '游戏棋盘天选刷新后格子数量正确吗？', { thread_id: 'omt_1', root_id: 'om_one' }))
  primary.route(message('explicit', '项目：agentarts-sdk-python 查棋盘'))
  primary.route(message('forbidden', '项目：agentarts-sdk-python 请检查棋盘和平衡配置', { sender_id: 'ou_tft' }))
  primary.resolveIntent('om_forbidden', tft, 'profile')
  primary.route(message('typo', '项目：bad-name 查棋盘'))
  primary.route(message('foreign', 'other/tftagent 查棋盘'))
  expect(ids(satellite, sdk)).toEqual(['om_explicit'])
  expect(primary.pendingIntents().map(v => v.rootId)).toEqual(['om_one'])
  expect(primary.pendingQuestions().map(v => v.rootId).sort()).toEqual(['om_foreign', 'om_typo'])
  const reply = message('r', '请核对玩法', { root_id: 'om_one', mentions: [] })
  satellite.route(reply)
  primary.resolveIntent('om_one', tft, 'model')
  satellite.resolveIntent('om_one', sdk, 'model')
  primary.route(message('one', '项目：agentarts-sdk-python'))
  expect(ids(satellite, tft)).toEqual(['om_one', 'om_r'])
  expect(ids(satellite, sdk)).toEqual(['om_explicit'])
  expect(satellite.pending(tft)[0]?.text).toBe('游戏棋盘天选刷新后格子数量正确吗？')
  expect(satellite.pending(tft).every(t => t.ticketTopicRoot === message('one', '').id)).toBe(true)
})

it('awaits the original sender in the original topic, then delivers the original task and buffered work, without dispatching control messages', () => {
  const p = open(semantic)
  const root = message('ask', '@机器人 帮我修测试', { thread_id: 'omt_ask', root_id: 'om_ask' })
  p.route(root); p.route(message('otherroot', '另一个模糊问题'))
  p.resolveIntent('om_ask', null); p.resolveIntent('om_otherroot', null)
  const send = p.pendingQuestions().find(q => q.rootId === 'om_ask')!
  expect(send.repositories).toEqual([tft, sdk])
  expect(p.beginQuestion('om_ask')).toBe('first')
  p.route(message('earlywork', '还有上次的用例也要查', { root_id: 'om_ask', mentions: [] }))
  // The user sees Feishu's prompt before the sender can commit its acknowledgement and the service restarts.
  const pick = message('choose', '项目：agentarts-sdk-python', { parent_id: 'om_question', mentions: [] })
  p.route(pick)
  p.route(message('unauthorized', 'tftagent', { root_id: 'om_ask', sender_id: 'ou_tft', mentions: [] }))
  p.route(message('nested', '查询覆盖率', { parent_id: 'om_choose', mentions: [] }))
  expect([...p.pending(tft), ...p.pending(sdk)]).toEqual([])
  handles.pop()!.close()
  const next = open(semantic)
  expect(next.pendingQuestions().find(q => q.rootId === 'om_ask')?.key).toBe(send.key)
  expect(next.beginQuestion('om_ask')).toBe('reconcile')
  next.ackQuestion('om_ask', 'om_question', 'omt_ask'); next.ackQuestion('om_ask', 'om_question', 'omt_ask')
  next.route(pick)
  next.route(message('retryPick', 'tftagent', { thread_id: 'omt_ask', mentions: [] }))
  expect(ids(next, sdk)).toEqual(['om_ask', 'om_earlywork', 'om_nested'])
  expect(next.pending(sdk)[0]?.text).toBe(root.text)
  expect(ids(next, tft)).toEqual([])
  expect(next.unresolvedTopics().map(q => q.rootId)).toEqual(['om_otherroot'])
})

it('limits questions and classification to authorized targets and fences stale decisions, replays, cancelled delivery and disabled features', () => {
  const r = open(semantic)
  r.route(message('weak', '哪一项要改？', { sender_id: 'ou_tft' }))
  expect(r.pendingIntents()[0]?.projects.map(p => p.repository)).toEqual([tft])
  r.resolveIntent('om_weak', sdk, 'model')
  expect(r.pendingQuestions()[0]?.repositories).toEqual([tft])
  r.retryQuestion('om_weak')
  expect(r.pendingQuestions()).toEqual([])
  r.discardQuestion('om_weak')
  r.resolveIntent('om_weak', tft, 'model')
  r.route(message('weak', 'tftagent', { sender_id: 'ou_tft' }))
  expect(ids(r, tft)).toEqual([])
  r.route(message('next', '需要查哪个？', { sender_id: 'ou_tft' }))
  expect(open().pendingIntents()).toEqual([])
  const revoked = open({ ...semantic, projects: [{ repository: tft, allowedUsers: ['ou_both'] }] })
  revoked.resolveIntent('om_next', tft)
  expect(revoked.pendingIntents()).toEqual([])
  expect(ids(revoked, tft)).toEqual([])
  r.resolveIntent('om_next', null)
  r.ackQuestion('om_next', 'om_ack')
  r.route(message('other', 'tftagent', { sender_id: 'ou_both', root_id: 'om_next', mentions: [] }))
  r.route(message('typo', 'tftagnet', { sender_id: 'ou_tft', parent_id: 'om_ack', mentions: [] }))
  r.route(message('wrong', 'agentarts-sdk-python', { sender_id: 'ou_tft', parent_id: 'om_ack', mentions: [] }))
  expect(ids(r, tft)).toEqual([])
  r.route(message('right', 'tftagent', { sender_id: 'ou_tft', parent_id: 'om_ack', mentions: [] }))
  expect(ids(r, tft)).toEqual(['om_next'])
})
