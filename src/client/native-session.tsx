/** Project-scoped deep links into a satellite's own DeepSeek Harness conversation. */
import { useEffect, useState } from 'react'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { openKnownSession, SessionNavigationError } from '../navigation.ts'
import { caller, type Call } from './api.ts'
import { Button, Icon, Modal } from './controls.tsx'
import { messages } from './provider.tsx'
import { errorText, type T } from './text.ts'
import STYLES from './client.css?raw'

export const nativeProjectId = (path: string) => /^\/orchestrator\/native\/(\d{1,20})\/$/.exec(path)?.[1]
export const panelHref = (projectId: string) => `/#superagent-project=${projectId}`
const browseWorkspaces = '#superagent-workspaces'
export function nativeSessionHref(projectId: string, sessionId: string, ticketId?: string) {
  const fragment = ticketId === undefined ? new URLSearchParams({ 'superagent-master': sessionId })
    : new URLSearchParams({ 'superagent-worker': ticketId, session: sessionId })
  return `/orchestrator/native/${projectId}/#${fragment}`
}
export type NativeHost = {
  sessions: Pick<ISessions, 'list' | 'refresh'>
  workspaces: { list: {
    getSnapshot: () => { phase: string; state: string; archivedSessionIds: readonly string[] }
    subscribe: (listener: () => void) => () => void
  } }
  uiWorkspace: { openSession: (id: SessionId) => void }
}

/** The original session exists but the native workspace requires a person to restore it before opening. */
class ArchivedSession extends Error {}

/** The workspace follow stream supplies its first baseline independently of the session catalog's list RPC. */
async function waitForCatalog(host: NativeHost, signal: AbortSignal) {
  const workspaceReady = () => host.workspaces.list.getSnapshot().phase === 'ready'
  if (signal.aborted || (workspaceReady() && host.sessions.list.getSnapshot().phase === 'ready')) return
  await new Promise<void>((resolve, reject) => {
    let requested = false
    const stop = () => { offSessions(); offWorkspaces(); signal.removeEventListener('abort', finish) }
    const finish = () => { stop(); resolve() }
    const changed = () => {
      if (signal.aborted) return finish()
      if (!workspaceReady()) return
      if (host.sessions.list.getSnapshot().phase === 'ready') return finish()
      // A failed initial pull can leave sessions pending even after RPC recovers. refresh() reuses any Host list request in flight.
      if (!requested) {
        requested = true
        void host.sessions.refresh().catch((error: unknown) => { stop(); reject(error) })
      }
    }
    const offSessions = host.sessions.list.subscribe(changed)
    const offWorkspaces = host.workspaces.list.subscribe(changed)
    signal.addEventListener('abort', finish, { once: true })
    changed()
  })
}

/** Resolve both the repository and the ticket against the registered host before selecting any Session. */
export async function openProjectConversation(host: NativeHost, call: Call, projectId: string, hash: string, t: T, signal: AbortSignal,
  options: { allowPrimary?: boolean } = {}) {
  const params = new URLSearchParams(hash.slice(1))
  const ticketId = params.get('superagent-worker')
  const masterId = params.get('superagent-master')
  const id = (ticketId ? params.get('session') : masterId) as SessionId | null
  if (!id || (ticketId ? params.size !== 2 : params.size !== 1) || (ticketId && masterId)) throw new Error(t('nativeLinkInvalid'))
  const [projects, state] = await Promise.all([call('GET projects'), call('GET state')])
  if (signal.aborted) return
  const project = projects.projects.find(item => item.repositoryId === projectId)
  if (!project || (!options.allowPrimary && project.runtime?.primary)
      || state.setup.accounts?.repository.toLowerCase() !== project.repository.toLowerCase())
    throw new Error(t('nativeProjectMismatch'))
  if (ticketId) {
    const ticket = await call('GET tickets/:id', { id: ticketId })
    if (ticket.id !== ticketId || (ticket.sessionId !== id && !ticket.assignments.some(item => item.ref === id)))
      throw new Error(t('nativeSessionMismatch'))
  } else if (state.masterId !== id) throw new Error(t('nativeSessionMismatch'))
  await waitForCatalog(host, signal)
  if (signal.aborted) return
  const checkWorkspace = () => {
    const registry = host.workspaces.list.getSnapshot()
    if (registry.state === 'error') throw new Error(t('sessionListNotReady'))
    if (registry.archivedSessionIds.includes(id)) throw new ArchivedSession(t('nativeSessionArchived'))
  }
  checkWorkspace()
  try {
    await openKnownSession(host.sessions, id, target => {
      checkWorkspace()
      host.uiWorkspace.openSession(target)
    }, signal)
  } catch (error) {
    if (error instanceof SessionNavigationError) throw new Error(t(error.code === 'not-ready' ? 'sessionListNotReady' : 'sessionNotListed'))
    throw error
  }
}

export function NativeReturn({ projectId, wide, t }: { projectId: string; wide: boolean; t: T }) {
  return <a href={panelHref(projectId)} className="dt-btn dt-btn-ghost dt-btn-sm" title={t('nativeReturn')} aria-label={t('nativeReturn')}>
    <Icon name="chevron-left" size={16} />{wide && t('nativeReturn')}</a>
}

/** Mounted by the shell, even when the SuperAgent panel is closed. A reload revalidates the original link. */
export function NativeSessionLaunch({ projectId, host, t }: { projectId: string; host: NativeHost; t: T }) {
  const [hash, setHash] = useState(() => window.location.hash)
  const [attempt, retry] = useState(0)
  const [status, setStatus] = useState<{ opened?: true; error?: string; archived?: boolean }>({})
  useEffect(() => {
    const change = () => { setStatus({}); setHash(window.location.hash) }
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [])
  useEffect(() => {
    if (hash === browseWorkspaces) return
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort(); setStatus({ error: t('nativeOpenTimeout') }) }, 30_000)
    setStatus({})
    void openProjectConversation(host, caller(() => messages(t), projectId), projectId, hash, t, controller.signal, { allowPrimary: true })
      .then(() => { if (!controller.signal.aborted) setStatus({ opened: true }) })
      .catch(error => { if (!controller.signal.aborted) setStatus({ error: errorText(error), archived: error instanceof ArchivedSession }) })
      .finally(() => clearTimeout(timer))
    return () => { controller.abort(); clearTimeout(timer) }
  }, [host, projectId, hash, attempt, t])
  return <><style>{STYLES}</style>{hash !== browseWorkspaces && !status.opened && <Modal open title={t('nativeOpenTitle')}
    closeLabel={t('nativeReturn')} onClose={() => window.location.assign(panelHref(projectId))}
    footer={<><NativeReturn projectId={projectId} wide t={t} />
      {status.archived && <a className="dt-btn dt-btn-outline dt-btn-sm"
        href={`/orchestrator/native/${projectId}/${browseWorkspaces}`}>{t('nativeBrowseWorkspaces')}</a>}
      {status.error && <Button variant="primary" onClick={() => retry(attempt + 1)}>{t('nativeRetry')}</Button>}</>}>
    <p role={status.error ? 'alert' : 'status'}>{status.error ?? t('nativeOpening')}</p>
  </Modal>}</>
}
