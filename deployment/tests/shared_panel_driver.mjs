// Integration fixture. Keep both routing handles open while the Python HTTP controller saves a third project.
import { createInterface } from 'node:readline'
import { SharedFeishuRouting } from '../../src/sources/feishu-routing.ts'
import { classifyProjectIntent } from '../../src/sources/feishu-project-intent.ts'
import { feishuTrigger } from '../../src/sources/feishu-trigger.ts'

const primary = SharedFeishuRouting.open(), target = SharedFeishuRouting.open()
const owner = 'example-org/'
const tft = owner + 'tftagent', sdk = owner + 'agentarts-sdk-python', playground = owner + 'superagent-playground'
function send(message, text, parent) {
  primary.route(feishuTrigger({ chat_id: 'oc_shared', chat_type: 'group', sender_type: 'user', sender_id: 'ou_person',
    create_time: new Date().toISOString(), message_id: message, content: text,
    mentions: parent ? [] : [{ id: 'ou_robot' }], ...(parent ? { root_id: parent, parent_id: parent } : {}) }, 'ou_robot', 'cli_robot'))
}
function snapshot() {
  return Object.fromEntries([tft, sdk, playground].map(repo => [repo, target.pending(repo).map(t => [t.meta.messageId, t.meta.sharedFeishuRoot])]))
}
try {
  send('om_tft', '项目：tftagent 查英雄')
  send('om_sdk', '项目：agentarts-sdk-python 查运行时')
  console.log(JSON.stringify(snapshot()))
  for await (const command of createInterface({ input: process.stdin })) {
    if (command !== 'verify') break
    send('om_play', '请检查派单演示用的小例子')
    for (const task of primary.pendingIntents()) {
      const decision = await classifyProjectIntent(task.text, task.projects)
      primary.resolveIntent(task.rootId, decision.repository ?? null)
    }
    send('om_follow', '接着读上一条里那个文件', 'om_play')
    send('om_old', '这个也叫 superagent-playground，继续刚才的问题', 'om_tft')
    primary.confirmLoaded(sdk, true)
    target.confirmLoaded(playground, false)
    console.log(JSON.stringify(snapshot()))
  }
} finally { target.close(); primary.close() }
