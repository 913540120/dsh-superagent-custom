/** Project-scoped view of the workspace region in the DSH sidebar. */
import { useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { SidebarSectionOwnerProps } from '@deepseek-ai/dsh-client-ui-sidebar/client'
import { usePoll } from './api.ts'
import { Button, Icon } from './controls.tsx'
import { usePanel, usePanelData } from './provider.tsx'
import { errorText, type T } from './text.ts'
import { nativeSessionHref } from './native-session.tsx'

type AttachSidebar = (target: HTMLDivElement | null) => void
export type RegisterWorkspaceSidebar = (attach: AttachSidebar) => () => void

/** The shell owns width and fold state. The panel supplies the contents of the expanded slot. */
export function ProjectWorkspaceSlot({ wide, expandSidebar, attach, t }: SidebarSectionOwnerProps & { attach: AttachSidebar; t: T }) {
  if (!wide) return <Button className="dt-workspace-rail" title={t('projectWorkspaces')} aria-label={t('projectWorkspaces')}
    onClick={expandSidebar} icon={<Icon name="folder" size={18} />} />
  return <div className="dt-workspace-slot" ref={attach} />
}

/** A portal keeps sidebar actions inside the same project-scoped panel provider as the Ticket page. */
export function WorkspaceSidebarBinding({ register }: { register: RegisterWorkspaceSidebar }) {
  const [target, attach] = useState<HTMLDivElement | null>(null)
  useLayoutEffect(() => register(attach), [register])
  return target ? createPortal(<ProjectWorkspaceSidebar />, target) : null
}

const PAGE_SIZE = 30
export function ProjectWorkspaceSidebar() {
  const [offset, setOffset] = useState(0)
  return <WorkspacePage key={offset} offset={offset} setOffset={setOffset} />
}

function WorkspacePage({ offset, setOffset }: { offset: number; setOffset: (value: number) => void }) {
  const { t, call, navigate, projectId, conversationProjectId, selectedSessionId, openSession, embeddedSessions, notify } = usePanel()
  const sessionProjectId = conversationProjectId ?? projectId
  const { setup } = usePanelData()
  const { data, error, reload } = usePoll(() => call('GET project-workspaces', { query: { offset, limit: PAGE_SIZE } }),
    [call, offset], 15_000)
  const repo = setup?.accounts?.repository
  const selectedRow = useRef<HTMLAnchorElement | null>(null)
  useLayoutEffect(() => {
    const group = selectedRow.current?.closest('details')
    if (group) group.open = true
  }, [selectedSessionId, data])
  return <nav className="dt-workspace-sidebar" aria-label={t('projectWorkspaces')}>
    <header className="dt-workspace-head">
      <h2>{t('projectWorkspaces')}</h2>
      <Button size="sm" title={t('refreshWorkspaces')} aria-label={t('refreshWorkspaces')} icon={<Icon name="refresh" size={14} />}
        onClick={() => { void reload() }} />
    </header>
    {repo && <p className="dt-workspace-repo" title={repo}>{repo}</p>}
    {error && <p className="dt-error" role="alert">{error.message}</p>}
    {!error && !data && <p role="status">{t('loading')}</p>}
    {data && !data.items.length && <p>{t('projectWorkspacesEmpty')}</p>}
    {data?.items.map(workspace => <details key={workspace.id} className="dt-workspace-group">
      <summary title={workspace.path}>
        <Icon name="chevron-right" size={12} /><Icon name="folder" size={16} /><span>{workspace.title || workspace.path}</span>
      </summary>
      <div className="dt-workspace-path" title={workspace.path}>{workspace.path}</div>
      {workspace.sessions.length ? <ul>{workspace.sessions.map(session => <li key={session.sessionId}>
        <a className="dt-workspace-session" title={session.title}
          ref={session.sessionId === selectedSessionId ? selectedRow : undefined}
          aria-current={session.sessionId === selectedSessionId ? 'page' : undefined}
          href={sessionProjectId ? nativeSessionHref(sessionProjectId, session.sessionId, session.ticketId) : '#'}
          onClick={event => {
            if (!embeddedSessions || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey || event.button !== 0) return
            event.preventDefault()
            void openSession(session.sessionId, session.ticketId).catch(error => notify(errorText(error)))
          }}>
          <Icon name="session" size={14} /><span>{session.title}</span>
        </a>
        <Button size="sm" title={t('openTicket')} aria-label={t('workspaceOpenTicket', { title: session.title })}
          icon={<Icon name="review" size={14} />} onClick={() => navigate({ page: 'execution', id: session.ticketId })} />
      </li>)}</ul> : <p>{t('workspaceNoWorkers')}</p>}
    </details>)}
    {(offset > 0 || data?.next_offset != null) && <div className="dt-workspace-paging">
      <Button size="sm" disabled={!offset} onClick={() => setOffset(Math.max(0, offset - PAGE_SIZE))}>{t('workspacePrevious')}</Button>
      <Button size="sm" disabled={data?.next_offset == null} onClick={() => {
        if (data?.next_offset != null) setOffset(data.next_offset)
      }}>{t('workspaceNext')}</Button>
    </div>}
  </nav>
}
