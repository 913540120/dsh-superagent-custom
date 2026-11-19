import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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
