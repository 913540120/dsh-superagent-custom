/** Keep a bounded set of real native clients alive while the operator browses projects. */
import { useEffect, useRef, useState } from 'react'
import type { Project, ProjectList } from '../app/api.ts'
import { Button } from './controls.tsx'
import { usePoll } from './api.ts'
import { usePanel, usePanelData } from './provider.tsx'
import { nativeSessionHref } from './native-session.tsx'
import { NATIVE_EMBED_CHANNEL, nativeEmbedHref } from './native-embed.tsx'
import type { T } from './text.ts'

const CHANNEL = NATIVE_EMBED_CHANNEL
const MAX_CLIENTS = 2
type Frame = { project: Project; hash: string; requestId: string; ready: boolean; generation: number; lastUsed: number; dirty?: boolean;
  phase: 'loading' | 'opened' | 'error'; error?: string; title: string }

export function useProjectConversations(t: T) {
  const [frames, setFrames] = useState<Frame[]>([])
  const [active, setActive] = useState<string>()
  const current = useRef(frames); current.current = frames
  const windows = useRef(new Map<string, HTMLIFrameElement>())
  const sequence = useRef(0)
  const nextRequest = () => String(++sequence.current)
  const update = (projectId: string, change: (frame: Frame) => Frame) =>
    setFrames(all => all.map(frame => frame.project.repositoryId === projectId ? change(frame) : frame))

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
      else if (data.requestId === frame.requestId && (data.type === 'opened' || data.type === 'error'))
        update(data.projectId, item => item.requestId !== data.requestId ? item : ({ ...item,
          phase: data.type === 'opened' ? 'opened' : 'error',
          error: typeof data.error === 'string' ? data.error.slice(0, 2000) : undefined }))
    }
    window.addEventListener('message', receive)
    return () => window.removeEventListener('message', receive)
  }, [])

  const open = async (project: Project, sessionId: string, ticketId?: string) => {
    if (project.runtime?.status !== 'online') throw new Error(t('projectConversationOffline'))
    const hash = new URL(nativeSessionHref(project.repositoryId, sessionId, ticketId), window.location.origin).hash
    const previous = current.current.find(frame => frame.project.repositoryId === project.repositoryId)
    if (previous?.hash === hash) {
      update(project.repositoryId, frame => ({ ...frame, lastUsed: ++sequence.current }))
      setActive(project.repositoryId); return
    }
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
  const select = (projectId: string) => {
    const found = current.current.find(frame => frame.project.repositoryId === projectId)
    setActive(found ? projectId : undefined)
    if (found) update(projectId, frame => ({ ...frame, lastUsed: ++sequence.current }))
  }
  const retry = (projectId: string) => update(projectId, frame => ({ ...frame, phase: 'loading', error: undefined, requestId: nextRequest() }))
  return { frames, active, windows, open, select, hide: () => setActive(undefined), retry }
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
