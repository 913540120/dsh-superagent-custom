/** Durable routing of one shared Feishu chat across managed project runtimes. */
import { chmodSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { z } from 'zod'
import type { Trigger } from '../core/index.ts'
import { feishuThreadId, feishuTriggerId } from './feishu-trigger.ts'

const Project = z.object({
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/),
  allowedUsers: z.array(z.string().regex(/^ou_[A-Za-z0-9]+$/)),
}).strict()
const Manifest = z.object({
  chatId: z.string().regex(/^oc_[A-Za-z0-9]+$/), chatName: z.string().optional(),
  since: z.iso.datetime({ offset: true }), projects: z.array(Project).min(1),
}).strict().refine(m => new Set(m.projects.map(p => p.repository.toLowerCase())).size === m.projects.length, 'Duplicate project')
export type SharedFeishuConfig = z.infer<typeof Manifest>

// A project token may be surrounded by Chinese text or punctuation. Keep ASCII repository characters and slashes together
// so a suffix of a longer name, or an unregistered owner's repo of the same name, cannot become a selector.
function explicitProject(text: string, projects: SharedFeishuConfig['projects']) {
  const tokens = new Set((text.toLowerCase().match(/[a-z0-9_.\/-]+/g) ?? []).map(word => word.replace(/\.+$/, '')))
  const matches = projects.filter(({ repository }) => {
    const slug = repository.toLowerCase()
    return tokens.has(slug) || tokens.has(slug.split('/')[1]!)
  })
  if (matches.length !== 1) return
  const selected = matches[0]!
  // A misspelled named selector must not silently pick a different repository mentioned later in the request.
  for (const match of text.toLowerCase().matchAll(/项目\s*[:：]\s*([a-z0-9_.\/-]+)/g)) {
    if (![selected.repository.toLowerCase(), selected.repository.split('/')[1]!.toLowerCase()].includes(match[1]!)) return
  }
  return selected
}
const id = (value: unknown): string | undefined => typeof value === 'string' && value.length > 0 ? value : undefined

/** Persists immutable topic ownership and a per-project, at-least-once inbox shared by live and history ingestion. */
export class SharedFeishuRouting {
  readonly config: SharedFeishuConfig
  private readonly db: DatabaseSync

  static open(): SharedFeishuRouting | undefined {
    const file = process.env.DSH_SUPERAGENT_FEISHU_ROUTING_CONFIG, path = process.env.DSH_SUPERAGENT_FEISHU_ROUTING_DB
    if (file === undefined && path === undefined) return
    if (!file || !path || !isAbsolute(file) || !isAbsolute(path)) throw new Error('Shared Feishu routing requires absolute manifest and database paths')
    return new SharedFeishuRouting(path, JSON.parse(readFileSync(file, 'utf8')))
  }

  constructor(path: string, manifest: unknown) {
    this.config = Manifest.parse(manifest)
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
        CREATE TABLE IF NOT EXISTS feishu_deferred (
          chatId TEXT NOT NULL, messageId TEXT NOT NULL, rootId TEXT, parentId TEXT, threadId TEXT, at TEXT NOT NULL,
          payload TEXT NOT NULL, received INTEGER NOT NULL, PRIMARY KEY(chatId,messageId)
        );
        CREATE INDEX IF NOT EXISTS feishu_deferred_root ON feishu_deferred(chatId,rootId);
        CREATE INDEX IF NOT EXISTS feishu_deferred_parent ON feishu_deferred(chatId,parentId);
        CREATE INDEX IF NOT EXISTS feishu_deferred_thread ON feishu_deferred(chatId,threadId)`)
    } catch (error) { this.db.close(); throw error }
  }

  /** Called by the primary ingress for live delivery and history recovery. Independent topic roots are never merged. */
  route(trigger: Trigger): void {
    const { chatId, since, projects } = this.config
    if (trigger.source !== 'feishu' || trigger.meta.chatId !== chatId || trigger.meta.direct !== false || !trigger.human
      || !id(trigger.meta.messageId) || trigger.id !== feishuTriggerId(String(trigger.meta.messageId))
      || !(Date.parse(trigger.at) >= Date.parse(since)) || !projects.some(p => p.allowedUsers.includes(trigger.actor.id))) return
    this.db.exec('BEGIN IMMEDIATE')
    try {
      // A reply can arrive before its root via WebSocket. Keep unresolved replies briefly for recovery, then forget them.
      this.db.prepare('DELETE FROM feishu_deferred WHERE received < ?').run(Date.now() - 86_400_000)
      const queue = [trigger]
      const seen = new Set<string>()
      for (let i = 0; i < queue.length; i++) {
        const event = queue[i]!
        if (seen.has(event.id)) continue
        seen.add(event.id)
        const routed = this.record(event)
        if (!routed) continue
        // The root is inserted into the inbox before newly-resolved children, including after a process restart.
        const waiting = this.db.prepare(`SELECT payload FROM feishu_deferred WHERE chatId=? AND
          (rootId=? OR parentId=? OR threadId=?) ORDER BY at,messageId`).all(chatId, routed.root, String(event.meta.messageId), routed.thread ?? null)
        for (const row of waiting) queue.push(JSON.parse(String(row.payload)))
      }
      this.db.exec('COMMIT')
    } catch (error) { this.db.exec('ROLLBACK'); throw error }
  }

  private record(trigger: Trigger): { root: string | null; thread?: string } | undefined {
    const { chatId, projects } = this.config
    const message = String(trigger.meta.messageId), root = id(trigger.meta.rootId), parent = id(trigger.meta.parentId)
    const thread = id(trigger.meta.threadId) ?? this.deferredThread(chatId, message)
    const known = this.db.prepare(`SELECT rootId FROM feishu_message WHERE chatId=? AND messageId IN (?,?,?)
      UNION SELECT rootId FROM feishu_topic_alias WHERE chatId=? AND threadId=?`).all(chatId, message, root ?? null, parent ?? null, chatId, thread ?? null)
    // Conflicting native IDs never change ownership or introduce a second binding.
    if (known.length > 1 || (root && known[0] && root !== known[0].rootId)) return
    let canonical = known[0] ? String(known[0].rootId) : undefined
    if (!canonical) {
      const reply = Boolean((root && root !== message) || (parent && parent !== message))
      const project = !reply && trigger.addressed === 'mention' && explicitProject(trigger.text, projects)
      // A new native thread ID alone does not tell whether this is its original message or a reply.
      // Wait for Feishu to identify the actual root even when this message explicitly names another project.
      if (reply || (thread && root !== message)) {
        this.db.prepare(`INSERT INTO feishu_deferred(chatId,messageId,rootId,parentId,threadId,at,payload,received)
          VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(chatId,messageId) DO UPDATE SET
            rootId=COALESCE(feishu_deferred.rootId,excluded.rootId), parentId=COALESCE(feishu_deferred.parentId,excluded.parentId),
            threadId=COALESCE(feishu_deferred.threadId,excluded.threadId),
            payload=CASE WHEN feishu_deferred.rootId IS NULL AND excluded.rootId IS NOT NULL THEN excluded.payload ELSE feishu_deferred.payload END`)
          .run(chatId, message, root ?? null, parent ?? null, thread ?? null, trigger.at, JSON.stringify(trigger), Date.now())
        return
      }
      if (!project || !project.allowedUsers.includes(trigger.actor.id)) return
      canonical = message
      this.db.prepare('INSERT INTO feishu_topic(chatId,rootId,repository) VALUES (?,?,?)').run(chatId, canonical, project.repository)
    }
    const owner = this.db.prepare('SELECT repository FROM feishu_topic WHERE chatId=? AND rootId=?').get(chatId, canonical)
    const project = projects.find(p => p.repository.toLowerCase() === String(owner?.repository).toLowerCase())
    this.db.prepare('DELETE FROM feishu_deferred WHERE chatId=? AND messageId=?').run(chatId, message)
    if (!project?.allowedUsers.includes(trigger.actor.id)) return
    const addedThread = thread && this.db.prepare('INSERT OR IGNORE INTO feishu_topic_alias(chatId,threadId,rootId) VALUES (?,?,?)').run(chatId, thread, canonical).changes
    const normalized: Trigger = {
      ...trigger, ticketTopicRoot: feishuTriggerId(canonical), threads: [{ source: 'feishu', id: feishuThreadId(chatId, canonical, message) }],
      meta: { ...trigger.meta, sharedFeishuRoot: canonical, ...(thread ? { threadId: thread } : {}), ...(message !== canonical ? { rootId: canonical } : {}) },
    }
    this.db.prepare(`INSERT INTO feishu_message(chatId,messageId,triggerId,rootId,payload) VALUES (?,?,?,?,?)
      ON CONFLICT(chatId,messageId) DO NOTHING`).run(chatId, message, trigger.id, canonical, JSON.stringify(normalized))
    return { root: message === canonical ? canonical : null, thread: addedThread ? thread : undefined }
  }

  pending(repository: string, limit = 32): Trigger[] {
    if (!this.config.projects.some(p => p.repository.toLowerCase() === repository.toLowerCase())) return []
    return this.db.prepare(`SELECT m.payload FROM feishu_message m JOIN feishu_topic t USING(chatId,rootId)
      WHERE m.chatId=? AND t.repository=? AND m.payload IS NOT NULL ORDER BY m.seq LIMIT ?`)
      .all(this.config.chatId, repository, limit).map(row => JSON.parse(String(row.payload)))
  }

  /** Clear the body only after local intake commits; the receipt remains for replay deduplication and ownership checks. */
  ack(repository: string, triggerId: string): void {
    this.db.prepare(`UPDATE feishu_message SET payload=NULL WHERE chatId=? AND triggerId=?
      AND rootId IN (SELECT rootId FROM feishu_topic WHERE chatId=? AND repository=?)`).run(this.config.chatId, triggerId, this.config.chatId, repository)
  }

  owns(repository: string, chatId: string, messageId: string): boolean {
    return chatId === this.config.chatId && this.config.projects.some(p => p.repository.toLowerCase() === repository.toLowerCase())
      && !!this.db.prepare(`SELECT 1 FROM feishu_message m JOIN feishu_topic t USING(chatId,rootId)
      WHERE m.chatId=? AND m.messageId=? AND t.repository=?`).get(chatId, messageId, repository)
  }

  hasTopic(chatId: string, threadId: string): boolean {
    return chatId === this.config.chatId && !!this.db.prepare('SELECT 1 FROM feishu_topic_alias WHERE chatId=? AND threadId=?').get(chatId, threadId)
  }

  deferredThread(chatId: string, messageId: string): string | undefined {
    if (chatId !== this.config.chatId) return
    return id(this.db.prepare('SELECT threadId FROM feishu_deferred WHERE chatId=? AND messageId=?').get(chatId, messageId)?.threadId)
  }

  close(): void { this.db.close() }
}
