import { useState, type FormEvent } from 'react'
import type { Api, Project, ProjectList } from '../app/api.ts'
import { Button, Dot, Input } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { usePoll } from './api.ts'
import { errorText } from './text.ts'
import { ProjectReceipts } from './project-receipts.tsx'

type ConfigureProject = Api['POST projects/configure']['body']

/** The switch runs outside DSH. Always read its durable status after reconnecting. */
export function ProjectsPage() {
  const { t, call, navigate, restart, projectId, viewProject } = usePanel()
  const { state, error: hostError } = usePanelData()
  const projects = usePoll(() => call('GET projects'), [call], 2500)
  const [editor, setEditor] = useState<{ project?: Project; version: number }>()
  const [lastError, setLastError] = useState('')
  const [request, setRequest] = useState<{ repository: string; previousId?: string }>()
  const data = projects.data
  const parallel = data?.mode === 'parallel'
  const current = data?.current === state?.setup.accounts?.repository ? data?.current : null
  const operation = data?.operation
  const acknowledged = request && operation?.repository === request.repository && operation.id !== request.previousId
  const pending = operation?.status === 'running' ? operation.repository
    : request && !lastError && operation?.id === request.previousId ? request.repository : ''
  const switchTo = async (repository: string) => {
    setRequest({ repository, previousId: operation?.id })
    await call('POST projects/switch', { body: { repository } })
    restart()
  }
  const submit = useAction(async (repository: string, save?: ConfigureProject) => {
    setLastError('')
    setRequest(undefined)
    try {
      if (save) {
        const { project } = parallel && (editor?.project?.routingRevision || data?.sharedFeishu?.allowedUsers)
          ? await call('POST projects/configure', { body: save })
          : await call('POST projects/register', { body: { repository, chatId: save.chatId! } })
        repository = project.repository
        setEditor(undefined)
        if (parallel) return
      }
      if (parallel) await call('POST projects/enable', { body: { repository } })
      else await switchTo(repository)
    } catch (failure) {
      setLastError(errorText(failure))
    } finally {
      await projects.reload()
    }
  })
  const locked = submit.busy || !!pending || !!projects.error || (!parallel && !!hostError) || !data
  const failure = (!acknowledged && lastError) || (operation?.status === 'failed' ? operation.error : undefined)
  const openEditor = (project?: Project) => {
    setLastError('')
    setEditor(previous => ({ project, version: (previous?.version ?? 0) + 1 }))
  }
  return <div className="dt-form">
    {pending && <p className="dt-banner" role="status">{parallel ? `${pending} · ${t('projectStarting')}` : t('projectSwitching', { repository: pending })}</p>}
    {failure && !editor && <p className="dt-error" role="alert">{failure}</p>}
    {projects.error && !pending && <p className="dt-error" role="alert">{projects.error.message}</p>}
    <section className="dt-card">
      <div className="dt-card-head"><h2 className="dt-block-title">{t('projectList')}</h2>
        <span className="dt-row-actions"><Button variant="outline" disabled={locked} onClick={() => editor ? setEditor(undefined) : openEditor()}>
          {t(editor ? 'cancel' : 'projectRegister')}</Button></span>
      </div>
      {data?.globalWorkers && !projects.error && <p className="dt-row-meta">
        {t('globalWorkerLoad', { running: data.globalWorkers.running, limit: data.globalWorkers.limit, queued: data.globalWorkers.queued })}
      </p>}
      {data?.globalWorkers?.memory && !projects.error && <>
        <p className="dt-row-meta">{t('globalWorkerMemory', { used: data.globalWorkers.memory.usedPercent === null
          ? t('globalWorkerMemoryUnknown') : data.globalWorkers.memory.usedPercent.toFixed(1) + '%',
          limit: data.globalWorkers.memory.limitPercent })}</p>
        {data.globalWorkers.memory.blocked && <p className="dt-banner" role="status">
          {t(data.globalWorkers.memory.usedPercent === null ? 'globalWorkerMemoryUnavailable' : 'globalWorkerMemoryBlocked')}
        </p>}
      </>}
      {!data && !projects.error && <p className="dt-hint">{t('loading')}</p>}
      {data?.projects.length === 0 && <p className="dt-hint">{t('projectNone')}</p>}
      <ul className="dt-list">{data?.projects.map(project => <li className="dt-row dt-project-row" key={project.repositoryId}>
        <div className="dt-row-main"><strong className="dt-row-title">{project.repository}</strong>
          <span className="dt-row-meta">{project.chatName}
            {data.sharedFeishu?.repositories.includes(project.repository)
              ? <span>{t('projectSharedFeishu', { chat: data.sharedFeishu.chatName })}</span>
              : parallel && !project.routingRevision && !project.runtime?.primary && <span>{t('projectGithubIngress')}</span>}</span>
          {project.shared && <><RoutingStatus project={project} /><ProjectReceipts project={project} /></>}
        </div>
        <div className="dt-row-actions">{parallel ? <>
          {project.routingRevision && <Button size="sm" variant="outline" disabled={locked}
            onClick={() => openEditor(project)}>{t('projectEditRouting')}</Button>}
          <span>{t(project.runtime?.status === 'online' ? 'projectOnline' : project.runtime?.status === 'starting' ? 'projectStarting'
            : project.runtime?.status === 'failed' ? 'projectFailed' : 'projectOffline')}</span>
          {project.runtime?.error && <span className="dt-error">{project.runtime.error}</span>}
          {project.runtime?.status === 'online' ? <>
            {project.runtime.paused !== null && <span>{t(project.runtime.paused ? 'processingPaused' : 'projectAccepting')}</span>}
            {(projectId === project.repositoryId || (!projectId && project.runtime.primary)) && <Dot state="done" label={t('projectCurrent')} />}
            <Button size="sm" variant="outline" onClick={() => viewProject(project.runtime?.primary ? undefined : project.repositoryId, { page: 'overview' })}>
              {t('projectView')}</Button>
            <Button size="sm" onClick={() => viewProject(project.runtime?.primary ? undefined : project.repositoryId,
              { page: 'execution', query: { filter: 'ended' } })}>{t('projectHistory')}</Button>
            <Button size="sm" onClick={() => viewProject(project.runtime?.primary ? undefined : project.repositoryId, { page: 'execution' })}>
              {t('projectProcessing')}</Button>
          </> : <Button size="sm" variant="outline" disabled={locked || project.runtime?.status === 'starting'}
            onClick={() => { void submit.run(project.repository) }}>{t('projectEnable')}</Button>}
        </> : project.repository === current && !pending && !hostError && !projects.error
          ? <><Dot state="done" label={t('projectCurrent')} /><span>{t('projectCurrent')}</span>
            {state?.paused && <><span>{t('processingPaused')}</span>
              <Button size="sm" onClick={() => navigate({ page: 'execution' })}>{t('resumeWhere')}</Button></>}
            <Button size="sm" onClick={() => navigate({ page: 'execution', query: { filter: 'ended' } })}>{t('projectHistory')}</Button></>
          : <Button variant="outline" size="sm" disabled={locked} onClick={() => { void submit.run(project.repository) }}>
            {t('projectSwitch')}</Button>}
        </div>
      </li>)}</ul>
      {!parallel && <p className="dt-hint">{t('projectCatchup')}</p>}
    </section>
    {editor && data && <ProjectEditor key={editor.version}
      project={editor.project} data={data} disabled={locked} error={lastError}
      reload={openEditor} save={draft => { void submit.run(draft.repository, draft) }} />}
  </div>
}

type RoutingMode = 'shared' | 'dedicated' | 'both'
const uniqueLines = (value: string) => [...new Set(value.split(/\r?\n/).map(part => part.trim()).filter(Boolean))]

function ProjectEditor({ data, project, disabled, error, save, reload }: {
  data: ProjectList; project?: Project; disabled: boolean; error: string; save: (config: ConfigureProject) => void; reload: (project?: Project) => void
}) {
  const { t } = usePanel()
  const group = data.mode === 'parallel' && data.sharedFeishu?.allowedUsers ? data.sharedFeishu : undefined
  const [mode, setMode] = useState<RoutingMode>(project
    ? project.shared ? project.chatId ? 'both' : 'shared' : 'dedicated'
    : group ? 'shared' : 'dedicated')
  const [repository, setRepository] = useState(project?.repository ?? '')
  const reservedChat = project?.reservedChat ?? (project?.chatId && project.chatName ? { chatId: project.chatId, chatName: project.chatName } : undefined)
  const [chatId, setChatId] = useState(reservedChat?.chatId ?? '')
  const [description, setDescription] = useState(project?.shared?.description ?? '')
  const [terms, setTerms] = useState(project?.shared?.signals.join('\n') ?? '')
  const [people, setPeople] = useState(project?.shared?.allowedUsers ?? [])
  const [groupAtOpen] = useState(group?.chatId)
  const latest = project && data.projects.find(item => item.repositoryId === project.repositoryId)
  const stale = (project && latest?.routingRevision !== project.routingRevision) || (mode !== 'dedicated' && groupAtOpen !== group?.chatId)
  const dedicated = mode !== 'shared', shared = mode !== 'dedicated'
  const signals = uniqueLines(terms)
  const validSignals = signals.length > 0 && signals.length <= 32 && signals.every(term => term.length >= 2 && term.length <= 100)
  const candidates = project ? latest?.availableUsers ?? [] : group?.allowedUsers ?? []
  const availableIds = new Set(candidates.map(person => person.id))
  const peopleById = new Map(candidates.map(person => [person.id, person]))
  for (const id of people) if (!peopleById.has(id)) peopleById.set(id, { id })
  const validPeople = people.length > 0 && people.every(id => availableIds.has(id))
  const valid = repository.trim() && (!dedicated || chatId) && (!shared || (group && description.trim() && validSignals && validPeople))
  const submit = (event: FormEvent) => {
    event.preventDefault()
    if (disabled || stale || !valid) return
    save({ repository: repository.trim(), chatId: dedicated ? chatId : null, revision: project?.routingRevision ?? null,
      shared: shared && group ? { chatId: group.chatId, description: description.trim(), signals, allowedUsers: people } : null })
  }
  return <form className="dt-form dt-block" onSubmit={submit}>
    <h2 className="dt-block-title">{t(project ? 'projectEditRouting' : 'projectRegister')}</h2>
    {!project && <p className="dt-hint">{t('projectPrerequisites')}</p>}
    {stale && <div role="alert" className="dt-error">{t('projectRoutingChanged')}
      {(!project || latest) && <Button size="sm" onClick={() => reload(latest)}>{t('projectReloadConfig')}</Button>}
    </div>}
    <fieldset className="dt-fieldset" disabled={disabled || !!stale}>
      <label className="dt-field">{t('projectRepo')}<Input required autoFocus={!project} readOnly={!!project} placeholder="owner/repo" value={repository}
        aria-label={t('projectRepo')} autoCapitalize="none" spellCheck={false} onChange={event => setRepository(event.target.value)} /></label>
      {group && <label className="dt-field">{t('projectRoutingMode')}
        <select className="dt-select" aria-label={t('projectRoutingMode')} autoFocus={!!project} value={mode} onChange={event => setMode(event.target.value as RoutingMode)}>
          <option value="shared">{t('projectSharedOnly')}</option>
          <option value="dedicated">{t('projectDedicatedOnly')}</option>
          <option value="both">{t('projectBothChats')}</option>
        </select>
      </label>}
      {dedicated && (reservedChat ? <label className="dt-field">{t('projectChat')}
        <select className="dt-select" aria-label={t('projectChat')} disabled value={reservedChat.chatId}>
          <option value={reservedChat.chatId}>{reservedChat.chatName} · {reservedChat.chatId}</option>
        </select><small>{t('projectReservedChatHint')}</small>
      </label> : <ProjectChatField value={chatId} onChange={setChatId}
        bound={new Set([data.sharedFeishu?.chatId, ...data.projects.map(item => item.reservedChat?.chatId ?? item.chatId)])} />)}
      {shared && group && <>
        <div className="dt-field"><strong>{t('projectSharedChat')}</strong><span>{group.chatName} · {group.chatId}</span></div>
        <label className="dt-field">{t('projectDescription')}
          <textarea className="dt-textarea" rows={2} maxLength={800} required value={description} aria-label={t('projectDescription')}
            onChange={event => setDescription(event.target.value)} />
          <small>{t('projectDescriptionHint')}</small>
        </label>
        <label className="dt-field">{t('projectSignals')}
          <textarea className="dt-textarea" rows={3} required value={terms} aria-label={t('projectSignals')}
            onChange={event => setTerms(event.target.value)} />
          <small>{t(terms.trim() && !validSignals ? 'projectSignalsInvalid' : 'projectSignalsHint')}</small>
        </label>
        <fieldset className="dt-fieldset dt-field">
          <legend>{t('projectAllowedUsers')}</legend>
          {Array.from(peopleById.values(), person => <label className="dt-project-person" key={person.id}>
            <input type="checkbox" checked={people.includes(person.id)}
              onChange={() => setPeople(previous => previous.includes(person.id) ? previous.filter(id => id !== person.id) : [...previous, person.id])} />
            {person.name ? `${person.name} · ${person.id}` : person.id}
            {!availableIds.has(person.id) && <small>{t('projectUserUnavailable')}</small>}
          </label>)}
          <small>{t(candidates.length ? 'projectUsersHint' : project ? 'projectNoUsers' : 'projectNoTemplateUsers')}</small>
        </fieldset>
      </>}
      {error && <p role="alert" className="dt-error">{error}</p>}
      <div><Button type="submit" variant="primary" disabled={!valid}>{t(data.mode === 'parallel' ? 'projectRegisterOnly' : 'projectAddSwitch')}</Button></div>
    </fieldset>
  </form>
}

function RoutingStatus({ project }: { project: Project }) {
  const { t } = usePanel()
  const shared = project.shared
  if (!shared) return null
  const names = new Map(project.availableUsers?.map(person => [person.id, person.name ?? person.id]))
  const people = (ids: string[]) => ids.map(id => names.get(id) ?? id).join(t('listSeparator'))
  const missing = shared.allowedUsers.filter(person => !shared.effectiveUsers.includes(person))
  return <div className="dt-field">
    {shared.status && <small>{t(shared.status === 'active' ? 'projectActiveRouting' : shared.status === 'blocked' ? 'projectBlockedRouting' : 'projectPendingRouting')}</small>}
    <small>{t('projectEffectiveUsers', { people: people(shared.effectiveUsers) || t('empty') })}</small>
    {missing.length > 0 && <small>{t('projectIneffectiveUsers', { people: people(missing) })}</small>}
    {shared.reason && <small>{shared.reason}</small>}
    {project.runtime?.status === 'offline' && <small>{t('projectStartHint')}</small>}
    {project.runtime?.status === 'online' && project.runtime.paused && <small>{t('projectResumeHint')}</small>}
  </div>
}

function ProjectChatField({ value, onChange, bound }: {
  value: string; onChange: (id: string) => void; bound: Set<string | null | undefined>
}) {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET projects/chats'), [call], 60_000)
  const choices = data?.chats.filter(chat => !bound.has(chat.chatId)) ?? []
  return <div className="dt-field">
    <label htmlFor="dt-project-chat">{t('projectChat')}</label>
    <select id="dt-project-chat" className="dt-select" required value={value} onChange={event => onChange(event.target.value)}>
      <option value="">{t('projectChooseChat')}</option>
      {choices.map(chat =>
        <option key={chat.chatId} value={chat.chatId}>{chat.chatName} · {chat.chatId}</option>)}
    </select>
    <small>{t('projectDedicatedHint')}</small>
    {error && <p className="dt-error" role="alert">{error.message}</p>}
    <div><Button size="sm" onClick={() => { void reload() }}>{t('projectRefreshChats')}</Button></div>
  </div>
}
