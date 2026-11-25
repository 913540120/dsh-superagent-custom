import { statSync } from 'node:fs'
import { DatabaseSync, type StatementSync } from 'node:sqlite'
import { z } from 'zod'
import type { FeishuConfig } from './feishu.ts'

const user = z.string().regex(/^ou_[A-Za-z0-9]+$/)
const slug = z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/)
const timestamp = z.iso.datetime({ offset: true })
const chat = z.string().regex(/^oc_[A-Za-z0-9]+$/)
const intent = z.object({ description: z.string().trim().min(1).max(800),
  signals: z.array(z.string().trim().min(2).max(100)).min(1).max(32) }).strict()
const Project = z.object({ repository: slug, allowedUsers: z.array(user), intent: intent.optional(),
  sharedSince: timestamp.optional(), userSince: z.record(user, timestamp).optional() }).strict()
export const Manifest = z.object({
  chatId: chat, chatName: z.string().optional(), since: timestamp, intentSince: timestamp.optional(), projects: z.array(Project).min(1),
}).strict().refine(m => new Set(m.projects.map(p => p.repository.toLowerCase())).size === m.projects.length, 'Duplicate project')
export type SharedFeishuConfig = z.infer<typeof Manifest>
export type ProjectEntry = z.infer<typeof Project>
export type DedicatedBinding = { chatId: string | null; since: string | null }

export function allowedAt(project: ProjectEntry | undefined, sender: string, at: number): boolean {
  return !!project && project.allowedUsers.includes(sender) && (!project.sharedSince || at >= Date.parse(project.sharedSince))
    && (!project.userSince || (sender in project.userSince && at >= Date.parse(project.userSince[sender]!)))
}

export function dedicatedConfig(config: FeishuConfig, binding?: DedicatedBinding): FeishuConfig {
  if (!binding) return config
  const known = config.chats.find(chat => chat.chatId === binding.chatId)
  return { ...config, chats: binding.chatId ? [known ?? { chatId: binding.chatId, listen: 'mentions' }] : [],
    directMessages: false, otherChats: 'none' }
}

/** A committed controller transaction updates membership, project profiles and admission dates together. */
export class FeishuProjectRegistry {
  private db?: DatabaseSync
  private versionQuery?: StatementSync
  private loadedVersion?: number
  private sawTable = false
  private config: SharedFeishuConfig
  private dedicated = new Map<string, DedicatedBinding>()
  private revisions = new Map<string, string>()

  constructor(private readonly path: string | undefined, private readonly baseline: SharedFeishuConfig) {
    this.config = baseline
  }

  read() {
    if (this.path && !this.db && statSync(this.path, { throwIfNoEntry: false })) {
      this.db = new DatabaseSync(this.path, { readOnly: true })
      this.db.exec('PRAGMA busy_timeout=2000')
      this.versionQuery = this.db.prepare('PRAGMA data_version')
    }
    if (this.db) {
      const version = Number(this.versionQuery!.get()!.data_version)
      if (version !== this.loadedVersion) {
        const present = this.db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='projectRouting'").get()
        if (present) {
          this.sawTable = true
          this.update(this.db)
        } else if (this.sawTable) throw new Error('Managed project routing table is missing')
        this.loadedVersion = version
      }
    }
    return { config: this.config, dedicated: this.dedicated, revisions: this.revisions }
  }

  private update(db: DatabaseSync) {
    const projects = new Map(this.baseline.projects.map(p => [p.repository.toLowerCase(), p]))
    const dedicated = new Map<string, DedicatedBinding>()
    const revisions = new Map<string, string>()
    for (const row of db.prepare(`SELECT repository, sharedChatId, description, signals, allowedUsers, dedicatedChatId,
      sharedSince, userSince, dedicatedSince, revision FROM projectRouting ORDER BY repository`).iterate()) {
      const repository = slug.parse(row.repository), key = repository.toLowerCase()
      revisions.set(key, z.string().min(1).max(128).parse(row.revision))
      dedicated.set(key, { chatId: chat.nullable().parse(row.dedicatedChatId), since: timestamp.nullable().parse(row.dedicatedSince) })
      projects.delete(key)
      if (row.sharedChatId === null) continue
      if (row.sharedChatId !== this.baseline.chatId) throw new Error('Managed shared chat does not match the deployment')
      const project = Project.parse({ repository, allowedUsers: JSON.parse(String(row.allowedUsers)),
        intent: { description: row.description, signals: JSON.parse(String(row.signals)) },
        sharedSince: timestamp.parse(row.sharedSince), userSince: JSON.parse(String(row.userSince)) })
      projects.set(key, project)
    }
    this.config = { ...this.baseline, projects: [...projects.values()] }
    this.dedicated = dedicated
    this.revisions = revisions
  }

  close() { this.db?.close() }
}
