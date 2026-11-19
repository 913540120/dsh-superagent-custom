import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { agentEvents } from '@deepseek-ai/dsh-agent'
import { GlobalWorkerPool } from '../src/executor/global-worker-pool.ts'
import { feishu, startRuntime, type Host } from './fixtures/host.ts'
import { waitUntil } from './fixtures/async.ts'

let root: string, other: GlobalWorkerPool, h: Host
beforeEach(async () => {
  root = mkdtempSync(join(tmpdir(), 'dsh-executor-pool-'))
  const path = join(root, 'pool.sqlite')
  const owner = { pid: 1, birth: '1', boot: 'test', invocation: '', groupPath: '', groupInode: '' }
  other = new GlobalWorkerPool(path, 'other', owner, () => true)
  vi.spyOn(GlobalWorkerPool, 'open').mockImplementation(project => new GlobalWorkerPool(path, project, owner, () => true))
  h = await startRuntime()
})
afterEach(async () => {
  try { await h.stop() } finally { other.close(); rmSync(root, { recursive: true, force: true }) }
})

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
