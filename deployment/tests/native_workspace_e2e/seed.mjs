// Loaded only into the offline test profile. Use the installed DSH session and workspace services.
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { mkdir, writeFile } from 'node:fs/promises'
import { watchFile, unwatchFile } from 'node:fs'
import { join } from 'node:path'

export const inject = ['sessionController', 'workspaceRegistry', 'sessionPersistence']
export async function apply(ctx) {
  if (process.env.DSH_SUPERAGENT_MANAGED_PROJECTS !== '1') return
  const label = process.env.FIXTURE_PROJECT
  const folder = join(process.env.HOME, label + '-workspace')
  const title = 'Read ' + label + ' fixture'
  // A migrated historical Session can have the same raw ID in two project stores.
  // Deliberately collide here so browser drafts must be scoped by project, too.
  const sessionId = 'worker-' + '2'.repeat(32)
  await mkdir(folder, { recursive: true })
  const workspace = await ctx.workspaceRegistry.create(folder)
  await ctx.sessionController.create({ workspaceId: workspace.id, sessionId, agentPreset: 'dsh-superagent-worker' })
  await ctx.sessionController.rename({ sessionId, title })
  const { agent, error } = await ctx.sessionController.resolveAgent(sessionId)
  if (error) throw new Error(error.message)
  const session = agent.session
  function writeTurn(turn, prompt, answer) {
    session.append('turn/start', { turn })
    session.append('user/message', createUserMessage({ source: { kind: 'user' },
      content: [{ type: 'text', text: prompt }] }), { surfaceOp: 'append' })
    session.append('step/start', { turn, step: 1 })
    session.append('assistant/message', { turn, step: 1, stream: [], message: createAssistantMessage({
      source: { provider: 'fixture', model: 'offline' }, content: [{ type: 'text', text: answer }],
    }) }, { surfaceOp: 'append' })
    session.append('step/end', { turn, step: 1 })
    session.append('turn/end', { turn, reason: { kind: 'completed' } })
  }
  if (!session.snapshotEvents().some(event => event.type === 'user/message')) {
    const history = Array.from({ length: 28 }, (_, index) =>
      `Historical ${label} workspace note ${index + 1}. This offline paragraph makes the original conversation scrollable; it does not execute a task.`).join('\n\n')
    writeTurn(1, 'Read the ' + label + ' workspace.', 'The **' + label + ' native result** refers to `README.md`.\n\n' + history)
    await ctx.sessionPersistence.flush()
  }
  await writeFile(join(process.env.HOME, label + '-seed.json'), JSON.stringify({
    sessionId, workspaceId: workspace.id, title, pid: process.pid,
  }))
  // These are offline fixture events, not an assertion that a model or Worker ran.
  const gate = join(process.env.HOME, 'publish-followup-' + label)
  const receipt = join(process.env.HOME, 'followup-' + label + '.json')
  const send = async stat => {
    if (!stat.ino) return
    unwatchFile(gate, send)
    writeTurn(2, 'Read the second line.', 'The **' + label + ' live update** belongs to the same Worker.')
    await ctx.sessionPersistence.flush()
    await writeFile(receipt, JSON.stringify({ sessionId, pid: process.pid, turn: 2 }))
  }
  watchFile(gate, { interval: 100, persistent: false }, send)
  ctx.effect(() => () => unwatchFile(gate, send))
}
