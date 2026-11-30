/** Keep a bounded set of real native clients alive while the operator browses projects. */
import { useEffect, useRef, useState } from 'react'
import type { Project, ProjectList } from '../app/api.ts'
import { Button } from './controls.tsx'
import { ApiError, caller, usePoll, type Call, type TicketRow } from './api.ts'
import { messages, usePanel, usePanelData } from './provider.tsx'
import { nativeSessionHref } from './native-session.tsx'
import { NATIVE_EMBED_CHANNEL, nativeEmbedHref } from './native-embed.tsx'
import { errorText, type T } from './text.ts'

const CHANNEL = NATIVE_EMBED_CHANNEL
const MAX_CLIENTS = 2
type Target = { sessionId: string; ticketId?: string }
const selectionKey = (id: string) => `dsh-superagent/last-conversation/${id}`
const VIEW_KEY = 'dsh-superagent/conversation-project'
function rememberedView() {
  try { const value = sessionStorage.getItem(VIEW_KEY); return value && /^[1-9][0-9]{0,18}$/.test(value) ? value : undefined } catch { return }
}
function savedTarget(id: string): Target | undefined {
  try {
    const value = JSON.parse(sessionStorage.getItem(selectionKey(id)) ?? 'null') as Partial<Target> | null
    if (typeof value?.sessionId === 'string' && value.sessionId.length > 0 && value.sessionId.length <= 512 &&
        (value.ticketId === undefined || (typeof value.ticketId === 'string' && value.ticketId.length > 0 && value.ticketId.length <= 512)))
      return value as Target
  } catch { /* Browser memory is optional. */ }
}
function rememberTarget(id: string, hash: string) {
  const parts = new URLSearchParams(hash.slice(1))
  const ticketId = parts.get('superagent-worker'), sessionId = parts.get('session') ?? parts.get('superagent-master')
  if (sessionId) try { sessionStorage.setItem(selectionKey(id), JSON.stringify({ sessionId, ...ticketId ? { ticketId } : {} })) } catch { /* Optional. */ }
}

/** Read-only selection. The child validates ownership again against its own native Session catalog. */
async function defaultTarget(id: string, call: Call, signal: AbortSignal): Promise<Target> {
  const saved = savedTarget(id)
  if (saved) {
    try {
      if (saved.ticketId) {
        const ticket = await call('GET tickets/:id', { id: saved.ticketId })
        signal.throwIfAborted()
        if (ticket.sessionId === saved.sessionId || ticket.assignments.some(item => item.ref === saved.sessionId)) return saved
      } else {
        const state = await call('GET state'); signal.throwIfAborted()
        if (state.masterId === saved.sessionId) return saved
      }
    } catch (error) { if (!(error instanceof ApiError && error.missing)) throw error }
    signal.throwIfAborted()
    try { sessionStorage.removeItem(selectionKey(id)) } catch { /* Optional. */ }
  }
  const newestWorker = async (state: 'working' | 'open' | 'ended'): Promise<TicketRow | undefined> => {
    let offset = 0
    while (true) {
      signal.throwIfAborted()
      const page = await call('GET tickets', { query: { state, offset, limit: 20 } })
      signal.throwIfAborted()
      const worker = page.items.find(item => item.sessionId)
      if (worker || page.next_offset == null) return worker
      offset = page.next_offset
    }
  }
  let worker = await newestWorker('working')
  if (!worker) {
    const candidates = (await Promise.all([newestWorker('open'), newestWorker('ended')])).filter((item): item is TicketRow => !!item)
    worker = candidates.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))[0]
  }
  signal.throwIfAborted()
  if (worker?.sessionId) return { sessionId: worker.sessionId, ticketId: worker.id }
  return { sessionId: (await call('GET state')).masterId }
}
type Frame = { project: Project; hash: string; requestId: string; ready: boolean; generation: number; lastUsed: number; dirty?: boolean;
  phase: 'loading' | 'opened' | 'error'; error?: string; title: string }

export function useProjectConversations(t: T) {
  const [frames, setFrames] = useState<Frame[]>([])
  const [active, setActive] = useState<string>()
  const [selection, setSelection] = useState<{ project: Project; error?: string }>()
  const initialProject = useRef(rememberedView())
  const pending = useRef<AbortController>()
  const current = useRef(frames); current.current = frames
  const windows = useRef(new Map<string, HTMLIFrameElement>())
  const sequence = useRef(0)
  const nextRequest = () => String(++sequence.current)
  const cancelSelection = () => { pending.current?.abort(); pending.current = undefined; setSelection(undefined) }
  const update = (projectId: string, change: (frame: Frame) => Frame) =>
    setFrames(all => all.map(frame => frame.project.repositoryId === projectId ? change(frame) : frame))
  useEffect(() => {
    try { if (active) sessionStorage.setItem(VIEW_KEY, active); else sessionStorage.removeItem(VIEW_KEY) } catch { /* Optional. */ }
  }, [active])

  useEffect(() => {
    const receive = (event: MessageEvent) => {
      const data = event.data as Record<string, unknown> | null
      if (event.origin !== window.location.origin || !data || data.channel !== CHANNEL || typeof data.projectId !== 'string') return
      const frame = current.current.find(item => item.project.repositoryId === data.projectId)
      if (!frame || event.source !== windows.current.get(data.projectId)?.contentWindow) return
      if (data.type === 'ready') update(data.projectId, item => ({ ...item, ready: true, generation: item.generation + 1,
        phase: 'loading', dirty: undefined, error: undefined, requestId: nextRequest() }))
      else if (data.type === 'draft' && typeof data.dirty === 'boolean')
        update(data.projectId, item => ({ ...item, dirty: data.dirty as boolean }))
      else if (data.requestId === frame.requestId && (data.type === 'opened' || data.type === 'error')) {
        if (data.type === 'opened') rememberTarget(data.projectId, frame.hash)
        update(data.projectId, item => item.requestId !== data.requestId ? item : ({ ...item,
          phase: data.type === 'opened' ? 'opened' : 'error',
          error: typeof data.error === 'string' ? data.error.slice(0, 2000) : undefined }))
      }
    }
    window.addEventListener('message', receive)
    return () => { pending.current?.abort(); window.removeEventListener('message', receive) }
  }, [])

  const openFrame = (project: Project, sessionId: string, ticketId?: string) => {
    if (project.runtime?.status !== 'online') throw new Error(t('projectConversationOffline'))
    const hash = new URL(nativeSessionHref(project.repositoryId, sessionId, ticketId), window.location.origin).hash
    const previous = current.current.find(frame => frame.project.repositoryId === project.repositoryId)
    let retained = current.current
    if (!previous && retained.length >= MAX_CLIENTS) {
      const disposable = retained.filter(frame => frame.dirty === false).sort((a, b) => a.lastUsed - b.lastUsed)[0]
      if (!disposable) throw new Error(t('projectConversationDrafts'))
      retained = retained.filter(frame => frame !== disposable)
    }
    const frame: Frame = { ...previous, project, hash, requestId: nextRequest(), ready: previous?.ready ?? false, generation: previous?.generation ?? 0,
      phase: 'loading', title: sessionId, lastUsed: sequence.current }
    // Never reorder existing iframe ancestors: moving their DOM nodes can reload their documents.
    const next = previous ? retained.map(item => item === previous ? frame : item) : [...retained, frame]
    current.current = next; setFrames(next); setActive(project.repositoryId)
  }
  const open = async (project: Project, sessionId: string, ticketId?: string) => {
    cancelSelection()
    try { openFrame(project, sessionId, ticketId) }
    catch (error) {
      if (!current.current.some(frame => frame.project.repositoryId === active)) {
        setActive(project.repositoryId); setSelection({ project, error: errorText(error) })
      }
      throw error
    }
  }
  const select = (projectId: string) => {
    cancelSelection()
    const found = current.current.find(frame => frame.project.repositoryId === projectId)
    setActive(found ? projectId : undefined)
    if (found) update(projectId, frame => ({ ...frame, lastUsed: ++sequence.current }))
  }
  const selectProject = async (project: Project) => {
    cancelSelection()
    if (project.runtime?.status === 'online' && current.current.some(frame => frame.project.repositoryId === project.repositoryId)) {
      select(project.repositoryId); return
    }
    setActive(project.repositoryId)
    setSelection({ project })
    const controller = new AbortController(); pending.current = controller
    const timer = setTimeout(() => {
      controller.abort()
      if (pending.current === controller) setSelection({ project, error: t('nativeOpenTimeout') })
    }, 30_000)
    try {
      if (project.runtime?.status !== 'online') throw new Error(t('projectConversationOffline'))
      const target = await defaultTarget(project.repositoryId, caller(() => messages(t), project.repositoryId), controller.signal)
      if (controller.signal.aborted) return
      openFrame(project, target.sessionId, target.ticketId)
      setSelection(undefined)
    } catch (error) {
      if (!controller.signal.aborted) setSelection({ project, error: errorText(error) })
    } finally { clearTimeout(timer) }
  }
  const retry = (projectId: string) => update(projectId, frame => ({ ...frame, phase: 'loading', error: undefined, requestId: nextRequest() }))
  return { frames, active, selection, initialProject, windows, open, select, selectProject,
    hide: () => { cancelSelection(); setActive(undefined) }, retry }
}
export type ProjectConversations = ReturnType<typeof useProjectConversations>

function NativeFrame({ frame, visible, clients, t }: { frame: Frame; visible: boolean; clients: ProjectConversations; t: T }) {
  const iframe = useRef<HTMLIFrameElement | null>(null)
  const id = frame.project.repositoryId
  // src stays constant: all subsequent selections use the validated child bridge, never document navigation.
  const src = nativeEmbedHref(id)
  useEffect(() => {
    if (!frame.ready) return
    iframe.current?.contentWindow?.postMessage({ channel: CHANNEL, type: 'open', projectId: id,
      requestId: frame.requestId, hash: frame.hash }, window.location.origin)
  }, [frame.ready, frame.generation, frame.requestId, frame.hash, id])
  const [timedOut, setTimedOut] = useState(false)
  useEffect(() => {
    setTimedOut(false)
    if (frame.phase !== 'loading') return
    const timer = setTimeout(() => setTimedOut(true), 40_000)
    return () => clearTimeout(timer)
  }, [frame.phase, frame.requestId])
  return <section hidden={!visible} className="dt-native-frame" aria-label={frame.project.repository}>
    <iframe ref={element => {
      iframe.current = element
      if (element) clients.windows.current.set(id, element)
      else clients.windows.current.delete(id)
    }} src={src} data-project-id={id} title={t('projectNativeTitle', { repository: frame.project.repository })}
      allow="clipboard-read; clipboard-write" />
    {(frame.phase !== 'opened' || timedOut) && <div className="dt-native-loading" role={frame.phase === 'error' || timedOut ? 'alert' : 'status'}>
      <p>{timedOut ? t('nativeOpenTimeout') : frame.error || t('nativeOpening')}</p>
      {(timedOut || frame.phase === 'error') && <Button onClick={() => {
        // A missing handshake requires a new document; an established client only repeats the validated selection.
        if (!frame.ready && iframe.current) iframe.current.src = src
        clients.retry(id)
      }}>{t('nativeRetry')}</Button>}
    </div>}
  </section>
}

export function ProjectConversationFrames({ clients, t }: { clients: ProjectConversations; t: T }) {
  return <div className="dt-native-frames" hidden={!clients.active}>
    {clients.frames.map(frame => <NativeFrame key={frame.project.repositoryId} frame={frame} t={t} clients={clients}
      visible={clients.active === frame.project.repositoryId} />)}
    {clients.selection && <div className="dt-native-loading" role={clients.selection.error ? 'alert' : 'status'}>
      <p>{clients.selection.error ?? t('projectSelectingWorkspace')}</p>
      {clients.selection.error && <Button onClick={() => { void clients.selectProject(clients.selection!.project) }}>{t('nativeRetry')}</Button>}
    </div>}
  </div>
}

/** One selector stays visible both in the management panel and in native conversations. */
export function ProjectNavigation({ catalog, onCatalog, onSelect, clients }: {
  catalog: ProjectList | undefined; onCatalog: (value: ProjectList) => void;
  onSelect: (project: Project) => void; clients: ProjectConversations
}) {
  const { t, call, projectId, navigate } = usePanel()
  const { state } = usePanelData()
  const enabled = !!state?.projectManagement
  const { data } = usePoll(() => enabled ? call('GET projects') : Promise.resolve(undefined), [call, enabled], 15_000)
  useEffect(() => { if (data) onCatalog(data) }, [data, onCatalog])
  if (catalog?.mode !== 'parallel') return null
  const selected = projectId ?? catalog.projects.find(project => project.runtime?.primary)?.repositoryId ?? ''
  const activeFrame = clients.frames.find(frame => frame.project.repositoryId === clients.active)
  return <div className="dt-project-navigation">
    <label><span>{t('projectPicker')}</span><select className="dt-project-picker" aria-label={t('projectPicker')} value={selected}
      onChange={event => {
        const project = catalog.projects.find(item => item.repositoryId === event.target.value)
        if (project) onSelect(project)
      }}>
      {catalog.projects.map(project => <option key={project.repositoryId} value={project.repositoryId}>
        {project.repository}{project.runtime?.status !== 'online' ? ` · ${t('projectNotOnline')}` : ''}
      </option>)}
    </select></label>
    {clients.active && <Button className="dt-conversation-back" onClick={clients.hide}>{t('nativeReturn')}</Button>}
    {activeFrame && <a className="dt-btn dt-btn-ghost dt-btn-sm" target="_blank" rel="noopener noreferrer"
      href={`/orchestrator/native/${activeFrame.project.repositoryId}/${activeFrame.hash}`}>{t('projectStandaloneSession')}</a>}
    {!clients.active && clients.frames.some(frame => frame.project.repositoryId === selected) &&
      <Button onClick={() => clients.select(selected)}>{t('projectResumeConversation')}</Button>}
    <Button variant="ghost" onClick={() => { clients.hide(); navigate({ page: 'projects' }) }}>{t('projectManage')}</Button>
  </div>
}
