import { JSDOM } from 'jsdom'
import { expect, it } from 'vitest'
import { embeddedNativeHtml, nativeBootstrapAllowed, nativeStorageBootstrap } from '../src/app/native-embed-storage.ts'

it('isolates duplicate Session ids and selection keys before native code reads drafts, without importing legacy state', () => {
  const page = new JSDOM('<!doctype html>', { url: 'http://127.0.0.1:3082/orchestrator/native/42/', runScripts: 'outside-only' })
  try {
    const { localStorage: store, sessionStorage } = page.window
    store.setItem('dsh.conversation.worker-same', JSON.stringify({ draft: 'legacy SDK draft' }))
    store.setItem('dsh.superagent.project.77.dsh.conversation.worker-same', JSON.stringify({ draft: 'other project draft' }))
    store.setItem('dsh.sessions.current', '{"sessionId":"other-project-session"}')
    store.setItem('theme', 'dark')
    page.window.eval(nativeStorageBootstrap('42'))
    const globals = page.window as typeof page.window & {
      __dshSuperagentStorageProject: string; __superagentNativeDraftDirty: () => boolean
    }
    expect(globals.__dshSuperagentStorageProject).toBe('42')
    expect(store.getItem('dsh.conversation.worker-same')).toBeNull()
    expect(store.getItem('dsh.sessions.current')).toBeNull()
    expect(store.getItem('theme')).toBe('dark')
    expect(globals.__superagentNativeDraftDirty()).toBe(false)
    let changes = 0
    page.window.addEventListener('superagent-native-draft-change', () => { ++changes })
    store.setItem('dsh.conversation.worker-same', JSON.stringify({ draft: { text: 'TFT draft', references: [] } }))
    store.setItem('dsh.workspace.view.v5', '{"groupBy":"workspace"}')
    store.setItem('dsh.sessions.current', '{"sessionId":"TFT"}')
    expect(store.getItem('dsh.conversation.worker-same')).toContain('TFT draft')
    expect(store['dsh.conversation.worker-same']).toContain('legacy SDK draft')
    expect(store['dsh.superagent.project.77.dsh.conversation.worker-same']).toContain('other project draft')
    expect(store['dsh.superagent.project.42.dsh.sessions.current']).toContain('TFT')
    expect(globals.__superagentNativeDraftDirty()).toBe(true)
    expect(changes).toBe(1)
    page.window.eval(nativeStorageBootstrap('42')) // Idempotent within the same frame.
    store.removeItem('dsh.conversation.worker-same')
    expect(store.getItem('dsh.conversation.worker-same')).toBeNull()
    expect(globals.__superagentNativeDraftDirty()).toBe(false)
    sessionStorage.setItem('dsh.conversation.worker-same', '{"draft":"session draft"}')
    expect(globals.__superagentNativeDraftDirty()).toBe(true)
    store.clear()
    sessionStorage.clear()
    expect(globals.__superagentNativeDraftDirty()).toBe(false)
    expect(store['dsh.conversation.worker-same']).toContain('legacy SDK draft')
    expect(store['dsh.superagent.project.77.dsh.conversation.worker-same']).toContain('other project draft')
    expect(store.getItem('theme')).toBe('dark')
  } finally { page.window.close() }
})

it('keeps unreadable or reference-bearing drafts dirty and does not accept an injectable project identifier', () => {
  const page = new JSDOM('<!doctype html>', { url: 'http://127.0.0.1:3082', runScripts: 'outside-only' })
  try {
    page.window.eval(nativeStorageBootstrap('42'))
    const globals = page.window as typeof page.window & { __superagentNativeDraftDirty: () => boolean }
    page.window.localStorage.setItem('dsh.conversation.one', 'broken json')
    expect(globals.__superagentNativeDraftDirty()).toBe(true)
    page.window.localStorage.setItem('dsh.conversation.one', '{"draft":{"text":"","references":[{}]}}')
    expect(globals.__superagentNativeDraftDirty()).toBe(true)
    expect(() => nativeStorageBootstrap('42</script>')).toThrow()
  } finally { page.window.close() }
})

it('never relaxes CSP to insert the synchronous bootstrap before native scripts', () => {
  expect(nativeBootstrapAllowed(undefined)).toBe(true)
  expect(nativeBootstrapAllowed("default-src 'self'; script-src 'self'")).toBe(true)
  expect(nativeBootstrapAllowed("default-src 'self'; script-src 'none'")).toBe(false)
  expect(nativeBootstrapAllowed("script-src 'self' 'nonce-example' 'strict-dynamic'")).toBe(false)
  expect(nativeBootstrapAllowed(["script-src 'self'", "script-src 'nonce-other'"])).toBe(false)
  expect(nativeBootstrapAllowed("script-src 'self'; script-src-elem 'none'")).toBe(false)
  expect(embeddedNativeHtml('<html><head></head><body></body></html>')).toContain('<head><script src="./assets/superagent-embed.js"></script>')
  expect(() => embeddedNativeHtml('<html><head><meta http-equiv="Content-Security-Policy" content="script-src none"></head></html>')).toThrow()
  expect(() => embeddedNativeHtml('not an index')).toThrow()
})
