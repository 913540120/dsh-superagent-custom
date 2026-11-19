import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, expect, it } from 'vitest'
import { GlobalWorkerPool } from '../src/executor/global-worker-pool.ts'

let dir: string, path: string
const pools: GlobalWorkerPool[] = []
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'worker-pool-')); path = join(dir, 'pool.sqlite') })
afterEach(() => {
  for (const pool of pools.splice(0)) pool.close()
  rmSync(dir, { recursive: true, force: true })
})
function instance(project: string, pid: number, live = () => true) {
  const pool = new GlobalWorkerPool(path, project, { pid, birth: '123', boot: 'boot', invocation: '', groupPath: '', groupInode: '' }, live)
  pools.push(pool)
  return pool
}
function edit(query: string) {
  const db = new DatabaseSync(path)
  try { db.exec(query) } finally { db.close() }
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

it('arbitrates real competing processes and recovers a killed holder', async () => {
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
    const attempts = Array.from({ length: 3 }, (_, i) => {
      const child = spawn(process.execPath, ['--experimental-transform-types', '--input-type=module', '-e', script, String(i)], {
        env: { ...process.env, DSH_SUPERAGENT_WORKER_POOL: path, INVOCATION_ID: '' }, stdio: ['ignore', 'pipe', 'inherit', 'ipc'],
      })
      children.push(child)
      const lines = createInterface({ input: child.stdout! })
      return { child, lines, result: once(lines, 'line') }
    })
    const first = (await Promise.all(attempts.map(a => a.result))).map(([line]) => line)
    expect(first.toSorted()).toEqual(['held', 'held', 'waiting'])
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
