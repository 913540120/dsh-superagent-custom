/** Type-only management API contract between the web panel and host routes, imported by the panel without bundling host code. */
import type { ModelCatalog } from '@deepseek-ai/dsh-api-session-controller/types'
import type { PromptConfig, Prompts } from './prompts.ts'
import type { PromptsView, StateView, TicketPageView } from './http.ts'
import type { HistoryView } from './settings-history.ts'
import type { OverviewView } from './views/overview.ts'
import type { SettingsView } from './views/settings.ts'
import type { SourceStatusView } from './views/sources.ts'
import type { DecisionListView, SearchView, ThreadDetailView, ThreadListView } from './views/threads.ts'
import type { TicketListView } from './views/tickets.ts'

export const TICKET_FILTERS = ['open', 'person', 'working', 'idle', 'ended'] as const
export const THREAD_FILTERS = ['subscribed', 'evaluating', 'recent', 'all'] as const
export type TicketFilter = typeof TICKET_FILTERS[number]
export type ThreadFilter = typeof THREAD_FILTERS[number]
interface Paged { offset?: number; limit?: number }
/** Whether a context update was already injected into the main Session or is still pending delivery. */
type Delivery = 'injected' | 'pending'

export interface ProjectChat { chatId: string; chatName: string }
export interface ProjectUser { id: string; name?: string }
export interface SharedProjectProfile {
  chatId: string
  description: string
  signals: string[]
  allowedUsers: string[]
}
export interface Project {
  repository: string
  repositoryId: string
  chatId: string | null
  chatName: string | null
  routingRevision?: string
  reservedChat?: ProjectChat
  availableUsers?: ProjectUser[]
  shared?: (SharedProjectProfile & { effectiveUsers: string[]; status?: 'active' | 'pending' | 'blocked'; reason?: string }) | null
  runtime?: { status: 'online' | 'offline' | 'starting' | 'failed'; port: number | null; primary: boolean; paused: boolean | null; error?: string }
}
export interface ProjectOperation { id: string; repository: string; status: 'running' | 'succeeded' | 'failed'; error?: string }
export interface ProjectReceipt {
  messageId: string
  status: 'pending' | 'processed' | 'rejected'
  rejection: 'shared_allowlist' | 'project_allowlist' | null
  text: string | null
  ticketId: string | null
}
export interface ProjectList {
  mode?: 'parallel'
  current: string | null
  projects: Project[]
  operation: ProjectOperation | null
  globalWorkers?: { limit: number; running: number; queued: number
    memory?: { limitPercent: number; usedPercent: number | null; blocked: boolean } }
  sharedFeishu?: ProjectChat & { repositories: string[]; allowedUsers?: ProjectUser[] }
}
export interface ProjectWorkspace {
  id: string
  path: string
  title: string
  sessions: { ticketId: string; sessionId: string; title: string }[]
}
export const PROJECT_SOURCE_FIELDS: Readonly<Record<string, readonly string[]>> = {
  github: ['repository', 'cli'], feishu: ['cli', 'chats', 'directMessages', 'otherChats'],
}

export interface Api {
  'GET projects': { response: ProjectList }
  'GET projects/chats': { response: { chats: ProjectChat[] } }
  'GET projects/:id/receipts': { response: { receipts: ProjectReceipt[] } }
  'POST projects/register': { body: { repository: string; chatId: string }; response: { project: Project } }
  'POST projects/configure': { body: { repository: string; chatId: string | null; shared: SharedProjectProfile | null; revision: string | null }; response: { project: Project } }
  'POST projects/switch': { body: { repository: string }; response: { operation: ProjectOperation } }
  'POST projects/enable': { body: { repository: string }; response: { operation: ProjectOperation } }
  'GET project-workspaces': { query?: Paged; response: { items: ProjectWorkspace[]; next_offset: number | null } }
  'GET sessions/:id/history': { query?: { before?: number }; response: {
    entries: { index: number; role: string; text: string }[]; before: number | null } }
  'GET state': { response: StateView }
  'GET overview': { response: OverviewView }
  'GET search': { query: { q: string }; response: SearchView }
  'GET sources': { response: SourceStatusView[] }
  'GET settings': { response: SettingsView }
  'POST sources/:id/labels': { response: { added: string[] } }
  'GET threads': { query?: Paged & { filter?: ThreadFilter }; response: ThreadListView }
  'GET threads/:key': { query?: { limit?: number; before?: string; around?: string }; response: ThreadDetailView }
  'POST threads/:key/unsubscribe': { response: { removed: boolean; thread: string; context_delivery: Delivery } }
  'POST triggers/:id/requeue': { response: { queued: boolean } }
  'GET decisions': { query?: Paged & { kind?: string; window?: '24h' }; response: DecisionListView }
  'POST decisions/:id/dismiss': { response: { dismissed: true } }
  'GET tickets': { query?: Paged & { state?: TicketFilter }; response: TicketListView }
  'GET tickets/:id': { response: TicketPageView }
  'POST tickets/:id/retry': { response: { retried: true } }
  'POST tickets/:id/stop': { response: { stopped: true } }
  'POST executor/pause': { body: { paused: boolean }; response: { paused: boolean } }
  'PUT settings/:block': { body: { value: unknown; revision: number }; response: { revision: number; restarting: boolean } }
  'GET policy/history': { response: HistoryView }
  'POST policy-sync/:id': { response: { policy: unknown } }
  'POST setup/check': { response: { restarting: true } }
  'GET models': { response: ModelCatalog }
  'GET prompts': { query?: { revision?: number; offset?: number }; response: PromptsView }
  'PUT prompts': { body: { config: PromptConfig; baseRevision: number }; response: { revision: number; context_delivery: Delivery } }
  'POST prompts/preview': { body: PromptConfig; response: ReturnType<Prompts['preview']> }
}
type Path<K> = K extends `${string} ${infer P}` ? P : never
type Params<P> = P extends `${string}:${infer Name}/${infer Rest}` ? Record<Name, string> & Params<Rest>
  : P extends `${string}:${infer Name}` ? Record<Name, string> : unknown
export type RouteParams<K extends keyof Api> = Params<Path<K>>
export type ApiRequest<K extends keyof Api> = RouteParams<K> & Omit<Api[K], 'response'>
export type ApiResponse<K extends keyof Api> = Api[K]['response']
