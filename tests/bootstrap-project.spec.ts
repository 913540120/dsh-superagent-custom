import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { spawnSync } from 'node:child_process'
import { afterEach, expect, it } from 'vitest'
import { Store } from '../src/app/store.ts'

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })
function temporary() {
  const directory = mkdtempSync(join(tmpdir(), 'bootstrap-default-store-'))
  directories.push(directory)
  return directory
}
function check(directory: string) {
  return spawnSync(process.platform === 'win32' ? 'python' : 'python3', ['-B', '-c',
    'import sys; from pathlib import Path; sys.path.insert(0,sys.argv[1]); from bootstrap_project import empty_initial_state; empty_initial_state(Path(sys.argv[2]))',
    resolve('deployment'), directory], { encoding: 'utf8' })
}

it('accepts the real untouched Store without any saved settings, and default CLI settings', () => {
  const directory = temporary()
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.close()
  expect(check(directory).status).toBe(0)
  const opened = new Store(join(directory, 'orchestrator.sqlite'))
  opened.saveSettings({ ...opened.settings(), sources: { github: { enabled: true, config: { repository: '', cli: 'gh' } } } })
  opened.close()
  const result = check(directory)
  expect(result.stderr).toBe('')
  expect(result.status).toBe(0)
})

it('refuses to abandon operator-saved settings even if account fields remain empty', () => {
  const directory = temporary()
  const store = new Store(join(directory, 'orchestrator.sqlite'))
  store.saveSettings(store.settings(), { source: 'panel', block: 'policy', policyVersion: '', policyChanged: false, notified: [] })
  store.close()
  const result = check(directory)
  expect(result.status).toBe(1)
  expect(result.stderr).toContain('saved operator settings')
})
