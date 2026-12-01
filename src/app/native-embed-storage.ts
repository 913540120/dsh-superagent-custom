/** Bootstrap before native modules: browser-only state belongs to a project as well as a Session. */
export function nativeStorageBootstrap(projectId: string): string {
  if (!/^[1-9][0-9]{0,18}$/.test(projectId)) throw new Error('Invalid native project')
  // This function is serialized, not executed on the server. Keep it dependency-free.
  return `(${installNativeStorage.toString()})(${JSON.stringify(projectId)});`
}

function installNativeStorage(projectId: string) {
  const globals = window as Window & {
    __dshSuperagentStorageProject?: string
    __superagentNativeDraftDirty?: () => boolean
  }
  if (globals.__dshSuperagentStorageProject) return
  const prefix = 'dsh.superagent.project.' + projectId + '.'
  const names = ['dsh.conversation', 'dsh.workspace.view.v5', 'dsh.sessions.current']
  const prototype = Storage.prototype
  const get = prototype.getItem, set = prototype.setItem, remove = prototype.removeItem, key = prototype.key
  const length = Object.getOwnPropertyDescriptor(prototype, 'length')!.get!
  const scoped = (name: string) => names.some(value => name === value || name.startsWith(value + '.'))
  const map = (name: string) => scoped(name) ? prefix + name : name
  const changed = (name: string) => {
    if (name === 'dsh.conversation' || name.startsWith('dsh.conversation.'))
      window.dispatchEvent(new CustomEvent('superagent-native-draft-change'))
  }
  const storage = [window.localStorage, window.sessionStorage]
  const keys = (store: Storage) => {
    const result: string[] = []
    for (let index = 0; index < length.call(store); ++index) {
      const name = key.call(store, index)
      if (name?.startsWith(prefix)) result.push(name)
    }
    return result
  }
  // Each iframe has a separate realm/prototype. Only the listed native UI keys are rewritten.
  prototype.getItem = function (name) { return get.call(this, map(String(name))) }
  prototype.setItem = function (name, value) {
    name = String(name)
    set.call(this, map(name), value)
    changed(name)
  }
  prototype.removeItem = function (name) {
    name = String(name)
    remove.call(this, map(name))
    changed(name)
  }
  // An embedded view may clear its own preferences; it must never erase another view or app's storage.
  prototype.clear = function () {
    for (const name of keys(this)) remove.call(this, name)
    changed('dsh.conversation')
  }
  globals.__superagentNativeDraftDirty = () => storage.some(store => keys(store).some(name => {
    if (!(name === prefix + 'dsh.conversation' || name.startsWith(prefix + 'dsh.conversation.'))) return false
    try {
      const draft = JSON.parse(get.call(store, name) ?? 'null')?.draft
      return typeof draft === 'string' ? !!draft.trim() : !!draft &&
        ((typeof draft.text === 'string' && !!draft.text.trim()) || (Array.isArray(draft.references) && draft.references.length > 0))
    } catch { return true /* An unreadable draft must not be silently discarded. */ }
  }))
  globals.__dshSuperagentStorageProject = projectId
}

/** Honor upstream CSP rather than adding unsafe-inline or changing its policy. */
export function nativeBootstrapAllowed(policy: string | string[] | undefined): boolean {
  if (policy === undefined) return true
  return (Array.isArray(policy) ? policy : [policy]).every(header => header.split(',').every(value => {
    const directives = new Map<string, string[]>()
    for (const part of value.split(';')) {
      const [name, ...tokens] = part.trim().split(/\s+/)
      if (name && !directives.has(name.toLowerCase())) directives.set(name.toLowerCase(), tokens)
    }
    const script = directives.get('script-src-elem') ?? directives.get('script-src') ?? directives.get('default-src')
    return script === undefined || (!script.includes("'strict-dynamic'") && !script.includes("'none'") && script.includes("'self'"))
  }))
}

export function embeddedNativeHtml(html: string): string {
  // A CSP meta tag may forbid the early script even when the HTTP policy permits it.
  // Refuse that uncommon layout rather than booting an unisolated native application.
  if (/<meta\b[^>]*http-equiv\s*=\s*["']?content-security-policy\b/i.test(html)) throw new Error('Meta CSP is not supported for embedding')
  if (!/<head(?:\s[^>]*)?>/i.test(html)) throw new Error('Native index has no head')
  return html.replace(/<head(?:\s[^>]*)?>/i, open => open + '<script src="./assets/superagent-embed.js"></script>')
}
