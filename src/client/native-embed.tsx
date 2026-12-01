/** Narrow bridge between the persistent project shell and an unchanged native conversation document. */
import { useLayoutEffect } from 'react'
import { caller, type Call } from './api.ts'
import { nativeProjectId, openProjectConversation, type NativeHost } from './native-session.tsx'
import { messages } from './provider.tsx'
import { errorText, type T } from './text.ts'

export const NATIVE_EMBED_CHANNEL = 'dsh-superagent-native/v1'
export type NativeEmbedOpen = { channel: typeof NATIVE_EMBED_CHANNEL; type: 'open'; projectId: string; requestId: string; hash: string }
export type NativeEmbedEvent = { channel: typeof NATIVE_EMBED_CHANNEL; projectId: string } & (
  | { type: 'ready' }
  | { type: 'opened'; requestId: string }
  | { type: 'error'; requestId: string; error: string }
  | { type: 'draft'; dirty: boolean }
)

/** Every project, including the primary Host, uses the authenticated project mount. */
export function nativeEmbedHref(projectId: string) {
  if (!/^[1-9][0-9]{0,18}$/.test(projectId)) throw new Error('Invalid project identity')
  return `/orchestrator/native/${projectId}/?superagent-embed=${projectId}`
}

/** An ordinary deep link never silently becomes a frame bridge. */
export function nativeEmbedProject(location: Pick<Location, 'pathname' | 'search'> = window.location,
  embedded = window.parent !== window): string | undefined {
  if (!embedded) return
  const id = nativeProjectId(location.pathname)
  const values = new URLSearchParams(location.search).getAll('superagent-embed')
  return id && values.length === 1 && values[0] === id ? id : undefined
}

const validRequest = (value: unknown, projectId: string): value is NativeEmbedOpen => {
  if (!value || typeof value !== 'object') return false
  const item = value as Partial<NativeEmbedOpen>
  return item.channel === NATIVE_EMBED_CHANNEL && item.type === 'open' && item.projectId === projectId
    && typeof item.requestId === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(item.requestId)
    && typeof item.hash === 'string' && item.hash.startsWith('#') && item.hash.length <= 4096
}

export interface NativeEmbedWindow extends Pick<Window, 'addEventListener' | 'removeEventListener' | 'location' | 'history'> {
  parent: Pick<Window, 'postMessage'>
  __dshSuperagentStorageProject?: string
}

/** No task mutation: this bridge only validates ownership and selects an existing native Session. */
export function installNativeEmbedBridge(host: NativeHost, call: Call, projectId: string, t: T,
  frame: NativeEmbedWindow = window) {
  if (frame.__dshSuperagentStorageProject !== projectId) throw new Error(t('nativeEmbedIsolationUnavailable'))
  let active: { requestId: string; controller: AbortController; timer: ReturnType<typeof setTimeout> } | undefined
  let disposed = false
  const send = (event: NativeEmbedEvent) => {
    if (!disposed) frame.parent.postMessage(event, frame.location.origin)
  }
  const cancel = () => {
    if (!active) return
    active.controller.abort(); clearTimeout(active.timer); active = undefined
  }
  const receive = (event: MessageEvent) => {
    if (event.origin !== frame.location.origin || event.source !== frame.parent || !validRequest(event.data, projectId)) return
    const { hash, requestId } = event.data
    // Retransmitted commands for an in-flight request must not restart its timeout or directory lookup.
    if (active?.requestId === requestId) return
    cancel()
    const controller = new AbortController()
    const timer = setTimeout(() => {
      controller.abort()
      send({ channel: NATIVE_EMBED_CHANNEL, type: 'error', projectId, requestId, error: t('nativeOpenTimeout') })
    }, 30_000)
    active = { requestId, controller, timer }
    void openProjectConversation(host, call, projectId, hash, t, controller.signal, { allowPrimary: true }).then(() => {
      if (disposed || controller.signal.aborted) return
      // Refresh opens this same verified Session; replaceState never reloads the document or adds browser history.
      frame.history.replaceState(frame.history.state, '', frame.location.pathname + frame.location.search + hash)
      send({ channel: NATIVE_EMBED_CHANNEL, type: 'opened', projectId, requestId })
    }).catch(error => {
      if (!disposed && !controller.signal.aborted)
        send({ channel: NATIVE_EMBED_CHANNEL, type: 'error', projectId, requestId, error: errorText(error) })
    }).finally(() => { clearTimeout(timer) })
  }
  frame.addEventListener('message', receive as EventListener)
  send({ channel: NATIVE_EMBED_CHANNEL, type: 'ready', projectId })
  return { send, dispose() { disposed = true; cancel(); frame.removeEventListener('message', receive as EventListener) } }
}

/** Small, embed-only adapter to the inspected native layout; leaves Conversation, dialogs and right panel untouched. */
export function compactNativeFrame(document: Document) {
  const frame = document.querySelector<HTMLElement>('[data-shell-overlay]')?.parentElement
  const sidebar = frame?.firstElementChild
  if (!frame || !(sidebar instanceof HTMLElement)) return () => {}
  let previousColumns = frame.style.gridTemplateColumns
  const compact = () => {
    const columns = frame.style.gridTemplateColumns
    if (!columns.startsWith('0px ') && /^\d+(?:\.\d+)?px\s/.test(columns)) {
      previousColumns = columns
      frame.style.gridTemplateColumns = columns.replace(/^\d+(?:\.\d+)?px\s/, '0px ')
    }
  }
  frame.dataset.superagentNativeFrame = ''; sidebar.dataset.superagentNativeSidebar = ''
  compact()
  const observer = new MutationObserver(compact)
  observer.observe(frame, { attributes: true, attributeFilter: ['style'] })
  return () => {
    observer.disconnect(); delete frame.dataset.superagentNativeFrame; delete sidebar.dataset.superagentNativeSidebar
    frame.style.gridTemplateColumns = previousColumns
  }
}

const EMBED_STYLE = `[data-superagent-native-sidebar]{visibility:hidden;pointer-events:none;overflow:hidden!important}
[data-superagent-native-frame]>[data-side="sidebar"],[data-superagent-native-frame]>[data-shell-leading]{display:none!important}
[data-superagent-native-frame]{--dsh-frame-leading-clearance:0px!important}`

/** Mounted only in a verified embedded project URL, in place of the standalone deep-link modal. */
export function NativeEmbeddedSession({ projectId, host, t }: { projectId: string; host: NativeHost; t: T }) {
  const isolated = (window as NativeEmbedWindow).__dshSuperagentStorageProject === projectId
  useLayoutEffect(() => {
    if (!isolated) return
    const bridge = installNativeEmbedBridge(host, caller(() => messages(t), projectId), projectId, t)
    const restoreFrame = compactNativeFrame(document)
    const reportDraft = () => {
      // Native draft persistence is scoped by the pre-bootstrap project mount. Inspect emptiness, never transfer its contents.
      const reader = (window as Window & { __superagentNativeDraftDirty?: () => boolean }).__superagentNativeDraftDirty
      const editors = document.querySelectorAll<HTMLTextAreaElement | HTMLElement>('textarea,[contenteditable="true"]')
      let storedDirty = true
      try { storedDirty = reader?.() !== false } catch { /* An unreadable draft is never safe to evict. */ }
      const dirty = storedDirty || [...editors].some(editor => (editor instanceof HTMLTextAreaElement ? editor.value : editor.textContent)?.length)
      bridge.send({ channel: NATIVE_EMBED_CHANNEL, type: 'draft', projectId, dirty })
    }
    document.addEventListener('input', reportDraft, true)
    document.addEventListener('change', reportDraft, true)
    window.addEventListener('superagent-native-draft-change', reportDraft)
    reportDraft()
    return () => {
      bridge.dispose(); restoreFrame()
      document.removeEventListener('input', reportDraft, true)
      document.removeEventListener('change', reportDraft, true)
      window.removeEventListener('superagent-native-draft-change', reportDraft)
    }
  }, [host, projectId, t, isolated])
  return <><style>{EMBED_STYLE}</style>{!isolated && <p role="alert">{t('nativeEmbedIsolationUnavailable')}</p>}</>
}
