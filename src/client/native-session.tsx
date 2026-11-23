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

/** Both native controllers hydrate independently after the page establishes its RPC connection. */
async function waitForCatalog(host: NativeHost, signal: AbortSignal) {
  const ready = () => host.sessions.list.getSnapshot().phase === 'ready' && host.workspaces.list.getSnapshot().phase !== 'pending'
  if (ready() || signal.aborted) return
  await new Promise<void>(resolve => {
    const changed = () => { if (ready() || signal.aborted) finish() }
    const offSessions = host.sessions.list.subscribe(changed)
    const offWorkspaces = host.workspaces.list.subscribe(changed)
    function finish() { offSessions(); offWorkspaces(); signal.removeEventListener('abort', finish); resolve() }
    signal.addEventListener('abort', finish, { once: true })
    changed()
  })
}

/** Resolve both the repository and the ticket against the registered host before selecting any Session. */
export async function openProjectConversation(host: NativeHost, call: Call, projectId: string, hash: string, t: T, signal: AbortSignal) {
  const params = new URLSearchParams(hash.slice(1))
  const ticketId = params.get('superagent-worker')
  const masterId = params.get('superagent-master')
  const id = (ticketId ? params.get('session') : masterId) as SessionId | null
  if (!id || (ticketId ? params.size !== 2 : params.size !== 1) || (ticketId && masterId)) throw new Error(t('nativeLinkInvalid'))
  const [projects, state] = await Promise.all([call('GET projects'), call('GET state')])
  const project = projects.projects.find(item => item.repositoryId === projectId)
  if (!project || project.runtime?.primary || state.setup.accounts?.repository.toLowerCase() !== project.repository.toLowerCase())
    throw new Error(t('nativeProjectMismatch'))
  if (ticketId) {
    const ticket = await call('GET tickets/:id', { id: ticketId })
    if (ticket.id !== ticketId || (ticket.sessionId !== id && !ticket.assignments.some(item => item.ref === id)))
      throw new Error(t('nativeSessionMismatch'))
  } else if (state.masterId !== id) throw new Error(t('nativeSessionMismatch'))
  await waitForCatalog(host, signal)
  if (signal.aborted) return
  try {
    await openKnownSession(host.sessions, id, target => {
      const registry = host.workspaces.list.getSnapshot()
      if (registry.state === 'error') throw new Error(t('sessionListNotReady'))
      if (registry.archivedSessionIds.includes(target)) throw new Error(t('nativeSessionArchived'))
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
  const [status, setStatus] = useState<{ opened?: true; error?: string }>({})
  useEffect(() => {
    const change = () => { setStatus({}); setHash(window.location.hash) }
    window.addEventListener('hashchange', change)
    return () => window.removeEventListener('hashchange', change)
  }, [])
  useEffect(() => {
    const controller = new AbortController()
    const timer = setTimeout(() => { controller.abort(); setStatus({ error: t('nativeOpenTimeout') }) }, 30_000)
    setStatus({})
    void openProjectConversation(host, caller(() => messages(t), projectId), projectId, hash, t, controller.signal)
      .then(() => { if (!controller.signal.aborted) setStatus({ opened: true }) })
      .catch(error => { if (!controller.signal.aborted) setStatus({ error: errorText(error) }) })
      .finally(() => clearTimeout(timer))
    return () => { controller.abort(); clearTimeout(timer) }
  }, [host, projectId, hash, attempt, t])
  return <><style>{STYLES}</style>{!status.opened && <Modal open title={t('nativeOpenTitle')}
    closeLabel={t('nativeReturn')} onClose={() => window.location.assign(panelHref(projectId))}
    footer={<><NativeReturn projectId={projectId} wide t={t} />
      {status.error && <Button variant="primary" onClick={() => retry(attempt + 1)}>{t('nativeRetry')}</Button>}</>}>
    <p role={status.error ? 'alert' : 'status'}>{status.error ?? t('nativeOpening')}</p>
  </Modal>}</>
}
