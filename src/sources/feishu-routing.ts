/** Durable routing of one shared Feishu chat across managed project runtimes. */
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { key, type Trigger } from '../core/index.ts'
import { allowedAt, FeishuProjectRegistry, Manifest, type ProjectEntry, type SharedFeishuConfig } from './feishu-project-registry.ts'
import { contextualProjectMention } from './feishu-project-intent.ts'
import { feishuThreadId, feishuTriggerId } from './feishu-trigger.ts'

export type { SharedFeishuConfig } from './feishu-project-registry.ts'

// A project token may be surrounded by Chinese text or punctuation. Keep ASCII repository characters and slashes together
// so a suffix of a longer name, or an unregistered owner's repo of the same name, cannot become a selector.
function explicitProject(text: string, projects: SharedFeishuConfig['projects']) {
  const lower = text.toLowerCase()
  const labels = [...lower.matchAll(/项目\s*[:：]\s*([a-z0-9_.\/-]*)/g)]
  if (labels.length) {
    const label = labels[0]!
    if (labels.length !== 1 || contextualProjectMention(lower, label.index, label[0].length)) return { attempted: true }
    const selector = label[1]!.replace(/\.+$/, '')
    const matches = projects.filter(({ repository }) =>
      [repository.toLowerCase(), repository.split('/')[1]!.toLowerCase()].includes(selector))
    return { attempted: true, selected: matches.length === 1 ? matches[0] : undefined }
  }
  const mentions = [...lower.matchAll(/[a-z0-9_.\/-]+/g)].map(match => ({ token: match[0].replace(/\.+$/, ''), at: match.index }))
  const tokens = new Set(mentions.map(mention => mention.token))
  const matches = projects.filter(({ repository }) => {
    const slug = repository.toLowerCase()
    return tokens.has(slug) || tokens.has(slug.split('/')[1]!)
  })
  const foreign = [...tokens].some(token => token.includes('/') && !projects.some(p => p.repository.toLowerCase() === token) &&
    projects.some(p => p.repository.split('/')[1]!.toLowerCase() === token.split('/').at(-1)))
  if (foreign) return { attempted: true }
  if (matches.length !== 1) return { attempted: matches.length > 0 }
  const selected = matches[0]!, slug = selected.repository.toLowerCase(), short = slug.split('/')[1]!
  const direct = mentions.some(({ token, at }) => (token === slug || token === short) && !contextualProjectMention(lower, at, token.length))
  return { attempted: true, selected: direct ? selected : undefined }
}
const id = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined

interface Resolution { rootId: string; sender: string; at: number; state: string; payload: string | null; threadId: string | null; questionId: string | null; method: string | null }
const choiceName = (text: string) =>
  /^(?:项目\s*[:：]\s*|选择\s*)?([a-z0-9_.-]+(?:\/[a-z0-9_.-]+)?)[。！!]?$/i.exec(text.trim())?.[1]?.toLowerCase()

/** Persists immutable topic ownership and a per-project, at-least-once inbox shared by live and history ingestion. */
export class SharedFeishuRouting {
  readonly group: Pick<SharedFeishuConfig, 'chatId' | 'since' | 'intentSince'>
  private readonly registry: FeishuProjectRegistry
  private readonly db: DatabaseSync
  private acknowledged?: ReadonlyMap<string, string>

  get config() { return this.registry.read().config }
  dedicated(repository: string) { return this.registry.read().dedicated.get(repository.toLowerCase()) }

  static open(): SharedFeishuRouting | undefined {
    const file = process.env.DSH_SUPERAGENT_FEISHU_ROUTING_CONFIG, path = process.env.DSH_SUPERAGENT_FEISHU_ROUTING_DB
    if (file === undefined && path === undefined) return
    if (!file || !path || !isAbsolute(file) || !isAbsolute(path)) throw new Error('Shared Feishu routing requires absolute manifest and database paths')
    const registry = process.env.DSH_SUPERAGENT_PROJECT_REGISTRY ?? join(dirname(path), 'registry.sqlite')
    if (!isAbsolute(registry)) throw new Error('Managed project registry requires an absolute path')
    return new SharedFeishuRouting(path, JSON.parse(readFileSync(file, 'utf8')), registry)
  }

  constructor(path: string, manifest: unknown, registryPath?: string) {
    const baseline = Manifest.parse(manifest)
    this.group = { chatId: baseline.chatId, since: baseline.since, intentSince: baseline.intentSince }
    this.registry = new FeishuProjectRegistry(registryPath, baseline)
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    this.db = new DatabaseSync(path)
    try {
      chmodSync(path, 0o600)
      this.db.exec(`PRAGMA busy_timeout=2000; PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS feishu_topic (
          chatId TEXT NOT NULL, rootId TEXT NOT NULL, repository TEXT NOT NULL COLLATE NOCASE, PRIMARY KEY(chatId,rootId)
        );
        CREATE TABLE IF NOT EXISTS feishu_topic_alias (
          chatId TEXT NOT NULL, threadId TEXT NOT NULL, rootId TEXT NOT NULL, PRIMARY KEY(chatId,threadId),
          FOREIGN KEY(chatId,rootId) REFERENCES feishu_topic(chatId,rootId)
        );
        CREATE TABLE IF NOT EXISTS feishu_message (
          seq INTEGER PRIMARY KEY, chatId TEXT NOT NULL, messageId TEXT NOT NULL, triggerId TEXT NOT NULL, rootId TEXT NOT NULL,
          payload TEXT, UNIQUE(chatId,messageId), UNIQUE(chatId,triggerId),
          FOREIGN KEY(chatId,rootId) REFERENCES feishu_topic(chatId,rootId)
        );
        CREATE INDEX IF NOT EXISTS feishu_inbox_pending ON feishu_message(chatId,seq) WHERE payload IS NOT NULL;
        CREATE INDEX IF NOT EXISTS feishu_project_topics ON feishu_topic(chatId,repository,rootId);
        CREATE INDEX IF NOT EXISTS feishu_topic_receipts ON feishu_message(chatId,rootId,seq DESC);
        CREATE TABLE IF NOT EXISTS feishu_config_applied (
          chatId TEXT NOT NULL, repository TEXT NOT NULL COLLATE NOCASE, role TEXT NOT NULL,
          revision TEXT NOT NULL, appliedAt TEXT NOT NULL, PRIMARY KEY(chatId,repository,role)
        );
        CREATE TABLE IF NOT EXISTS feishu_deferred (
          chatId TEXT NOT NULL, messageId TEXT NOT NULL, rootId TEXT, parentId TEXT, threadId TEXT, at TEXT NOT NULL,
          payload TEXT NOT NULL, received INTEGER NOT NULL, PRIMARY KEY(chatId,messageId)
        );
        CREATE INDEX IF NOT EXISTS feishu_deferred_root ON feishu_deferred(chatId,rootId);
        CREATE INDEX IF NOT EXISTS feishu_deferred_parent ON feishu_deferred(chatId,parentId);
        CREATE INDEX IF NOT EXISTS feishu_deferred_thread ON feishu_deferred(chatId,threadId);
        CREATE TABLE IF NOT EXISTS feishu_resolution (
          chatId TEXT NOT NULL, rootId TEXT NOT NULL, sender TEXT NOT NULL, at INTEGER NOT NULL,
          state TEXT NOT NULL CHECK(state IN ('classify','question','asked','bound','gone')),
          payload TEXT, threadId TEXT, questionId TEXT, method TEXT, retryAt INTEGER NOT NULL DEFAULT 0,
          questionAttempted INTEGER NOT NULL DEFAULT 0,
          PRIMARY KEY(chatId,rootId), UNIQUE(chatId,threadId), UNIQUE(chatId,questionId)
        );
        CREATE INDEX IF NOT EXISTS feishu_resolution_pending ON feishu_resolution(chatId,state,at);
        CREATE TABLE IF NOT EXISTS feishu_control (
          chatId TEXT NOT NULL, messageId TEXT NOT NULL, rootId TEXT NOT NULL, PRIMARY KEY(chatId,messageId)
        )`)
      this.atomic(() => {
        if (!this.db.prepare("SELECT 1 FROM pragma_table_info('feishu_message') WHERE name='rejection'").get())
          this.db.exec('ALTER TABLE feishu_message ADD COLUMN rejection TEXT')
      })
    } catch (error) { this.db.close(); throw error }
  }

  /** Only the active source loop attests to loading an edit. The primary is ingress and a target for its own repo. */
  confirmLoaded(repository: string, primary: boolean): void {
    const { revisions, config } = this.registry.read()
    if (this.acknowledged === revisions) return
    const changed = [...revisions].filter(([repo, version]) => (primary || repo === repository.toLowerCase())
      && this.acknowledged?.get(repo) !== version)
    if (changed.length) this.atomic(() => {
      const update = this.db.prepare(`INSERT INTO feishu_config_applied(chatId,repository,role,revision,appliedAt)
        VALUES (?,?,?,?,?) ON CONFLICT(chatId,repository,role) DO UPDATE SET revision=excluded.revision,appliedAt=excluded.appliedAt`)
      const at = new Date().toISOString()
      for (const [repo, revision] of changed) {
        if (primary) update.run(config.chatId, repo, 'ingress', revision, at)
        if (repo === repository.toLowerCase()) update.run(config.chatId, repo, 'target', revision, at)
      }
    })
    this.acknowledged = revisions
  }

  /** Called by the primary ingress for live delivery and history recovery. Independent topic roots are never merged. */
  route(trigger: Trigger): void {
    const { chatId, since, projects } = this.config
    if (trigger.source !== 'feishu' || trigger.meta.chatId !== chatId || trigger.meta.direct !== false || !trigger.human
      || !id(trigger.meta.messageId) || trigger.id !== feishuTriggerId(String(trigger.meta.messageId))
      || !(Date.parse(trigger.at) >= Date.parse(since)) || !projects.some(p => allowedAt(p, trigger.actor.id, Date.parse(trigger.at)))) return
    this.atomic(() => {
      // A reply can arrive before its root via WebSocket. Keep unresolved replies briefly for recovery, then forget them.
      this.db.prepare(`DELETE FROM feishu_deferred AS d WHERE received < ? AND NOT EXISTS
        (SELECT 1 FROM feishu_resolution AS r WHERE r.chatId=d.chatId AND r.rootId=d.rootId AND r.payload IS NOT NULL)`)
        .run(Date.now() - 86_400_000)
      this.drain([trigger])
    })
  }

  private atomic<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE')
    try { const result = fn(); this.db.exec('COMMIT'); return result } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  private children(root: string | null, parent: string, thread?: string | null): Trigger[] {
    return this.db.prepare(`SELECT payload FROM feishu_deferred WHERE chatId=? AND
      (rootId=? OR parentId=? OR threadId=?) ORDER BY at,messageId`).all(this.group.chatId, root, parent, thread ?? null)
      .map(row => JSON.parse(String(row.payload)))
  }

  private drain(queue: Trigger[]): void {
    const seen = new Set<string>()
    for (let i = 0; i < queue.length; i++) {
      const event = queue[i]!
      if (seen.has(event.id)) continue
      seen.add(event.id)
      const routed = this.record(event)
      if (routed) for (const child of this.children(routed.root, String(event.meta.messageId), routed.thread)) queue.push(child)
    }
  }

  private defer(trigger: Trigger, root?: string, parent?: string, thread?: string): void {
    this.db.prepare(`INSERT INTO feishu_deferred(chatId,messageId,rootId,parentId,threadId,at,payload,received)
      VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(chatId,messageId) DO UPDATE SET
        rootId=COALESCE(feishu_deferred.rootId,excluded.rootId), parentId=COALESCE(feishu_deferred.parentId,excluded.parentId),
        threadId=COALESCE(feishu_deferred.threadId,excluded.threadId),
        payload=CASE WHEN feishu_deferred.rootId IS NULL AND excluded.rootId IS NOT NULL THEN excluded.payload ELSE feishu_deferred.payload END`)
      .run(this.group.chatId, String(trigger.meta.messageId), root ?? null, parent ?? null, thread ?? null, trigger.at, JSON.stringify(trigger), Date.now())
  }

  private record(trigger: Trigger): { root: string | null; thread?: string } | undefined {
    const { chatId, projects } = this.config
    const message = String(trigger.meta.messageId), root = id(trigger.meta.rootId), parent = id(trigger.meta.parentId)
    const thread = id(trigger.meta.threadId) ?? this.deferredThread(chatId, message)
    const known = this.db.prepare(`SELECT rootId FROM feishu_message WHERE chatId=? AND messageId IN (?,?,?)
      UNION SELECT rootId FROM feishu_topic_alias WHERE chatId=? AND threadId=?
      UNION SELECT rootId FROM feishu_resolution WHERE chatId=? AND
        (rootId IN (?,?,?) OR questionId=? OR threadId=?)
      UNION SELECT rootId FROM feishu_control WHERE chatId=? AND messageId IN (?,?)`)
      .all(chatId, message, root ?? null, parent ?? null, chatId, thread ?? null,
        chatId, message, root ?? null, parent ?? null, parent ?? null, thread ?? null, chatId, message, parent ?? null)
    // Conflicting native IDs never change ownership or introduce a second binding.
    if (known.length > 1 || (root && known[0] && root !== known[0].rootId)) return
    let canonical = known[0] ? String(known[0].rootId) : undefined
    if (!canonical) {
      const reply = Boolean((root && root !== message) || (parent && parent !== message))
      // A new native thread ID alone does not tell whether this is its original message or a reply.
      // Wait for Feishu to identify the actual root even when this message explicitly names another project.
      if (reply || (thread && root !== message)) {
        this.defer(trigger, root, parent, thread)
        return
      }
      if (trigger.addressed !== 'mention') return
      const { selected: project, attempted } = explicitProject(trigger.text, projects)
      if (!project) {
        if (!this.enabledAt(Date.parse(trigger.at))) return
        this.db.prepare(`INSERT INTO feishu_resolution(chatId,rootId,sender,at,state,payload,threadId) VALUES (?,?,?,?,?,?,?)`)
          .run(chatId, message, trigger.actor.id, Date.parse(trigger.at), attempted ? 'question' : 'classify', JSON.stringify(trigger), thread ?? null)
        this.forgetDeferred(message)
        return { root: message, ...(thread && { thread }) }
      }
      if (!allowedAt(project, trigger.actor.id, Date.parse(trigger.at))) return
      canonical = message
      this.db.prepare('INSERT INTO feishu_topic(chatId,rootId,repository) VALUES (?,?,?)').run(chatId, canonical, project.repository)
    }
    const decision = this.resolution(canonical)
    if (decision && decision.state !== 'bound') {
      if (!this.enabledAt(decision.at) || decision.state === 'gone') return
      if (thread && !decision.threadId) this.db.prepare('UPDATE feishu_resolution SET threadId=? WHERE chatId=? AND rootId=?').run(thread, chatId, canonical)
      if (message === canonical) return { root: canonical, ...(thread && { thread }) }
      // Scope confirmation to the person who asked. A normal follow-up remains available as task input after binding.
      const choice = choiceName(trigger.text)
      const matches = choice ? projects.filter(p => p.repository.toLowerCase() === choice || p.repository.split('/')[1]!.toLowerCase() === choice) : []
      if (decision.state === 'asked' && choice) {
        this.db.prepare('INSERT OR IGNORE INTO feishu_control VALUES (?,?,?)').run(chatId, message, canonical)
        this.forgetDeferred(message)
        const selected = matches.length === 1 ? matches[0] : undefined
        if (selected && trigger.actor.id === decision.sender && allowedAt(selected, decision.sender, decision.at)) this.bind(decision, selected, 'confirmed')
        return { root: null }
      }
      this.defer(trigger, canonical, parent, thread)
      return
    }
    if (decision && this.db.prepare('SELECT 1 FROM feishu_control WHERE chatId=? AND messageId=?').get(chatId, message)) return
    if (decision?.method === 'confirmed' && message !== canonical) {
      const choice = choiceName(trigger.text)
      if (choice && projects.some(p => p.repository.toLowerCase() === choice || p.repository.split('/')[1]!.toLowerCase() === choice)) {
        // An unanchored repeat before the target receives the original task cannot answer a later worker question.
        const repeatsChoice = parent ? parent === decision.questionId : this.db.prepare(
          'SELECT 1 FROM feishu_message WHERE chatId=? AND messageId=? AND payload IS NOT NULL').get(chatId, canonical)
        if (repeatsChoice) {
          this.db.prepare('INSERT OR IGNORE INTO feishu_control VALUES (?,?,?)').run(chatId, message, canonical)
          this.forgetDeferred(message)
          return { root: null }
        }
      }
    }
    const owner = this.db.prepare('SELECT repository FROM feishu_topic WHERE chatId=? AND rootId=?').get(chatId, canonical)
    const project = projects.find(p => p.repository.toLowerCase() === String(owner?.repository).toLowerCase())
    this.forgetDeferred(message)
    if (!allowedAt(project, trigger.actor.id, Date.parse(trigger.at))) return
    const addedThread = thread && this.db.prepare('INSERT OR IGNORE INTO feishu_topic_alias(chatId,threadId,rootId) VALUES (?,?,?)').run(chatId, thread, canonical).changes
    const normalized: Trigger = {
      ...trigger, ticketTopicRoot: feishuTriggerId(canonical), threads: [{ source: 'feishu', id: feishuThreadId(chatId, canonical, message) }],
      meta: { ...trigger.meta, sharedFeishuRoot: canonical, ...(thread ? { threadId: thread } : {}), ...(message !== canonical ? { rootId: canonical } : {}) },
    }
    this.db.prepare(`INSERT INTO feishu_message(chatId,messageId,triggerId,rootId,payload) VALUES (?,?,?,?,?)
      ON CONFLICT(chatId,messageId) DO NOTHING`).run(chatId, message, trigger.id, canonical, JSON.stringify(normalized))
    return { root: message === canonical ? canonical : null, thread: addedThread ? thread : undefined }
  }

  private forgetDeferred(messageId: string): void {
    this.db.prepare('DELETE FROM feishu_deferred WHERE chatId=? AND messageId=?').run(this.group.chatId, messageId)
  }

  private enabledAt(at: number): boolean {
    return !!this.group.intentSince && at >= Date.parse(this.group.intentSince)
  }

  private resolution(rootId: string): Resolution | undefined {
    return this.db.prepare('SELECT * FROM feishu_resolution WHERE chatId=? AND rootId=?').get(this.group.chatId, rootId) as unknown as Resolution | undefined
  }

  private eligible(row: Resolution): ProjectEntry[] {
    return this.enabledAt(row.at) ? this.config.projects.filter(p => allowedAt(p, row.sender, row.at)) : []
  }

  private bind(row: Resolution, project: ProjectEntry, method: string): void {
    // The claim, original message delivery and deferred replies commit together. The root stays the worker's real origin.
    this.db.prepare('INSERT INTO feishu_topic(chatId,rootId,repository) VALUES (?,?,?)').run(this.group.chatId, row.rootId, project.repository)
    this.db.prepare("UPDATE feishu_resolution SET state='bound',method=?,payload=NULL WHERE chatId=? AND rootId=?")
      .run(method, this.group.chatId, row.rootId)
    const trigger: Trigger = JSON.parse(row.payload!)
    if (row.threadId) trigger.meta.threadId = row.threadId
    this.drain([trigger])
  }

  private outstanding(states: string[], limit: number) {
    if (!this.group.intentSince) return []
    const result: { row: Resolution; projects: ProjectEntry[] }[] = []
    const statesSql = states.map(() => '?').join(',')
    const rows = this.db.prepare(`SELECT * FROM feishu_resolution WHERE chatId=? AND at>=? AND retryAt<=?
      AND state IN (${statesSql}) ORDER BY at,rootId`).iterate(this.group.chatId, Date.parse(this.group.intentSince), Date.now(), ...states)
    for (const item of rows) {
      const row = item as unknown as Resolution, projects = this.eligible(row)
      if (projects.length) result.push({ row, projects })
      if (result.length >= limit) break
    }
    return result
  }

  pendingIntents(limit = 8) {
    return this.outstanding(['classify'], limit).map(({ row, projects }) =>
      ({ rootId: row.rootId, text: (JSON.parse(row.payload!) as Trigger).text, projects }))
  }

  resolveIntent(rootId: string, repository: string | null, method: 'model' | 'profile' = 'profile'): void {
    this.atomic(() => {
      const row = this.resolution(rootId)
      if (row?.state !== 'classify') return
      const projects = this.eligible(row)
      if (!projects.length) return
      const project = projects.find(p => p.repository.toLowerCase() === repository?.toLowerCase())
      if (project) this.bind(row, project, method)
      else this.db.prepare("UPDATE feishu_resolution SET state='question' WHERE chatId=? AND rootId=?").run(this.group.chatId, rootId)
    })
  }

  pendingQuestions(limit = 8) {
    return this.outstanding(['question'], limit).map(({ row, projects }) => ({
      rootId: row.rootId, repositories: projects.map(p => p.repository), key: key('feishu-choose-project', this.group.chatId, row.rootId),
    }))
  }

  /** A crash may leave a delivered prompt unacknowledged past Feishu's idempotency window. Reconcile before resending. */
  beginQuestion(rootId: string): 'first' | 'reconcile' | undefined {
    return this.atomic(() => {
      const row = this.resolution(rootId)
      if (row?.state !== 'question' || !this.eligible(row).length) return
      const first = this.db.prepare('UPDATE feishu_resolution SET questionAttempted=1 WHERE chatId=? AND rootId=? AND questionAttempted=0')
        .run(this.group.chatId, rootId).changes
      return first ? 'first' : 'reconcile'
    })
  }

  ackQuestion(rootId: string, messageId?: string, threadId?: string): void {
    this.atomic(() => {
      const row = this.resolution(rootId)
      if (row?.state !== 'question' || !this.eligible(row).length) return
      if (threadId && ((row.threadId && row.threadId !== threadId) || this.db.prepare(
        'SELECT 1 FROM feishu_topic_alias WHERE chatId=? AND threadId=? AND rootId<>?').get(this.group.chatId, threadId, rootId))) {
        throw new Error('Feishu clarification returned a different topic')
      }
      this.db.prepare("UPDATE feishu_resolution SET state='asked',questionId=?,threadId=COALESCE(threadId,?),retryAt=0 WHERE chatId=? AND rootId=?")
        .run(messageId ?? null, threadId ?? null, this.group.chatId, rootId)
      this.drain(this.children(rootId, messageId ?? rootId, threadId ?? row.threadId))
    })
  }

  retryQuestion(rootId: string): void {
    this.db.prepare("UPDATE feishu_resolution SET retryAt=? WHERE chatId=? AND rootId=? AND state='question'")
      .run(Date.now() + 30_000, this.group.chatId, rootId)
  }

  discardQuestion(rootId: string): void {
    this.db.prepare("UPDATE feishu_resolution SET state='gone',payload=NULL WHERE chatId=? AND rootId=? AND state IN ('classify','question','asked')").run(this.group.chatId, rootId)
  }

  unresolvedTopics(): { rootId: string; at: string; threadId?: string }[] {
    if (!this.group.intentSince) return []
    const projects = this.config.projects
    // A question-send retry delay does not invalidate its history cursor or its place in the recovery queue.
    const rows = this.db.prepare(`SELECT rootId, at, threadId, sender FROM feishu_resolution WHERE chatId=? AND at>=?
      AND state IN ('classify','question','asked') ORDER BY at,rootId`).all(this.group.chatId, Date.parse(this.group.intentSince))
    return rows.filter(row => projects.some(project => allowedAt(project, String(row.sender), Number(row.at)))).map(row => ({
      rootId: String(row.rootId), at: new Date(Number(row.at)).toISOString(), ...(row.threadId && { threadId: String(row.threadId) }),
    }))
  }

  pending(repository: string, limit = 32): Trigger[] {
    if (!this.config.projects.some(p => p.repository.toLowerCase() === repository.toLowerCase())) return []
    return this.db.prepare(`SELECT m.payload FROM feishu_message m JOIN feishu_topic t USING(chatId,rootId)
      WHERE m.chatId=? AND t.repository=? AND m.payload IS NOT NULL ORDER BY m.seq LIMIT ?`)
      .all(this.group.chatId, repository, limit).map(row => JSON.parse(String(row.payload)))
  }

  /** Clear the body only after local intake commits; the receipt remains for replay deduplication and ownership checks. */
  ack(repository: string, triggerId: string, rejection?: 'project_allowlist' | 'shared_allowlist'): void {
    this.db.prepare(`UPDATE feishu_message SET payload=NULL,rejection=? WHERE chatId=? AND triggerId=? AND payload IS NOT NULL
      AND rootId IN (SELECT rootId FROM feishu_topic WHERE chatId=? AND repository=?)`).run(rejection ?? null, this.group.chatId, triggerId, this.group.chatId, repository)
  }

  owns(repository: string, chatId: string, messageId: string): boolean {
    return chatId === this.group.chatId && this.config.projects.some(p => p.repository.toLowerCase() === repository.toLowerCase())
      && !!this.db.prepare(`SELECT 1 FROM feishu_message m JOIN feishu_topic t USING(chatId,rootId)
      WHERE m.chatId=? AND m.messageId=? AND t.repository=?`).get(chatId, messageId, repository)
  }

  hasBoundTopic(chatId: string, threadId: string): boolean {
    return chatId === this.group.chatId && !!this.db.prepare('SELECT 1 FROM feishu_topic_alias WHERE chatId=? AND threadId=?').get(chatId, threadId)
  }

  hasTopic(chatId: string, threadId: string): boolean {
    return this.hasBoundTopic(chatId, threadId) || (chatId === this.group.chatId && !!this.db.prepare(
      "SELECT 1 FROM feishu_resolution WHERE chatId=? AND threadId=? AND state IN ('classify','question','asked')").get(chatId, threadId))
  }

  deferredThread(chatId: string, messageId: string): string | undefined {
    if (chatId !== this.group.chatId) return
    return id(this.db.prepare('SELECT threadId FROM feishu_deferred WHERE chatId=? AND messageId=?').get(chatId, messageId)?.threadId)
  }

  close(): void { this.registry.close(); this.db.close() }
}
