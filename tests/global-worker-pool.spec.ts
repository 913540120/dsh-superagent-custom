import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { GlobalWorkerPool, memoryUsedPercent } from '../src/executor/global-worker-pool.ts'

let dir: string, path: string
const pools: GlobalWorkerPool[] = []
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'worker-pool-')); path = join(dir, 'pool.sqlite') })
afterEach(() => {
  for (const pool of pools.splice(0)) pool.close()
  rmSync(dir, { recursive: true, force: true })
})
function instance(project: string, pid: number, live = () => true, memory?: () => number | undefined) {
  const pool = new GlobalWorkerPool(path, project, { pid, birth: '123', boot: 'boot', invocation: '', groupPath: '', groupInode: '' }, live, memory)
  pools.push(pool)
  return pool
}
function edit(query: string) {
  const db = new DatabaseSync(path)
  try { db.exec(query) } finally { db.close() }
}
function rows(query: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try { return db.prepare(query).all() } finally { db.close() }
}

it('lends both seats to one project and gives the next seat to a waiting project with no worker', () => {
  const sdk = instance('sdk', 100), tft = instance('tft', 101)
  expect(sdk.tryAcquire('1')).toBe(true)
  expect(sdk.tryAcquire('2')).toBe(true)
  expect(sdk.tryAcquire('3')).toBe(false)
  expect(tft.tryAcquire('1')).toBe(false)
  expect(sdk.tryAcquire('1')).toBe(true)
  sdk.release('2')
  expect(sdk.tryAcquire('3')).toBe(false)
  expect(tft.tryAcquire('1')).toBe(true)
  tft.release('1')
  expect(sdk.tryAcquire('3')).toBe(true)
})

it('preserves same-project queue order, and cancellation immediately removes a waiting request', () => {
  const p = instance('p', 1)
  for (const t of ['1', '2']) expect(p.tryAcquire(t)).toBe(true)
  for (const t of ['3', '4']) expect(p.tryAcquire(t)).toBe(false)
  p.release('1')
  expect(p.tryAcquire('4')).toBe(false)
  p.release('3')
  expect(p.tryAcquire('4')).toBe(true)
})

it('reads shared capacity changes without restarting and never preempts holders when the limit falls', () => {
  const p = instance('p', 1), q = instance('q', 2)
  edit('UPDATE worker_capacity SET limitValue=4')
  for (const ticket of ['1', '2', '3', '4']) expect(p.tryAcquire(ticket)).toBe(true)
  expect(q.tryAcquire('next')).toBe(false)
  edit('UPDATE worker_capacity SET limitValue=2')
  for (const ticket of ['1', '2', '3', '4']) expect(p.tryAcquire(ticket)).toBe(true)
  for (const ticket of ['1', '2']) {
    p.release(ticket)
    expect(q.tryAcquire('next')).toBe(false)
  }
  p.release('3')
  expect(q.tryAcquire('next')).toBe(true)
  expect(rows('SELECT count(slot) AS held FROM worker_slot')).toEqual([{ held: 2 }])
  // The old #4 lease can outlive a lower configured limit, without creating a third holder.
  expect(rows('SELECT slot FROM worker_slot WHERE project=\'p\'')).toEqual([{ slot: 4 }])
  const r = instance('r', 3)
  expect(r.tryAcquire('later')).toBe(false)
  expect(rows('SELECT limitValue FROM worker_capacity')).toEqual([{ limitValue: 2 }])
})

it('holds new tickets at the memory threshold and resumes the same queue without interrupting holders', () => {
  let memory = 59
  const p = instance('p', 1, () => true, () => memory)
  edit('UPDATE worker_capacity SET limitValue=4,memoryLimitPercent=60')
  expect(p.tryAcquire('holder')).toBe(true)
  memory = 60
  expect(p.tryAcquire('holder')).toBe(true)
  expect(p.tryAcquire('first')).toBe(false)
  const seq = rows("SELECT seq FROM worker_slot WHERE ticket='first'")
  memory = 99
  expect(p.tryAcquire('second')).toBe(false)
  expect(p.tryAcquire('first')).toBe(false)
  expect(rows("SELECT seq FROM worker_slot WHERE ticket='first'")).toEqual(seq)
  memory = 40
  // Leave only one vacancy so that resumption also checks FIFO rather than merely an available slot.
  edit('UPDATE worker_capacity SET limitValue=2')
  expect(p.tryAcquire('second')).toBe(false)
  expect(p.tryAcquire('first')).toBe(true)
  p.release('holder')
  expect(p.tryAcquire('second')).toBe(true)
})

it.each([undefined, Number.NaN, Number.POSITIVE_INFINITY, -1, 101])('fails closed on unavailable or invalid memory samples (%s)', sample => {
  const p = instance('p', 1, () => true, () => sample)
  edit('UPDATE worker_capacity SET memoryLimitPercent=60')
  expect(p.tryAcquire('t')).toBe(false)
  expect(rows('SELECT state FROM worker_slot')).toEqual([{ state: 'waiting' }])
})

it('fails closed on memory-read errors, and can disable the guard without replacing the waiter', () => {
  const p = instance('p', 1, () => true, () => { throw new Error('unavailable') })
  edit('UPDATE worker_capacity SET memoryLimitPercent=60')
  expect(p.tryAcquire('t')).toBe(false)
  const seq = rows("SELECT seq FROM worker_slot WHERE ticket='t'")
  edit('UPDATE worker_capacity SET memoryLimitPercent=NULL')
  expect(p.tryAcquire('t')).toBe(true)
  expect(rows("SELECT seq FROM worker_slot WHERE ticket='t'")).toEqual(seq)
})

it('uses MemAvailable, and rejects incomplete or invalid Linux memory data', () => {
  expect(memoryUsedPercent('MemTotal: 1000 kB\nMemFree: 20 kB\nMemAvailable: 400 kB\nCached: 500 kB\n')).toBe(60)
  expect(memoryUsedPercent('MemTotal: 1000 kB\nMemAvailable: 0 kB\n')).toBe(100)
  for (const contents of ['', 'MemTotal: 1000 kB\nMemFree: 500 kB', 'MemTotal: 0 kB\nMemAvailable: 0 kB',
    'MemTotal: 100 kB\nMemAvailable: 101 kB', 'MemTotal: 100 kB\nMemAvailable: -1 kB',
    'MemTotal: 1 TB\nMemAvailable: 1 TB', 'MemTotal: 100 kB\nMemTotal: 100 kB\nMemAvailable: 50 kB',
    'MemTotal: 9007199254740993 kB\nMemAvailable: 50 kB']) expect(memoryUsedPercent(contents)).toBeUndefined()
})

it('migrates the two-slot schema atomically while preserving lease identities, wait order, and sequence high-water mark', () => {
  const db = new DatabaseSync(path)
  try {
    db.exec(`CREATE TABLE worker_slot (
      seq INTEGER PRIMARY KEY AUTOINCREMENT, project TEXT NOT NULL, ticket TEXT NOT NULL,
      owner TEXT NOT NULL, pid INTEGER NOT NULL, birth TEXT NOT NULL, boot TEXT NOT NULL,
      groupPath TEXT NOT NULL, groupInode TEXT NOT NULL, invocation TEXT NOT NULL,
      seen INTEGER NOT NULL, slot INTEGER UNIQUE CHECK(slot IN (1,2)),
      state TEXT GENERATED ALWAYS AS (CASE WHEN slot IS NULL THEN 'waiting' ELSE 'held' END) VIRTUAL,
      UNIQUE(project,ticket)
    )`)
    const insert = db.prepare(`INSERT INTO worker_slot(seq,project,ticket,owner,pid,birth,boot,groupPath,groupInode,invocation,seen,slot)
      VALUES (?,'legacy',?,'legacy-owner',1,'old-birth','old-boot','','','',?,?)`)
    insert.run(1, 'holder', Date.now(), 1)
    insert.run(4, 'waiting-first', Date.now(), null)
    insert.run(6, 'waiting-second', Date.now(), null)
    insert.run(50, 'deleted', Date.now(), null)
    db.exec('DELETE FROM worker_slot WHERE seq=50')
  } finally { db.close() }
  const before = rows('SELECT * FROM worker_slot ORDER BY seq')
  const p = instance('new', 2)
  expect(rows('SELECT * FROM worker_slot ORDER BY seq')).toEqual(before)
  expect(rows('SELECT limitValue,memoryLimitPercent FROM worker_capacity')).toEqual([{ limitValue: 2, memoryLimitPercent: null }])
  edit('UPDATE worker_capacity SET limitValue=4')
  expect(p.tryAcquire('new-first')).toBe(true)
  expect(p.tryAcquire('new-second')).toBe(true)
  expect(rows("SELECT slot FROM worker_slot WHERE project='new' ORDER BY seq")).toEqual([{ slot: 2 }, { slot: 3 }])
  expect(rows("SELECT min(seq) AS first FROM worker_slot WHERE project='new'")).toEqual([{ first: 51 }])
  instance('later-runtime', 3)
  expect(rows('SELECT limitValue FROM worker_capacity')).toEqual([{ limitValue: 4 }])
  expect(rows("SELECT * FROM worker_slot WHERE project='legacy' ORDER BY seq")).toEqual(before)
})

it('retains live owners indefinitely, fences duplicate owners and discards an abandoned waiter', () => {
  const p = instance('p', 1), q = instance('p', 2)
  expect(p.tryAcquire('same')).toBe(true)
  expect(q.tryAcquire('same')).toBe(false)
  q.release('same')
  expect(q.tryAcquire('other')).toBe(true)
  expect(p.tryAcquire('waiting')).toBe(false)
  edit('UPDATE worker_slot SET seen=0')
  expect(q.tryAcquire('later')).toBe(false)
  p.release('same')
  expect(q.tryAcquire('later')).toBe(true)
})

it('reclaims crashed owners while an old owner cannot release a replacement ticket', () => {
  const old = instance('p', 1)
  expect(old.tryAcquire('same')).toBe(true)
  expect(old.tryAcquire('stale')).toBe(true)
  const replacement = instance('p', 2, () => false)
  expect(replacement.tryAcquire('same')).toBe(true)
  old.release('same')
  const other = instance('q', 3)
  expect(other.tryAcquire('another')).toBe(true)
  expect(other.tryAcquire('third')).toBe(false)
})

it('keeps a crashed service seat while its cgroup still contains background tasks', () => {
  const owner = { pid: 2_100_000_000, birth: '1', boot: 'boot', groupPath: dir,
    groupInode: String(statSync(dir, { bigint: true }).ino), invocation: 'old-unit' }
  writeFileSync(join(dir, 'cgroup.events'), 'populated 1\n')
  const old = new GlobalWorkerPool(path, 'p', owner)
  pools.push(old)
  expect(old.tryAcquire('a')).toBe(true)
  expect(old.tryAcquire('b')).toBe(true)
  const neighbor = new GlobalWorkerPool(path, 'q', { ...owner, groupPath: '', invocation: 'other-unit' })
  pools.push(neighbor)
  expect(neighbor.tryAcquire('c')).toBe(false)
  writeFileSync(join(dir, 'cgroup.events'), 'populated 0\n')
  expect(neighbor.tryAcquire('c')).toBe(true)
})

it.each([2, 4])('arbitrates %i seats across real competing processes and recovers a killed holder', async capacity => {
  instance('bootstrap', 100)
  edit(`UPDATE worker_capacity SET limitValue=${capacity}`)
  const url = new URL('../src/executor/global-worker-pool.ts', import.meta.url).href
  const script = `import { GlobalWorkerPool } from ${JSON.stringify(url)};
    const pool = process.platform === 'linux' ? GlobalWorkerPool.open(process.argv[1])
      : new GlobalWorkerPool(process.env.DSH_SUPERAGENT_WORKER_POOL, process.argv[1],
        {pid: process.pid, birth:'test', boot:'test', invocation:'', groupPath:'', groupInode:''},
        ({pid}) => { try { process.kill(pid, 0); return true } catch (err) { return err.code !== 'ESRCH' } });
    console.log(pool.tryAcquire('t') ? 'held' : 'waiting');
    process.on('message', () => console.log(pool.tryAcquire('t') ? 'held' : 'waiting'));`
  const children: ChildProcess[] = []
  try {
    const attempts = Array.from({ length: capacity + 1 }, (_, i) => {
      const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, String(i)], {
        env: { ...process.env, DSH_SUPERAGENT_WORKER_POOL: path, INVOCATION_ID: '' }, stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      })
      children.push(child)
      const lines = createInterface({ input: child.stdout! })
      return { child, lines, result: once(lines, 'line') }
    })
    const first = (await Promise.all(attempts.map(a => a.result))).map(([line]) => line)
    expect(first.toSorted()).toEqual([...Array<string>(capacity).fill('held'), 'waiting'])
    // Check the persisted result independently of each contender's return value.
    const db = new DatabaseSync(path, { readOnly: true })
    const rows = db.prepare('SELECT pid,state FROM worker_slot ORDER BY seq').all()
    db.close()
    const holder = attempts.find(a => rows.some(r => r.pid === a.child.pid && r.state === 'held'))!
    const waiter = attempts.find(a => rows.some(r => r.pid === a.child.pid && r.state === 'waiting'))!
    const ended = once(holder.child, 'exit')
    holder.child.kill('SIGKILL')
    await ended
    const next = once(waiter.lines, 'line')
    waiter.child.send('retry')
    expect(await next).toEqual(['held'])
  } finally {
    await Promise.all(children.filter(c => c.exitCode === null && c.signalCode === null).map(async c => {
      const ended = once(c, 'exit'); c.kill('SIGKILL'); await ended
    }))
  }
}, 15_000)

it('applies the shared memory gate across competing processes and resumes the existing queue after pressure falls', async () => {
  instance('bootstrap', 100)
  edit('UPDATE worker_capacity SET limitValue=4,memoryLimitPercent=60')
  const meminfo = join(dir, 'meminfo')
  const available = (kilobytes: number) => writeFileSync(meminfo, `MemTotal: 10000 kB\nMemAvailable: ${kilobytes} kB\n`)
  available(4000) // Exactly 60% used: no contender may start.
  const url = new URL('../src/executor/global-worker-pool.ts', import.meta.url).href
  const script = `import { readFileSync } from 'node:fs';
    import { GlobalWorkerPool, memoryUsedPercent } from ${JSON.stringify(url)};
    const pool = new GlobalWorkerPool(process.env.DSH_SUPERAGENT_WORKER_POOL, process.argv[1],
      {pid:process.pid,birth:'test',boot:'test',invocation:'',groupPath:'',groupInode:''},
      ({pid}) => { try { process.kill(pid,0); return true } catch (err) { return err.code !== 'ESRCH' } },
      () => memoryUsedPercent(readFileSync(process.argv[2], 'utf8')));
    const attempt = () => console.log(pool.tryAcquire('task') ? 'held' : 'waiting');
    attempt();
    process.on('message', command => {
      if (command === 'release') { pool.release('task'); console.log('released') }
      else attempt();
    });`
  const children: ChildProcess[] = []
  try {
    const attempts = Array.from({ length: 5 }, (_, index) => {
      const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, String(index), meminfo], {
        env: { ...process.env, DSH_SUPERAGENT_WORKER_POOL: path }, stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      })
      children.push(child)
      const lines = createInterface({ input: child.stdout! })
      return { child, lines, first: once(lines, 'line'), command(value: string) {
        const reply = once(lines, 'line'); child.send(value); return reply.then(([line]) => line as string)
      } }
    })
    expect(await Promise.all(attempts.map(item => item.first))).toEqual(Array.from({ length: 5 }, () => ['waiting']))
    const queued = rows('SELECT seq,pid FROM worker_slot ORDER BY seq')
    expect(rows('SELECT count(slot) AS held FROM worker_slot')).toEqual([{ held: 0 }])

    // All runtimes retry independently against the same policy and memory sample.
    available(4001) // 59.99% used: the first four waiters may acquire, despite simultaneous retries.
    const resumed = await Promise.all(attempts.map(item => item.command('retry')))
    expect(resumed.toSorted()).toEqual(['held', 'held', 'held', 'held', 'waiting'])
    expect(rows("SELECT seq,pid FROM worker_slot WHERE state='held' ORDER BY seq")).toEqual(queued.slice(0, 4))
    const waiter = attempts[resumed.indexOf('waiting')]!
    const holder = attempts[resumed.indexOf('held')]!

    available(1000) // Pressure may rise after admission. Existing Workers must remain valid.
    expect(await Promise.all(attempts.map(item => item.command('retry')))).toEqual(resumed)
    expect(await holder.command('release')).toBe('released')
    expect(await waiter.command('retry')).toBe('waiting') // A free seat alone is insufficient.
    expect(rows('SELECT count(slot) AS held FROM worker_slot')).toEqual([{ held: 3 }])

    available(6000)
    expect(await waiter.command('retry')).toBe('held')
    expect(rows('SELECT count(slot) AS held FROM worker_slot')).toEqual([{ held: 4 }])
    expect(rows('SELECT seq,pid FROM worker_slot ORDER BY seq').filter(row => row.pid === waiter.child.pid))
      .toEqual(queued.filter(row => row.pid === waiter.child.pid))
  } finally {
    await Promise.all(children.filter(child => child.exitCode === null && child.signalCode === null).map(async child => {
      const ended = once(child, 'exit'); child.kill('SIGKILL'); await ended
    }))
  }
}, 15_000)
