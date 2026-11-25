/** Machine-wide admission shared by the independent project runtimes on a managed Linux host. */
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const LIMIT = 2
// Effects normally poll every few seconds. A cancelled/paused waiter cannot indefinitely block the head of the queue.
const WAIT_FRESH_MS = 45_000

interface Owner {
  pid: number
  birth: string
  boot: string
  groupPath: string
  groupInode: string
  invocation: string
}

function gone(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code
  return code === 'ENOENT' || code === 'ESRCH'
}

function processStat(pid: number) {
  // comm is parenthesized and can itself contain spaces and parentheses. starttime is field 22.
  const contents = readFileSync(`/proc/${pid}/stat`, 'utf8')
  const fields = contents.slice(contents.lastIndexOf(')') + 2).split(' ')
  if (!/^\d+$/.test(fields[19] ?? '')) throw new Error('Unable to identify the worker runtime process')
  return { birth: fields[19]!, state: fields[0] }
}

function localOwner(): Owner {
  const pid = process.pid, boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8').trim()
  const invocation = process.env.INVOCATION_ID ?? ''
  const group = readFileSync('/proc/self/cgroup', 'utf8').split('\n').find(line => line.startsWith('0::/'))?.slice(3)
  if (invocation && !group) throw new Error('The managed worker pool needs a unified systemd cgroup')
  const groupPath = invocation && group ? join('/sys/fs/cgroup', group) : ''
  return { pid, birth: processStat(pid).birth, boot, invocation, groupPath,
    groupInode: groupPath ? String(statSync(groupPath, { bigint: true }).ino) : '' }
}

function ownerAlive(owner: Owner, self: Owner): boolean {
  if (owner.boot !== self.boot) return false
  try {
    const proc = processStat(owner.pid)
    if (proc.birth === owner.birth && proc.state !== 'Z' && proc.state !== 'X') return true
  } catch (error) { if (!gone(error)) return true }
  if (!owner.groupPath) return false
  // After an unexpected exit, systemd may still be stopping the service's shell jobs. Keep capacity until its
  // old cgroup is gone/empty, or the same service has started a new invocation after the stop job completed.
  if (owner.groupPath === self.groupPath && owner.invocation !== self.invocation) return false
  try {
    return String(statSync(owner.groupPath, { bigint: true }).ino) === owner.groupInode
      && !/^populated 0$/m.test(readFileSync(join(owner.groupPath, 'cgroup.events'), 'utf8'))
  } catch (error) { return !gone(error) }
}

/** Shares two worker slots across project hosts and queues waiting tickets in SQLite. */
export class GlobalWorkerPool {
  private readonly db: DatabaseSync
  private readonly ownerId = randomUUID()

  static open(project: string): GlobalWorkerPool | undefined {
    const path = process.env.DSH_SUPERAGENT_WORKER_POOL
    if (path === undefined) return undefined
    if (!isAbsolute(path)) throw new Error('DSH_SUPERAGENT_WORKER_POOL must be an absolute path')
    return new GlobalWorkerPool(path, project, localOwner())
  }

  constructor(path: string, private readonly project: string, private readonly self: Owner,
    private readonly isAlive: (owner: Owner, self: Owner) => boolean = ownerAlive) {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    try {
      chmodSync(path, 0o600)
      // Keep SQLite's default rollback journal: multiple units can bootstrap the same file simultaneously.
      // Negotiating journal modes during startup upgrades read locks and can bypass SQLite's busy handler.
      this.db.exec(`PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS worker_slot (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, ticket TEXT NOT NULL,
          owner TEXT NOT NULL, pid INTEGER NOT NULL, birth TEXT NOT NULL, boot TEXT NOT NULL,
          groupPath TEXT NOT NULL, groupInode TEXT NOT NULL, invocation TEXT NOT NULL,
          seen INTEGER NOT NULL, slot INTEGER UNIQUE CHECK(slot IN (1,2)),
          state TEXT GENERATED ALWAYS AS (CASE WHEN slot IS NULL THEN 'waiting' ELSE 'held' END) VIRTUAL,
          UNIQUE(project,ticket)
        )`)
      this.atomic(() => this.reap())
    } catch (error) { this.db.close(); throw error }
  }

  /** Retrying an acquisition renews a waiter's position; acquired seats have no wall-clock expiry. */
  tryAcquire(ticket: string): boolean {
    return this.atomic(() => {
      this.reap()
      const { pid, birth, boot, groupPath, groupInode, invocation } = this.self
      this.db.prepare(`INSERT INTO worker_slot(project,ticket,owner,pid,birth,boot,groupPath,groupInode,invocation,seen)
        VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(project,ticket) DO UPDATE SET seen=excluded.seen
        WHERE owner=excluded.owner AND slot IS NULL`)
        .run(this.project, ticket, this.ownerId, pid, birth, boot, groupPath, groupInode, invocation, Date.now())
      const own = this.db.prepare('SELECT owner,slot FROM worker_slot WHERE project=? AND ticket=?').get(this.project, ticket)!
      if (own.owner !== this.ownerId) return false
      if (own.slot !== null) return true
      const used = this.db.prepare('SELECT slot FROM worker_slot WHERE slot IS NOT NULL').all()
      if (used.length === LIMIT) return false
      // Rank free seats by project first, preserving FIFO among projects at equal utilization and within each project.
      const eligible = this.db.prepare(`SELECT owner,ticket FROM worker_slot AS waiter WHERE slot IS NULL
        ORDER BY (SELECT count(*) FROM worker_slot AS busy WHERE busy.project=waiter.project AND busy.slot IS NOT NULL)
          + row_number() OVER (PARTITION BY project ORDER BY seq), seq LIMIT ?`).all(LIMIT - used.length)
      if (!eligible.some(row => row.owner === this.ownerId && row.ticket === ticket)) return false
      const slot = used.some(row => row.slot === 1) ? 2 : 1
      this.db.prepare('UPDATE worker_slot SET slot=? WHERE owner=? AND ticket=?').run(slot, this.ownerId, ticket)
      return true
    })
  }

  /** Cancels a queued request or releases an occupied seat after the worker and its background work are quiet. */
  release(ticket: string): void {
    this.db.prepare('DELETE FROM worker_slot WHERE owner=? AND ticket=?').run(this.ownerId, ticket)
  }

  close(): void {
    // Keep the handle open on SQLITE_BUSY so a hot reload can retry cleanup in the same still-live process.
    this.db.prepare('DELETE FROM worker_slot WHERE owner=?').run(this.ownerId)
    this.db.close()
  }

  private reap(): void {
    this.db.prepare('DELETE FROM worker_slot WHERE slot IS NULL AND seen < ?').run(Date.now() - WAIT_FRESH_MS)
    const others = this.db.prepare(`SELECT DISTINCT owner,pid,birth,boot,groupPath,groupInode,invocation
      FROM worker_slot WHERE owner <> ?`).all(this.ownerId) as unknown as (Owner & { owner: string })[]
    for (const other of others) {
      if (!this.isAlive(other, this.self)) this.db.prepare('DELETE FROM worker_slot WHERE owner=?').run(other.owner)
    }
  }

  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); this.db.exec('COMMIT'); return result }
    catch (error) { this.db.exec('ROLLBACK'); throw error }
  }
}
