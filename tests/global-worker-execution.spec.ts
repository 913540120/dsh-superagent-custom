import { mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { GlobalWorkerPool } from '../src/executor/global-worker-pool.ts'
import { KV } from '../src/kv.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { deferred, waitUntil } from './fixtures/async.ts'

let root: string, other: GlobalWorkerPool, h: Host, memory: number | undefined
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'dsh-executor-pool-'))
  const path = join(root, 'pool.sqlite')
  memory = 30
  const owner = { pid: 1, birth: '1', boot: 'test', invocation: '', groupPath: '', groupInode: '' }
  other = new GlobalWorkerPool(path, 'other', owner, () => true, () => memory)
  vi.spyOn(GlobalWorkerPool, 'open').mockImplementation(project => new GlobalWorkerPool(path, project, owner, () => true, () => memory))
  h = await startRuntime()
})
afterEach(async () => {
  try { await h.stop() } finally { other.close(); rmSync(root, { recursive: true, force: true }) }
})

function enableMemoryAdmission() {
  const db = new DatabaseSync(join(root, 'pool.sqlite'))
  try { db.exec('UPDATE worker_capacity SET limitValue=4,memoryLimitPercent=60') } finally { db.close() }
}

it('defers preparation and Worker creation at 60%, then resumes the original assignment without disturbing a running task', async () => {
  enableMemoryAdmission()
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 2, prepare: 'make worktree' } })
  const first = await h.acceptedTicket(feishu('memory-holder', '@bot first'))
  const originalAgent = h.agents.get(first.sessionId)
  expect(originalAgent?.status).toBe('running')
  const preparations = () => h.subprocess.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh').length
  expect(preparations()).toBe(1)

  memory = 60
  const queued = await h.acceptedTicket(feishu('memory-waiting', '@bot second'))
  const assignment = queued.ticket.assignments[0]!
  expect(assignment.state).toBe('pending')
  expect(h.agents.has(queued.sessionId)).toBe(false)
  expect(preparations()).toBe(1)
  expect(h.agents.get(first.sessionId)).toBe(originalAgent)
  expect(originalAgent?.status).toBe('running')

  memory = 59.99
  await waitUntil(() => h.agents.get(queued.sessionId)?.status === 'running', 12_000)
  expect(h.runtime.store.tickets.get(queued.ticket.id)?.assignments).toMatchObject([{ id: assignment.id, state: 'running' }])
  expect(h.runtime.store.tickets.get(queued.ticket.id)?.assignments).toHaveLength(1)
  expect(preparations()).toBe(2)
  expect(h.runtime.executor.activeCount()).toBe(2)
  expect(h.agents.get(first.sessionId)).toBe(originalAgent)
}, 15_000)

it('also gates a direct native Session step until a reliable below-threshold memory sample returns', async () => {
  enableMemoryAdmission()
  const task = await h.acceptedTicket(feishu('native-memory', '@bot inspect README'))
  const agent = h.agents.get(task.sessionId)!
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  await waitUntil(() => h.runtime.executor.activeCount() === 0)
  memory = undefined
  const signal = new AbortController()
  const next = vi.fn(async () => ({ kind: 'reject' as const }))
  agent.status = 'running'
  const step = agentEvents(h.ctx, agent as unknown as Agent).waterfall('agent/pre-step',
    { turn: 2, step: 1, messages: [], signal: signal.signal }, next)
  try {
    await h.runtime.idle()
    expect(next).not.toHaveBeenCalled()
    expect(h.runtime.executor.activeCount()).toBe(0)
    memory = 59.99
    await step
    expect(next).toHaveBeenCalledOnce()
    expect(h.runtime.executor.activeCount()).toBe(1)
  } finally { signal.abort(); await step }
}, 15_000)

it('keeps a third assignment pending, then automatically starts its original assignment in the freed slot', async () => {
  expect(other.tryAcquire('A')).toBe(true)
  const first = await h.acceptedTicket(feishu('first', '@bot first'))
  expect(h.runtime.executor.activeCount()).toBe(1)
  const s = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...s, executor: { ...s.executor, maxWorkers: 2 } })
  const queued = await h.acceptedTicket(feishu('third', '@bot third'))
  const assignment = queued.ticket.assignments[0]!
  expect(assignment.state).toBe('pending')
  expect(h.agents.has(queued.sessionId)).toBe(false)
  expect(h.agents.get(first.sessionId)?.status).toBe('running')
  other.release('A')
  await waitUntil(() => h.agents.get(queued.sessionId)?.status === 'running', 12_000)
  expect(h.runtime.store.tickets.get(queued.ticket.id)?.assignments).toMatchObject([{ id: assignment.id, state: 'running' }])
  expect(h.runtime.executor.activeCount()).toBe(2)
}, 15_000)

it('starts a second preparation while the first holds one of the two shared seats', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, maxWorkers: 2, prepare: 'make worktree' } })
  const first = feishu('first', '@bot first'), second = feishu('second', '@bot second')
  h.runtime.receive(first)
  h.runtime.receive(second)
  await h.runtime.idle()
  const prepared = deferred()
  h.hooks.prepare = prepared.promise
  const preparing = () => h.subprocess.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh').length
  try {
    await h.route({ kind: 'accept', trigger_id: first.id, title: 'First', worktree_name: 'first', acknowledgement: 'Received.' })
    await waitUntil(() => preparing() === 1)
    await h.route({ kind: 'accept', trigger_id: second.id, title: 'Second', worktree_name: 'second', acknowledgement: 'Received.' })
    await vi.waitFor(() => expect(preparing()).toBe(2))
    expect(other.tryAcquire('third')).toBe(false)
  } finally {
    prepared.resolve()
    await h.runtime.idle()
  }
})

it('releases a failed preparation so another project can use its seat', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'make worktree' } })
  expect(other.tryAcquire('already working')).toBe(true)
  const prepare = deferred()
  h.hooks.prepare = prepare.promise
  const pending = h.acceptedTicket(feishu('prepare', '@bot read this repository'))
  try {
    await waitUntil(() => h.subprocess.spawn.mock.calls.some(([spec]) => spec.argv[0] === 'sh'))
    expect(other.tryAcquire('waiting')).toBe(false)
  } finally { prepare.reject(new Error('Checkout failed')) }
  const { ticket } = await pending
  expect(ticket.assignments[0]?.report?.state).toBe('failed')
  await waitUntil(() => other.tryAcquire('waiting'))
})

it('aborts preparation on a committed stop and holds the seat until the subprocess exits', async () => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'make worktree' } })
  expect(other.tryAcquire('active')).toBe(true)
  const prepare = deferred()
  h.hooks.prepare = prepare.promise
  const pending = h.acceptedTicket(feishu('slow', '@bot review this file'))
  try {
    const prepareCall = () => h.subprocess.spawn.mock.calls.find(([spec]) => spec.argv[0] === 'sh')
    await waitUntil(() => !!prepareCall())
    const { signal } = prepareCall()![0] as { argv: readonly string[]; signal: AbortSignal }
    const ticketId = h.runtime.store.tickets.list()[0]!.id
    expect(() => h.runtime.store.atomic(() => {
      h.runtime.engine.stopTicket(ticketId)
      throw new Error('rolled back')
    })).toThrow('rolled back')
    expect(signal.aborted).toBe(false)
    h.runtime.engine.stopTicket(ticketId)
    expect(signal.aborted).toBe(true)
    expect(other.tryAcquire('waiting')).toBe(false)
  } finally { prepare.resolve() }
  const { ticket, sessionId } = await pending
  expect(ticket.ended?.outcome).toBe('stopped')
  expect(h.agents.has(sessionId)).toBe(false)
  await waitUntil(() => other.tryAcquire('waiting'))
})

it.each([false, true])('preserves incomplete workspaces through retries (legacy failed launch: %s)', async legacy => {
  const settings = h.runtime.store.settings()
  h.runtime.store.saveSettings({ ...settings, executor: { ...settings.executor, prepare: 'make worktree' } })
  const prepare = deferred()
  h.hooks.prepare = prepare.promise
  const pending = h.acceptedTicket(feishu('incomplete', '@bot review this checkout'))
  const prepareCount = () => h.subprocess.spawn.mock.calls.filter(([spec]) => spec.argv[0] === 'sh').length
  try {
    await waitUntil(() => prepareCount() === 1)
    const workspace = h.runtime.store.tickets.list()[0]!.execution!.directory
    mkdirSync(workspace, { recursive: true })
    writeFileSync(join(workspace, 'notes.txt'), 'partial checkout')
  } finally { prepare.reject(new Error('Checkout interrupted')) }
  const { ticket, sessionId } = await pending
  const workspace = ticket.execution!.directory
  const marker = KV.executor.preparing(ticket.id)
  expect(ticket.assignments[0]?.report?.state).toBe('failed')
  expect(h.runtime.store.get(marker)).toBe(workspace)
  if (legacy) h.runtime.store.delete(marker)
  h.hooks.prepare = undefined
  for (let attempt = 0; attempt < 2; attempt++) {
    h.runtime.engine.retryTicket(ticket.id)
    await h.runtime.idle()
    expect(h.runtime.store.tickets.get(ticket.id)?.assignments.at(-1)?.report).toMatchObject({
      state: 'blocked', summary: expect.stringContaining('Its files have been preserved'),
    })
    expect(h.agents.has(sessionId)).toBe(false)
    expect(prepareCount()).toBe(1)
    expect(readFileSync(join(workspace, 'notes.txt'), 'utf8')).toBe('partial checkout')
  }
  // The operator preserves the partial work and gives preparation a clean path.
  renameSync(workspace, workspace + '-saved')
  h.runtime.engine.retryTicket(ticket.id)
  await h.runtime.idle()
  expect(prepareCount()).toBe(2)
  expect(h.agents.get(sessionId)?.status).toBe('running')
  expect(h.runtime.store.get(marker)).toBeUndefined()
  expect(readFileSync(join(workspace + '-saved', 'notes.txt'), 'utf8')).toBe('partial checkout')
})

it('retains a seat until shell work ends and gates a direct session step when both seats are occupied', async () => {
  expect(other.tryAcquire('A')).toBe(true)
  const one = await h.acceptedTicket(feishu('one', '@bot one'))
  const agent = h.agents.get(one.sessionId)!
  const job = h.jobs.run(one.sessionId)
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  await h.runtime.idle()
  expect(other.tryAcquire('B')).toBe(false)
  // The fixture simulates a job's normal reply by waking the worker. Its next idle frees the seat.
  h.jobs.end(job)
  agent.status = 'idle'
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  await waitUntil(() => other.tryAcquire('B'))
  const signal = new AbortController()
  const next = vi.fn(async () => ({ kind: 'reject' as const }))
  agent.status = 'running'
  const step = agentEvents(h.ctx, agent as unknown as Agent).waterfall('agent/pre-step',
    { turn: 2, step: 1, messages: [], signal: signal.signal }, next)
  expect(h.runtime.executor.activeCount()).toBe(0)
  expect(next).not.toHaveBeenCalled()
  other.release('B')
  await step
  expect(next).toHaveBeenCalledOnce()
  expect(h.runtime.executor.activeCount()).toBe(1)
})

it('drains the shell jobs and children of an unloaded session before giving its seats to another host on reload', async () => {
  expect(other.tryAcquire('A')).toBe(true)
  const task = await h.acceptedTicket(feishu('unloaded', '@bot unloaded'))
  const agent = h.agents.get(task.sessionId)!
  const job = h.jobs.run(task.sessionId)
  const child = h.subagents.spawn(task.sessionId)
  agent.status = 'idle'
  h.agents.delete(task.sessionId)
  h.ctx.emit('agent/status', { agent, status: 'idle' } as never)
  await h.runtime.idle()
  expect(other.tryAcquire('B')).toBe(false)
  h.jobs.service.kill.mockReturnValue('requested')
  const stopped = h.runtime.stop()
  await waitUntil(() => h.jobs.service.kill.mock.calls.some(([id]) => id === job))
  expect(other.tryAcquire('B')).toBe(false)
  h.jobs.end(job, 'killed')
  await stopped
  expect(h.subagents.live(child)).toBe(false)
  expect(other.tryAcquire('B')).toBe(true)
})
