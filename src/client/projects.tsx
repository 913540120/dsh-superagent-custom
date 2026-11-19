import { useState, type FormEvent } from 'react'
import { Button, Dot, Input } from './controls.tsx'
import { useAction, usePanel, usePanelData } from './provider.tsx'
import { usePoll } from './api.ts'
import { errorText } from './text.ts'

/** The switch runs outside DSH. Always read its durable status after reconnecting. */
export function ProjectsPage() {
  const { t, call, navigate, restart } = usePanel()
  const { state, error: hostError } = usePanelData()
  const projects = usePoll(() => call('GET projects'), [call], 2500)
  const [repo, setRepo] = useState('')
  const [chat, setChat] = useState('')
  const [adding, setAdding] = useState(false)
  const [lastError, setLastError] = useState('')
  const [request, setRequest] = useState<{ repository: string; previousId?: string }>()
  const data = projects.data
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
  const submit = useAction(async (repository: string, chatId?: string) => {
    setLastError('')
    setRequest(undefined)
    try {
      if (chatId) {
        const { project } = await call('POST projects/register', { body: { repository, chatId } })
        repository = project.repository
        setAdding(false); setRepo(''); setChat('')
      }
      await switchTo(repository)
    } catch (failure) {
      setLastError(errorText(failure))
    } finally {
      await projects.reload()
    }
  })
  const locked = submit.busy || !!pending || !!projects.error || !!hostError || !data
  const add = (event: FormEvent) => {
    event.preventDefault()
    if (!locked && repo.trim() && chat) void submit.run(repo.trim(), chat)
  }
  const failure = (!acknowledged && lastError) || (operation?.status === 'failed' ? operation.error : undefined)
  return <div className="dt-form">
    {pending && <p className="dt-banner" role="status">{t('projectSwitching', { repository: pending })}</p>}
    {failure && <p className="dt-error" role="alert">{failure}</p>}
    {projects.error && !pending && <p className="dt-error" role="alert">{projects.error.message}</p>}
    <section className="dt-card">
      <div className="dt-card-head"><h2 className="dt-block-title">{t('projectList')}</h2>
        <span className="dt-row-actions"><Button variant="outline" disabled={locked} onClick={() => setAdding(value => !value)}>
          {t(adding ? 'cancel' : 'projectRegister')}</Button></span>
      </div>
      {!data && !projects.error && <p className="dt-hint">{t('loading')}</p>}
      {data?.projects.length === 0 && <p className="dt-hint">{t('projectNone')}</p>}
      <ul className="dt-list">{data?.projects.map(project => <li className="dt-row" key={project.repositoryId}>
        <div className="dt-row-main"><strong className="dt-row-title">{project.repository}</strong>
          <span className="dt-row-meta">{project.chatName}</span></div>
        <div className="dt-row-actions">{project.repository === current && !pending && !hostError && !projects.error
          ? <><Dot state="done" label={t('projectCurrent')} /><span>{t('projectCurrent')}</span>
            {state?.paused && <><span>{t('processingPaused')}</span>
              <Button size="sm" onClick={() => navigate({ page: 'execution' })}>{t('resumeWhere')}</Button></>}
            <Button size="sm" onClick={() => navigate({ page: 'execution', query: { filter: 'ended' } })}>{t('projectHistory')}</Button></>
          : <Button variant="outline" size="sm" disabled={locked} onClick={() => { void submit.run(project.repository) }}>
            {t('projectSwitch')}</Button>}
        </div>
      </li>)}</ul>
      <p className="dt-hint">{t('projectCatchup')}</p>
    </section>
    {adding && <form className="dt-form dt-block" onSubmit={add}>
      <h2 className="dt-block-title">{t('projectRegister')}</h2>
      <p className="dt-hint">{t('projectPrerequisites')}</p>
      <fieldset className="dt-fieldset" disabled={locked}>
        <label className="dt-field">{t('projectRepo')}<Input required placeholder="owner/repo" value={repo}
          aria-label={t('projectRepo')} autoCapitalize="none" spellCheck={false} onChange={event => setRepo(event.target.value)} /></label>
        <ProjectChatField value={chat} onChange={setChat} bound={new Set(data?.projects.map(project => project.chatId))} />
        <div><Button type="submit" variant="primary" disabled={!repo.trim() || !chat}>{t('projectAddSwitch')}</Button></div>
      </fieldset>
    </form>}
  </div>
}

function ProjectChatField({ value, onChange, bound }: { value: string; onChange: (id: string) => void; bound: Set<string> }) {
  const { t, call } = usePanel()
  const { data, error, reload } = usePoll(() => call('GET projects/chats'), [call], 60_000)
  return <div className="dt-field">
    <label htmlFor="dt-project-chat">{t('projectChat')}</label>
    <select id="dt-project-chat" className="dt-select" required value={value} onChange={event => onChange(event.target.value)}>
      <option value="">{t('projectChooseChat')}</option>
      {data?.chats.filter(chat => !bound.has(chat.chatId)).map(chat =>
        <option key={chat.chatId} value={chat.chatId}>{chat.chatName} · {chat.chatId}</option>)}
    </select>
    {error && <p className="dt-error" role="alert">{error.message}</p>}
    <div><Button size="sm" onClick={() => { void reload() }}>{t('projectRefreshChats')}</Button></div>
  </div>
}
