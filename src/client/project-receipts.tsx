import { useState } from 'react'
import type { Project } from '../app/api.ts'
import { usePoll } from './api.ts'
import { Button } from './controls.tsx'
import { usePanel } from './provider.tsx'

/** Open on demand so the project overview never scans message history. */
export function ProjectReceipts({ project }: { project: Project }) {
  const { t } = usePanel()
  const [open, setOpen] = useState(false)
  return <div>
    <Button size="sm" aria-expanded={open} onClick={() => setOpen(!open)}>{t('projectReceipts')}</Button>
    {open && <ReceiptList project={project} />}
  </div>
}

function ReceiptList({ project }: { project: Project }) {
  const { t, call, viewProject } = usePanel()
  const { data, error } = usePoll(() => call('GET projects/:id/receipts', { id: project.repositoryId }), [call, project.repositoryId], 10_000)
  if (error) return <p role="alert" className="dt-error">{error.message}</p>
  if (!data) return <p className="dt-hint">{t('loading')}</p>
  if (!data.receipts.length) return <p className="dt-hint">{t('projectReceiptsEmpty')}</p>
  return <ul className="dt-list">{data.receipts.map(row => <li key={row.messageId}>
    <span title={row.messageId}>{row.text || row.messageId}</span>{' · '}
    {row.ticketId ? <Button size="sm" disabled={project.runtime?.status !== 'online'}
      onClick={() => viewProject(project.runtime?.primary ? undefined : project.repositoryId, { page: 'execution', id: row.ticketId! })}>
      {t('openTicket')} · {row.ticketId}</Button>
      : t(row.rejection === 'shared_allowlist' ? 'projectReceiptSharedDenied' : row.rejection === 'project_allowlist' ? 'projectReceiptLocalDenied'
        : row.status === 'pending' ? 'projectReceiptWaiting' : 'projectReceiptProcessed')}
  </li>)}</ul>
}
