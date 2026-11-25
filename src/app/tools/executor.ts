/** Executor Session tools for reading ticket context, acknowledging requests, managing threads, handing back out-of-scope triggers, and reporting status. */
import { z } from 'zod'
import { liveTicket, type Assignment, type EngineForExecutor, type GitReportEvidence, type Ticket } from '../../core/index.ts'
import { readGitEvidence } from '../../infra/commands.ts'
import { hasHeadHistoryClaim, IM_WORDS, withoutWorkerHeadMetadata } from '../../infra/text.ts'
import { claimPull, readPull } from '../../sources/github-pull.ts'
import type { SourceContext } from '../../sources/host.ts'
import { readResource, type ResourceHost } from '../resources.ts'
import type { Store } from '../store.ts'
import { reportRelay, threadFollowedNotice } from '../notices.ts'
import type { Sessions } from '../sessions.ts'
import { AcknowledgementSchema, readTool, tool, type Tool } from './tool.ts'

export interface ExecutorToolsHost {
  readonly engine: Pick<EngineForExecutor, 'report' | 'reply' | 'markUnrelated' | 'handback' | 'followForContext'>
  readonly store: Pick<Store, 'tickets' | 'replyStatus' | 'atomic'>
  readonly sessions: Pick<Sessions, 'relay' | 'notify'>
  readonly resources: ResourceHost
  /** GitHub Source context whose pull-request rules govern claiming a reported PR. */
  readonly github: SourceContext
  sendReplies(): Promise<void>
}

/** Only the immediately preceding assignment's final report can establish its worktree HEAD. */
function comparePreviousHead(previous: Assignment | undefined, head: string | null,
  worktree: NonNullable<GitReportEvidence['worktree']>): NonNullable<GitReportEvidence['comparison']> {
  const report = previous?.report, prior = report?.gitEvidence
  const previousHead = prior?.head
  if (!head || previous?.state !== 'ended' || !previous.startedAt || !report || !prior || report.state === 'progress' || report.state === 'waiting'
    || typeof previousHead !== 'string' || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(previousHead) || previousHead.length !== head.length) {
    return { status: 'unavailable' }
  }
  // Before worktree identity was recorded, the host resolved gitEvidence in this ticket's fixed execution directory.
  if (prior.worktree !== undefined && (prior.worktree?.directory !== worktree.directory || prior.worktree.repository !== worktree.repository)) {
    return { status: 'unavailable' }
  }
  return { status: previousHead === head ? 'unchanged' : 'changed', previousHead }
}

export function executorTools(host: ExecutorToolsHost, ticket: Ticket): Tool[] {
  const ticketId = ticket.id
  return [
    readTool('Read one page of a resource of this ticket that the resource parameter lists. Follow next_offset, and next_resource where a page names one.',
      true, (resource, offset, limit, signal) => readResource(host.resources, resource, offset, limit, ticketId, signal)),
    tool({
      name: 'orchestrator_ack',
      description: 'Acknowledge one original human request before substantial work, as the replies section says; it posts as a reply to that message.',
      schema: z.object({
        trigger_id: z.string(),
        text: AcknowledgementSchema.describe(`At most ${IM_WORDS} words; Markdown is supported.`),
      }).strict(),
      execute: async args => {
        const reply = host.engine.reply({ purpose: 'acknowledgement', ticketId, triggerId: args.trigger_id, text: args.text })
        if (reply.status !== 'sent') await host.sendReplies()
        return { trigger_id: args.trigger_id, acknowledgement: host.store.replyStatus(reply.id)!, reused: reply.reused }
      },
    }),
    tool({
      name: 'orchestrator_thread_unrelated',
      description: 'Stop following an attached thread that is not about this ticket, as the work section says; its own threads cannot be dropped.',
      schema: z.object({
        thread: z.string().min(1).describe('The thread key, which trigger/<id> of one of its messages shows as thread, such as feishu:<chat>:<root> or github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('One sentence on why the thread is not about this ticket.'),
      }).strict(),
      execute: async args => { host.engine.markUnrelated(ticketId, args.thread, args.reason); return { removed: true, thread: args.thread } },
    }),
    tool({
      name: 'orchestrator_thread_follow',
      description: 'Follow a related thread, such as an Issue or another PR, for context only.',
      schema: z.object({
        thread: z.string().describe('Thread key, such as github:<number>.'),
        reason: z.string().trim().min(1).max(300).describe('How it relates, in one sentence.'),
      }).strict(),
      execute: async args => host.store.atomic(() => {
        const at = args.thread.indexOf(':')
        if (at < 1 || at === args.thread.length - 1) throw new Error('A thread key is <source>:<id>, such as github:<number>')
        const followed = host.engine.followForContext(ticketId, { source: args.thread.slice(0, at), id: args.thread.slice(at + 1) })
        if (followed) host.sessions.notify(...threadFollowedNotice(ticketId, args.thread, args.reason))
        return { followed, thread: args.thread }
      }),
    }),
    tool({
      name: 'orchestrator_trigger_handback',
      description: 'Hand back a message that asks for work beyond this ticket or for another one, for a fresh assessment; once per message. queued is false while another ticket still decides it, and for a message that was never this ticket\'s to decide, such as a bot\'s, which is assessed without it.',
      schema: z.object({
        trigger_id: z.string().min(1),
        reason: z.string().trim().min(1).max(300).describe('One sentence on what it asks for beyond this ticket.'),
      }).strict(),
      execute: async args => ({ trigger_id: args.trigger_id, queued: host.engine.handback(ticketId, args.trigger_id, args.reason) }),
    }),
    tool({
      name: 'orchestrator_report',
      description: 'Report ready for a fulfilled request, including a verified read-only answer. Use dropped for abandoned work.',
      schema: z.object({
        state: z.enum(['progress', 'ready', 'blocked', 'failed', 'dropped']),
        summary: z.string().min(1),
        git_evidence: z.object({
          file: z.string().min(1).max(4096).optional().describe('Repository-relative file path.'),
        }).strict().optional().describe('Have the host attach Git HEAD and, for a file, its last modifying commit.'),
        human_action: z.string().trim().min(1).max(1000).nullish().describe('One concrete question for a person, also with state=progress; omit to keep the pending one, null to clear it.'),
        question_for_trigger_id: z.string().optional().describe('With human_action: the human message that raised the question, which is asked where that person wrote.'),
        pr_number: z.number().int().positive().nullish().describe(`The ticket's PR: its source PR, or one by ${host.github.deployment.github.login} from a branch named after this ticket (DSH_SUPERAGENT_NAME).`),
        reply_to_trigger_id: z.string().optional().describe('The explicit human question this report answers; never for ordinary progress.'),
        drop_reason: z.string().trim().min(1).max(1000).optional().describe('Why the work was abandoned. Required when dropped with a reply.'),
      }).strict(),
      execute: async (args, signal) => {
        const current = host.store.tickets.get(ticketId)
        if (!current || !liveTicket(current)) throw new Error('Ticket ended (PR was closed or work finished); do not resume it')
        if (args.state === 'dropped' && args.reply_to_trigger_id && !args.drop_reason) {
          throw new Error('If the verified answer fulfills the request, report ready. To explain why work was abandoned, report dropped with drop_reason.')
        }
        if (args.drop_reason && args.state !== 'dropped') throw new Error('drop_reason belongs to a dropped report')
        const summary = args.git_evidence ? withoutWorkerHeadMetadata(args.summary) : args.summary
        if (hasHeadHistoryClaim(summary) || (args.drop_reason && hasHeadHistoryClaim(args.drop_reason))) {
          throw new Error('Remove the HEAD history claim from your prose. Keep the task findings and pass git_evidence ({} for HEAD alone). The host supplies the verified comparison.')
        }
        const assignmentId = current.assignments.at(-1)?.id
        const worktree = { repository: host.github.deployment.repository, directory: current.execution?.directory ?? '' }
        const evidence = args.git_evidence
          ? await readGitEvidence(host.github.commands.withSignal(signal), worktree.directory, args.git_evidence.file)
          : undefined
        const lines = summary ? [summary] : []
        if (args.drop_reason) lines.push('Drop reason: ' + args.drop_reason)
        const pull = args.pr_number != null ? await readPull(host.github, args.pr_number, signal) : undefined
        // Claim the PR, record the report, and queue the relay atomically so a rejected PR claim or invalid report leaves no partial state, and a recorded report always reaches the main Session.
        return host.store.atomic(() => {
          if (evidence) {
            const latest = host.store.tickets.get(ticketId)
            if (!latest || latest.assignments.at(-1)?.id !== assignmentId || latest.execution?.directory !== worktree.directory
              || host.github.deployment.repository !== worktree.repository) {
              throw new Error('The assignment or worktree changed while reading Git evidence. Submit a fresh report on the current assignment.')
            }
            const comparison = comparePreviousHead(latest.assignments.at(-2), evidence.head, worktree)
            evidence.worktree = worktree
            evidence.comparison = comparison
            lines.push('Git HEAD: ' + (evidence.head ?? 'no commit at this worktree'))
            if (evidence.file) lines.push(`File last commit (${evidence.file.path}): ${evidence.file.lastCommit ?? 'no committed file at this HEAD'}`)
            lines.push('Git HEAD comparison: ' + (comparison.status === 'changed'
              ? `changed (${comparison.previousHead} -> ${evidence.head})` : comparison.status))
          }
          const refused = pull && claimPull(host.github, ticketId, pull)
          if (refused) throw new Error(refused)
          const report = { state: args.state, summary: lines.join('\n'), ...(evidence && { gitEvidence: evidence }),
            ...(args.human_action !== undefined ? { question: args.human_action } : {}),
            ...(args.question_for_trigger_id ? { askedBy: args.question_for_trigger_id } : {}),
            ...(args.reply_to_trigger_id ? { answers: args.reply_to_trigger_id } : {}) }
          const updated = host.engine.report(ticketId, report)
          const relay = reportRelay(updated, report)
          if (relay) host.sessions.relay(relay.id, relay.text)
          const notification = relay ? 'orchestrator' : 'internal_only'
          return { reported: true, notification, ...(updated.attention ? { attention: updated.attention } : {}) }
        })
      },
    }),
  ]
}
