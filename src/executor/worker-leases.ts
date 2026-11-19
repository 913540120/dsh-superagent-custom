import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { setTimeout as sleep } from 'node:timers/promises'
import { Later } from '../app/effects.ts'
import type { GlobalWorkerPool } from './global-worker-pool.ts'
import { sessionQuiet } from './background.ts'

/** Bridges the host-wide pool to the lifetime of a DSH worker, including preparation and background jobs. */
export class WorkerLeases {
  private readonly held = new Set<string>()
  private readonly pins = new Map<string, number>()
  private readonly watching = new Map<string, AbortController>()
  private readonly agents = new Map<string, Agent>()
  private readonly sweep: ReturnType<typeof setInterval>

  constructor(private readonly pool: GlobalWorkerPool, private readonly ctx: Context, private readonly lifetime: AbortSignal,
    private readonly report: (error: unknown) => void) {
    // Retry cleanup after a temporary SQLite lock or a Session disposal without an idle notification.
    this.sweep = setInterval(() => { for (const ticket of this.held) this.checkIdle(ticket) }, 2000)
    this.sweep.unref()
  }

  holds(ticket: string): boolean { return this.held.has(ticket) }
  tickets(): string[] { return [...this.held] }

  agentFor(ticket: string): Agent | undefined {
    const agent = this.ctx.agents.get(`worker-${ticket}` as SessionId)
    if (agent && this.holds(ticket)) this.agents.set(ticket, agent)
    return agent ?? this.agents.get(ticket)
  }

  private acquire(ticket: string): void {
    if (this.lifetime.aborted) throw new Later('Worker host is stopping')
    if (!this.held.has(ticket)) {
      let granted = false
      try { granted = this.pool.tryAcquire(ticket) } catch (error) { this.report(error) }
      if (!granted) throw new Later('Waiting for a server worker slot')
      this.held.add(ticket)
    }
    this.watching.get(ticket)?.abort()
    this.watching.delete(ticket)
  }

  /** Keep the seat while asynchronous preparation or delivery is in flight, before the DSH turn becomes visible. */
  pin(ticket: string): () => void {
    this.acquire(ticket)
    this.pins.set(ticket, (this.pins.get(ticket) ?? 0) + 1)
    return () => {
      const left = this.pins.get(ticket)! - 1
      if (left) this.pins.set(ticket, left)
      else this.pins.delete(ticket)
      this.checkIdle(ticket)
    }
  }

  /** Native session messages and job notifications can start DSH directly. Gate its first step before any model or tool work. */
  async admitStep(ticket: string, turn: AbortSignal, locallyAvailable: () => boolean): Promise<boolean> {
    const signal = AbortSignal.any([this.lifetime, turn])
    while (!signal.aborted) {
      if (this.holds(ticket) || locallyAvailable()) {
        try { this.acquire(ticket); return true } catch (error) { if (!(error instanceof Later)) throw error }
      }
      await sleep(1000, undefined, { signal }).catch(error => { if (!signal.aborted) throw error })
    }
    this.cancelWaiting(ticket)
    return false
  }

  cancelWaiting(ticket: string): void {
    if (!this.holds(ticket)) {
      try { this.pool.release(ticket) } catch (error) { this.report(error) }
    }
  }

  /** Observe every background job, even one the worker handed off to a person before becoming idle. */
  checkIdle(ticket: string): void {
    if (this.lifetime.aborted || !this.holds(ticket) || this.pins.has(ticket) || this.watching.has(ticket)) return
    const agent = this.agentFor(ticket)
    if (agent?.status === 'running') return
    const check = new AbortController()
    this.watching.set(ticket, check)
    const signal = AbortSignal.any([this.lifetime, check.signal])
    void sessionQuiet(this.ctx, `worker-${ticket}`, agent, signal).then(ended => {
      if (!ended || signal.aborted || this.pins.has(ticket) || this.agentFor(ticket)?.status === 'running') return
      this.pool.release(ticket)
      this.held.delete(ticket)
      this.agents.delete(ticket)
    }).catch(this.report).finally(() => {
      if (this.watching.get(ticket) === check) this.watching.delete(ticket)
    })
  }

  async close(): Promise<void> {
    clearInterval(this.sweep)
    for (const check of this.watching.values()) check.abort()
    for (;;) {
      try { this.pool.close(); return } catch (error) { this.report(error) }
      await sleep(500)
    }
  }
}
