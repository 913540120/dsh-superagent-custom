/** Feishu background loops: live event stream consumer, chat/topic history backfill, chat name refresh, and subscribed thread polling. */
import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { threadKey, type Thread, type Trigger } from '../core/index.ts'
import { feishuChatLink, replyInFeishuThread } from './feishu-channel.ts'
import type { FeishuBot } from '../deployment.ts'
import { validItems, type Commands, type Tally } from '../infra/commands.ts'
import { DeletedFeishuSource, nativeTopicRoot, readFeishu, sourceOf, type FeishuRef } from './feishu-read.ts'
import { feishuRef, feishuTime, feishuTrigger, feishuTriggerId, HistoricalMessageSchema, historyEvent, HistoryPageSchema, SOURCE, topicEvent }
  from './feishu-trigger.ts'
import { health, type SourceContext } from './host.ts'
import { KV } from '../kv.ts'
import { cursorAt, POLL_HORIZON_MS, polled, pollThreads as pollEach } from './poll.ts'
import type { FeishuConfig } from './feishu.ts'
import { projectChatAllowed } from './feishu-project.ts'
import { allowedAt, dedicatedConfig } from './feishu-project-registry.ts'
import type { SharedFeishuRouting } from './feishu-routing.ts'
import { classifyProjectIntent, type IntentAdvisor } from './feishu-project-intent.ts'
import { IM_WORDS, wordCount } from '../infra/text.ts'

export async function runFeishu(ctx: SourceContext, signal: AbortSignal, routing?: SharedFeishuRouting, advisor?: IntentAdvisor): Promise<void> {
  const satellite = process.env.DSH_SUPERAGENT_FEISHU_INGRESS === 'off'
  if (satellite && !routing) {
    const paused = health('paused', 'feishuIngressOff')
    ctx.report('feishu', paused)
    ctx.report('history', paused)
    return
  }
  const loops: Promise<void>[] = []
  if (!satellite) loops.push(watch(ctx, signal, routing), chatNamesLoop(ctx, signal))
  if (!satellite && routing?.group.intentSince) loops.push(resolveSharedLoop(ctx, routing, signal, advisor))
  loops.push(backfillLoop(ctx, signal, routing, satellite))
  if (routing) loops.push(deliverShared(ctx, routing, satellite, signal))
  await Promise.allSettled(loops)
}
/** Resolving durable roots off the WebSocket chain lets explicit tasks and bound follow-ups proceed while the model is busy. */
async function resolveSharedLoop(ctx: SourceContext, routing: SharedFeishuRouting, signal: AbortSignal, advisor?: IntentAdvisor): Promise<void> {
  await ctx.ready
  if (!available(ctx)) return
  while (!signal.aborted) {
    try {
      if (enabled(ctx)) await advanceSharedIntents(ctx, routing, signal, advisor)
    } catch (error) {
      if (!signal.aborted) ctx.report('feishu', { state: 'error', detail: String(error) })
    }
    await delay(1000, undefined, { signal }).catch(() => {})
  }
}
/** Each root has a single persisted decision; a failed send backs off independently of other roots. */
export async function advanceSharedIntents(ctx: SourceContext, routing: SharedFeishuRouting, signal: AbortSignal, advisor?: IntentAdvisor): Promise<void> {
  const active = () => !signal.aborted && !!enabled(ctx)
  if (!active()) return
  await Promise.all(routing.pendingIntents(2).map(async ({ rootId, text, projects }) => {
    const decision = await classifyProjectIntent(text, projects, advisor, signal, ctx.deployment.feishu?.name)
    if (!active()) return
    if (decision.method === 'clarify') routing.resolveIntent(rootId, null)
    else routing.resolveIntent(rootId, decision.repository, decision.method)
  }))
  const commands = ctx.commands.withSignal(signal)
  const errors: string[] = []
  for (const question of routing.pendingQuestions()) {
    if (!active()) return
    const prompt = choicePrompt(question.repositories)
    try {
      const attempt = routing.beginQuestion(question.rootId)
      if (!attempt) continue
      // The platform's idempotency keys expire after an hour. After an interrupted send, look for the original native reply.
      const previous = attempt === 'reconcile' ? await findChoicePrompt(commands, bot(ctx), routing.group.chatId, question.rootId, signal) : undefined
      if (!active()) return
      const result = previous ?? await replyInFeishuThread(commands, question.rootId, prompt, question.key, '--text')
      if (result.state === 'gone') routing.discardQuestion(question.rootId)
      else routing.ackQuestion(question.rootId, result.messageId, result.threadId)
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof DeletedFeishuSource) { routing.discardQuestion(question.rootId); continue }
      routing.retryQuestion(question.rootId)
      errors.push(question.rootId + ': ' + String(error))
    }
  }
  if (errors.length) throw new Error(errors.join('\n'))
}
const choicePrefix = '这项任务要交给哪个项目？请在本话题回复一个仓库名。'
const CHOICE_TOPICS_PER_ROUND = 8
function choicePrompt(repositories: string[]) {
  const full = choicePrefix + '可选项目有 ' + repositories.join('、') + '。'
  return wordCount(full) <= IM_WORDS ? full : choicePrefix
}
async function findChoicePrompt(commands: Commands, identity: FeishuBot, chatId: string, rootId: string, signal: AbortSignal) {
  const ref = { chatId, messageId: rootId, triggerId: feishuTriggerId(rootId), sharedRoot: rootId }
  const pages = new Set<string>()
  let resource: string | null = 'feishu/' + ref.triggerId + '/thread'
  while (resource) {
    signal.throwIfAborted()
    if (pages.has(resource)) throw new Error('Feishu choice pagination did not advance')
    pages.add(resource)
    const page = await readFeishu(commands, ref, resource, 50)
    if (!('messages' in page) || page.skipped) throw new Error('Feishu choice history is incomplete')
    const found = page.messages.find(message => !message.deleted && message.sender.sender_type !== 'user'
      && [message.sender.id, message.sender.open_bot_id].some(id => id && (id === identity.botId || id === identity.appId))
      && message.content?.startsWith(choicePrefix))
    if (found) return { state: 'sent' as const, messageId: found.message_id, threadId: page.thread_id }
    resource = page.next_resource
  }
}
const enabled = (ctx: SourceContext, routing?: SharedFeishuRouting): FeishuConfig | undefined => {
  const config = ctx.config<FeishuConfig>(SOURCE)
  return config && routing ? dedicatedConfig(config, routing.dedicated(ctx.deployment.repository)) : config
}
const bot = (ctx: SourceContext): FeishuBot => {
  const resolved = ctx.deployment.feishu
  if (!resolved) throw new Error('The Feishu Source has no working bot CLI')
  return resolved
}
type DeliveryRejection = 'project_allowlist' | 'shared_allowlist'
async function receive(ctx: SourceContext, trigger: Trigger, config = enabled(ctx), live = false, routing?: SharedFeishuRouting): Promise<DeliveryRejection | void> {
  if (!config) return
  if (routing && trigger.meta.chatId === routing.group.chatId) {
    const repository = ctx.deployment.repository
    const project = routing.config.projects.find(p => p.repository.toLowerCase() === repository.toLowerCase())
    if (!trigger.human || !allowedAt(project, trigger.actor.id, Date.parse(trigger.at))
      || !routing.owns(repository, routing.group.chatId, String(trigger.meta.messageId))) return 'shared_allowlist'
    if (!ctx.allowedUser(trigger.actor.id)) return 'project_allowlist'
  } else if (!projectChatAllowed(config, trigger.meta.chatId, trigger.meta.direct)) return
  else if (routing) {
    const since = routing.dedicated(ctx.deployment.repository)?.since
    if (since && Date.parse(trigger.at) < Date.parse(since)) return
  }
  const chatId = String(trigger.meta.chatId ?? '')
  if (live && chatId) {
    const chats = ctx.state.get(KV.feishu.chats) ?? {}
    chats[chatId] = trigger.meta.direct === true
    ctx.state.set(KV.feishu.chats, chats)
  }
  await ctx.receive(trigger)
  if (!chatId) return
  const name = ctx.state.get(KV.sources.labels(SOURCE))?.[chatId] ?? chatId
  const chat = trigger.meta.direct === true ? { value: { zh: '私聊', en: 'Direct message' } } : { value: name }
  for (const ref of trigger.threads) ctx.threads.describe(threadKey(ref), { url: chatLink(ctx, chatId), facts: { chat } })
}
/** Acknowledge durable ingress only after this project's normal intake commits. Retried deliveries use stable trigger IDs. */
async function deliverShared(ctx: SourceContext, routing: SharedFeishuRouting, satellite: boolean, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!available(ctx)) return
  const repository = ctx.deployment.repository
  while (!signal.aborted) {
    try {
      if (enabled(ctx)) {
        routing.confirmLoaded(repository, !satellite)
        for (const trigger of routing.pending(repository)) {
          const config = enabled(ctx)
          if (signal.aborted || !config) break
          const rejection = await receive(ctx, trigger, config, false, routing)
          routing.ack(repository, trigger.id, rejection || undefined)
        }
        if (satellite) {
          const member = routing.config.projects.some(p => p.repository.toLowerCase() === repository.toLowerCase())
          ctx.report('feishu', member || routing.dedicated(repository)?.chatId ? { state: 'ready', detail: 'Receiving configured project chats' } : health('paused', 'feishuIngressOff'))
        }
      } else if (satellite) ctx.report('feishu', health('paused', 'sourceOff'))
    } catch (error) {
      if (!signal.aborted) ctx.report('feishu', { state: 'error', detail: String(error) })
    }
    await delay(1000, undefined, { signal }).catch(() => {})
  }
}
const chatLink = (ctx: SourceContext, chatId: string): string => feishuChatLink(ctx.deployment.feishu?.brand ?? 'feishu', chatId)
function available(ctx: SourceContext): boolean {
  if (ctx.configured() && ctx.deployment.feishu) return true
  const waiting = health('paused', ctx.configured() ? 'feishuCliUnset' : 'setupPending')
  ctx.report('feishu', ctx.problem ? { state: 'paused', detail: ctx.problem.detail } : waiting)
  return false
}

/** Runs the live event consumer only while the Source is enabled; disabling it stops the consumer within five seconds. */
async function watch(ctx: SourceContext, signal: AbortSignal, routing?: SharedFeishuRouting): Promise<void> {
  await ctx.ready
  // Setup restarts dsh-superagent once it resolves the bot; until then nothing runs.
  if (!available(ctx)) return
  let retry: number | undefined
  while (!signal.aborted) {
    if (!enabled(ctx)) {
      ctx.report('feishu', health('paused', 'sourceOff'))
      await delay(5000, undefined, { signal }).catch(() => {})
      continue
    }
    const running = new AbortController()
    const check = setInterval(() => { if (!enabled(ctx)) running.abort() }, 5000)
    const stop = () => running.abort()
    signal.addEventListener('abort', stop, { once: true })
    const began = Date.now()
    try { await consume(ctx, running.signal, routing) }
    catch (error) { if (!running.signal.aborted) ctx.report('feishu', { state: 'error', detail: String(error) }) }
    finally { clearInterval(check); signal.removeEventListener('abort', stop) }
    if (running.signal.aborted) continue
    retry = consumerRetry(retry, Date.now() - began)
    await delay(retry, undefined, { signal }).catch(() => {})
  }
}
/** Wait before restarting the event consumer: 1s after a run that stayed up for a minute, otherwise exponential backoff up to 60s. */
export const consumerRetry = (previous: number | undefined, ranMs: number): number =>
  previous === undefined || ranMs >= 60_000 ? 1000 : Math.min(previous * 2, 60_000)
async function consume(ctx: SourceContext, signal: AbortSignal, routing?: SharedFeishuRouting): Promise<void> {
  const child = spawn(bot(ctx).cli, ['event', 'consume', 'im.message.receive_v1', '--as', 'bot'],
    { stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1',
      LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' } })
  const stdout = createInterface({ input: child.stdout }); const stderr = createInterface({ input: child.stderr })
  let chain = Promise.resolve(); let diagnostic = ''; let ready = false
  const stop = (): void => { child.stdin.end(); child.kill('SIGTERM') }
  signal.addEventListener('abort', stop, { once: true })
  const timeout = setTimeout(() => { diagnostic = 'Feishu event consumer did not become ready within 45 seconds'; stop() }, 45_000)
  stderr.on('line', (line: string) => {
    diagnostic = line.slice(0, 4000)
    if (line.startsWith('[event] ready')) {
      ready = true; clearTimeout(timeout)
      ctx.report('feishu', { state: 'ready', detail: 'Listening for bot events', at: new Date().toISOString() })
    } else if (/WARN|drop|error/.test(line)) ctx.report('feishu', { state: 'error', detail: diagnostic })
  })
  stdout.on('line', (line: string) => {
    chain = chain.then(async () => {
      if (line.length > 1_048_576) throw new Error('Feishu event exceeds 1 MiB')
      const event = JSON.parse(line)
      const config = enabled(ctx, routing)
      if (!config) return
      const shared = routing && event?.chat_id === routing.group.chatId && event?.chat_type === 'group'
      if (!shared && !projectChatAllowed(config, event?.chat_id, event?.chat_type === 'p2p')) return
      const trigger = feishuTrigger(event, bot(ctx).botId, bot(ctx).appId)
      if (trigger && shared) await routeSharedEvent(ctx.commands.withSignal(signal), routing, trigger)
      else if (trigger) await receive(ctx, trigger, config, true, routing)
    }).catch(error => { ctx.report('feishu', { state: 'error', detail: String(error) }) })
  })
  try {
    await new Promise<void>((resolve, reject) => {
      child.once('error', reject)
      const exited = (code: number | null) => new Error(`Feishu event consumer exited (${code}, ready=${ready}): ${diagnostic}`)
      child.once('close', (code) => signal.aborted ? resolve() : reject(exited(code)))
    })
  } finally { clearTimeout(timeout); signal.removeEventListener('abort', stop); stdout.close(); stderr.close(); await chain }
}

/** A reply can arrive before its topic root. Persist it before retrieving native IDs; root-only history retries a failed lookup. */
export async function routeSharedEvent(commands: Commands, routing: SharedFeishuRouting, trigger: Trigger): Promise<void> {
  routing.route(trigger)
  const { chatId, rootId, parentId } = trigger.meta
  if (!trigger.human || chatId !== routing.group.chatId || rootId || parentId || Date.parse(trigger.at) < Date.parse(routing.group.since)
    || !routing.config.projects.some(project => allowedAt(project, trigger.actor.id, Date.parse(trigger.at)))) return
  const ref = feishuRef(trigger)
  if (!ref) return
  const threadId = trigger.meta.threadId || routing.deferredThread(ref.chatId, ref.messageId)
  if (typeof threadId !== 'string' || routing.hasTopic(ref.chatId, threadId)) return
  const native = await sourceOf(commands, ref)
  if (native.thread_id && native.thread_id !== threadId) throw new Error('Native Feishu message does not match the received thread')
  const root = native.root_id || await nativeTopicRoot(commands, ref.chatId, threadId)
  if (root === ref.messageId && native.parent_id && native.parent_id !== root) throw new Error('Native Feishu topic root has a conflicting parent')
  routing.route({ ...trigger, meta: { ...trigger.meta, rootId: root, threadId, ...(native.parent_id ? { parentId: native.parent_id } : {}) } })
}

/** Refreshes the map of joined chats (`chat_id -> name`); throws on failure so the previously stored list remains intact. */
export async function refreshChatNames(ctx: SourceContext, signal?: AbortSignal): Promise<Record<string, string>> {
  const commands = ctx.commands.withSignal(signal)
  const result = z.looseObject({ chats: z.array(z.looseObject({ chat_id: z.string(), name: z.string().nullish() })).optional() })
    .parse(await commands.lark(['im', '+chat-list', '--page-all', '--page-size', '100']))
  const config = enabled(ctx)
  const names = Object.fromEntries((result.chats ?? []).filter(chat => chat.name && projectChatAllowed(config, chat.chat_id, false))
    .map(chat => [chat.chat_id, chat.name!]))
  ctx.state.set(KV.sources.labels(SOURCE), names)
  return names
}
/** Rereads the chat list every minute independently of history backfill (whose rounds can take much longer), so newly joined chats appear within a minute. */
async function chatNamesLoop(ctx: SourceContext, signal: AbortSignal): Promise<void> {
  await ctx.ready
  if (!available(ctx)) return
  while (!signal.aborted) {
    if (enabled(ctx)) {
      try { await refreshChatNames(ctx, signal) }
      catch { /* Names are a display aid; the stored list stays until a later read succeeds. */ }
    }
    await delay(60_000, undefined, { signal }).catch(() => {})
  }
}
async function backfillLoop(ctx: SourceContext, signal: AbortSignal, routing?: SharedFeishuRouting, satellite = false): Promise<void> {
  await ctx.ready
  if (!available(ctx)) { ctx.report('history', health('paused', 'feishuBotMissing')); return }
  while (!signal.aborted) {
    try {
      const config = enabled(ctx, routing)
      if (!config) {
        ctx.report('history', health('paused', 'sourceOff'))
        await delay(60_000, undefined, { signal }).catch(() => {})
        continue
      }
      const seen = ctx.state.get(KV.feishu.chats) ?? {}
      const known = Object.entries(seen).filter(([, direct]) => direct && config.directMessages)
      const chats = { ...Object.fromEntries(config.chats.map(chat => [chat.chatId, false])), ...Object.fromEntries(known) }
      if (routing && !satellite) chats[routing.group.chatId] = false
      const binding = routing?.dedicated(ctx.deployment.repository)
      const sharedTopicsOnly = satellite && !binding?.chatId
      const errors: string[] = []
      const tally = { skipped: 0 }
      for (const [chatId, direct] of sharedTopicsOnly ? [] : Object.entries(chats)) {
        if (signal.aborted) break
        const shared = routing && chatId === routing.group.chatId
        if (!shared && !projectChatAllowed(enabled(ctx, routing), chatId, direct)) continue
        const started = new Date().toISOString()
        const cursorKey = KV.feishu.history(chatId)
        let since = ctx.state.get(cursorKey) ?? (shared ? routing.group.since : undefined)
        if (binding?.chatId === chatId && binding.since && (!since || Date.parse(since) < Date.parse(binding.since))) since = binding.since
        if (since === undefined) { ctx.state.set(cursorKey, started); continue }
        try {
          errors.push(...await backfillChat(ctx, chatId, direct, since, started, signal, tally, routing))
          if (!signal.aborted) ctx.state.set(cursorKey, cursorAt(started))
        } catch (error) { if (!signal.aborted) errors.push(`${chatId}: ${String(error)}`) }
      }
      await pollThreads(ctx, signal, tally, routing, sharedTopicsOnly)
      const skipped = tally.skipped ? `; ${tally.skipped} unreadable messages skipped` : ''
      if (!signal.aborted) ctx.report('history', errors.length
        ? { state: 'error', detail: errors.join('\n') }
        : { state: 'ready', detail: sharedTopicsOnly ? 'Shared Feishu topics recovered' : `Configured groups and known direct chats recovered${skipped}`, at: new Date().toISOString() })
    } catch (error) { if (!signal.aborted) ctx.report('history', { state: 'error', detail: String(error) }) }
    await delay(60_000, undefined, { signal }).catch(() => {})
  }
}
/**
 * Backfills chat messages and active topic replies between `since` and `until` before the caller advances the chat cursor.
 * Topics are stored as `{ id: lastSeenAt }`, and unsubscribed topics older than the polling horizon are pruned.
 */
export async function backfillChat(ctx: SourceContext, chatId: string, direct: boolean, since: string, until: string,
  signal: AbortSignal, tally: Tally = { skipped: 0 }, routing?: SharedFeishuRouting): Promise<string[]> {
  const shared = routing && chatId === routing.group.chatId && !direct
  if (!shared && !projectChatAllowed(enabled(ctx, routing), chatId, direct)) return []
  const commands = ctx.commands.withSignal(signal)
  const topicsKey = KV.feishu.topics(chatId)
  const topics = { ...ctx.state.get(topicsKey) }
  const scan = async (kind: 'chat' | 'thread', id: string, from = since, rootId?: string): Promise<void> => {
    let page: string | undefined
    const pages = new Set<string>()
    do {
      if (signal.aborted) throw signal.reason
      const seconds = (time: string) => String(Math.floor(Date.parse(time) / 1000))
      const parameters = { container_id_type: kind, container_id: id, start_time: seconds(from), end_time: seconds(until),
        sort_type: 'ByCreateTimeAsc', page_size: 50, ...(shared && kind === 'chat' ? { only_thread_root_messages: 'true' } : {}),
        ...(page ? { page_token: page } : {}) }
      const request = ['api', 'GET', '/open-apis/im/v1/messages', '--params', JSON.stringify(parameters)]
      const result = HistoryPageSchema.parse(await commands.lark(request))
      for (const message of validItems(HistoricalMessageSchema, result.items, tally)) {
        const outside = message.chat_id !== chatId || (kind === 'thread' && message.thread_id !== id)
        if (outside) throw new Error('Feishu history returned a message outside the requested chat or thread')
        if (message.deleted) continue
        const at = feishuTime(message.create_time)
        if (rootId && message.root_id && message.root_id !== rootId) throw new Error('Feishu returned a reply outside the pending topic')
        const anchored = rootId ? { ...message, root_id: rootId } : message
        const trigger = feishuTrigger(historyEvent(anchored, chatId, direct), bot(ctx).botId, bot(ctx).appId)
        if (trigger && shared) await routeSharedEvent(commands, routing, trigger)
        else if (trigger) await receive(ctx, trigger, enabled(ctx, routing), false, routing)
        if (message.thread_id && (!shared || routing.hasTopic(chatId, message.thread_id))
          && !(Date.parse(topics[message.thread_id] ?? '') >= Date.parse(at))) topics[message.thread_id] = at
      }
      const stuck = result.has_more && (!result.page_token || pages.has(result.page_token))
      if (stuck) throw new Error('Feishu history pagination did not advance')
      page = result.has_more ? result.page_token : undefined
      if (page) pages.add(page)
    } while (page)
  }
  await scan('chat', chatId)
  // An unanswered project question has no Engine subscription yet. Discover its native thread independently of the
  // group cursor (creating a thread on an old root does not create another group root) and retain a per-choice cursor.
  const scanned = new Set<string>()
  const errors: string[] = []
  if (shared && routing.group.intentSince) {
    const choiceKey = KV.feishu.choices(chatId), cursors = ctx.state.get(choiceKey) ?? {}
    const queueKey = KV.feishu.choiceQueue(chatId), waiting = ctx.state.get(queueKey) ?? []
    const choices = new Map(routing.unresolvedTopics().map(choice => [choice.rootId, choice]))
    const queue = [...new Set([...waiting.filter(root => choices.has(root)), ...choices.keys()])]
    const checkpoints = Object.fromEntries(Object.entries(cursors).filter(([root]) => choices.has(root)))
    // Reserve this batch before I/O. A failed read or process restart leaves the next roots at the front.
    if (queue.length > CHOICE_TOPICS_PER_ROUND || waiting.length) ctx.state.set(queueKey, queue.slice(CHOICE_TOPICS_PER_ROUND))
    for (const root of queue.slice(0, CHOICE_TOPICS_PER_ROUND)) {
      if (signal.aborted) throw signal.reason
      const choice = choices.get(root)!
      const from = cursors[choice.rootId] ?? choice.at
      checkpoints[choice.rootId] = from
      try {
        let threadId = choice.threadId
        if (!threadId) {
          const root = await sourceOf(commands, { chatId, triggerId: feishuTriggerId(choice.rootId), messageId: choice.rootId })
          if (root.root_id && root.root_id !== choice.rootId) throw new Error('Feishu returned a different topic root')
          threadId = root.thread_id
        }
        if (!threadId) continue
        await scan('thread', threadId, from, choice.rootId)
        scanned.add(threadId)
        checkpoints[choice.rootId] = cursorAt(until)
      } catch (error) {
        if (signal.aborted) throw signal.reason
        if (error instanceof DeletedFeishuSource) { routing.discardQuestion(choice.rootId); continue }
        errors.push(choice.rootId + ': ' + String(error))
      }
    }
    ctx.state.set(choiceKey, checkpoints)
  }
  // A quiet topic is forgotten unless a subscribed Thread that is still polled follows it.
  const followed = new Set(ctx.threads.subscribed(SOURCE).filter(thread => polled(ctx, thread))
    .map(thread => String(thread.meta.threadId ?? ctx.triggers.latest(thread.key)?.meta.threadId ?? '')))
  for (const [id, seen] of Object.entries(topics)) {
    if (!followed.has(id) && Date.parse(until) - Date.parse(seen) >= POLL_HORIZON_MS) delete topics[id]
  }
  ctx.state.set(topicsKey, topics)
  for (const id of Object.keys(topics)) if (!scanned.has(id) && (!shared || routing.hasBoundTopic(chatId, id))) await scan('thread', id)
  ctx.state.set(topicsKey, topics)
  return errors
}

/** Resolves the retained source message reference for polling a subscribed thread. */
export function threadRef(ctx: SourceContext, thread: Thread): FeishuRef | undefined {
  const meta = thread.meta as { sourceTriggerId?: string; chatId?: string; messageId?: string }
  if (meta.chatId && meta.messageId && meta.sourceTriggerId) {
    return { triggerId: meta.sourceTriggerId, chatId: meta.chatId, messageId: meta.messageId }
  }
  const trigger = ctx.triggers.latest(thread.key)
  return trigger ? feishuRef(trigger) : undefined
}
/** Polls subscribed Feishu threads within the polling horizon so replies missed by the live stream become triggers. */
export async function pollThreads(ctx: SourceContext, signal?: AbortSignal, tally?: Tally, routing?: SharedFeishuRouting,
  sharedOnly = false): Promise<void> {
  await pollEach(ctx, SOURCE, () => !!signal?.aborted, thread => pollThread(ctx, thread, signal, tally, routing),
    thread => sharedOnly && threadRef(ctx, thread)?.chatId !== routing?.group.chatId)
}
async function pollThread(ctx: SourceContext, thread: Thread, signal?: AbortSignal, tally?: Tally,
  routing?: SharedFeishuRouting): Promise<void> {
  const ref = threadRef(ctx, thread)
  if (!ref) throw new Error('Subscribed thread has no retained source message')
  const config = enabled(ctx, routing)
  // The Source was turned off; the next round polls again.
  const direct = ctx.state.get(KV.feishu.chats)?.[ref.chatId] === true
  if (!config) return
  const shared = routing && ref.chatId === routing.group.chatId
  if (shared) {
    if (!routing.owns(ctx.deployment.repository, ref.chatId, ref.messageId)) return
    ref.sharedRoot = thread.ref.id.slice(thread.ref.id.indexOf(':') + 1)
  } else if (!projectChatAllowed(config, ref.chatId, direct)) return
  const commands = ctx.commands.withSignal(signal)
  const pageSize = config.readPageSize
  const checkpoint = KV.feishu.seen(thread.key)
  const known = new Set(ctx.state.get(checkpoint) ?? [])
  const initialized = ctx.state.get(KV.feishu.initialized(thread.key))
  if (!initialized) {
    // Mark root and parent messages as seen on first poll so historical context is not ingested as new triggers.
    for (const section of ['root', 'parent']) {
      const result = await readFeishu(commands, ref, `feishu/${ref.triggerId}/${section}`, pageSize)
      if ('message' in result && result.message) known.add(result.message.message_id)
    }
    ctx.state.set(checkpoint, [...known])
  }
  const since = Date.parse(thread.createdAt)
  const root = thread.ref.id.slice(thread.ref.id.indexOf(':') + 1)
  let resource: string | null = `feishu/${ref.triggerId}/thread`
  while (resource) {
    if (signal?.aborted) return
    const result = await readFeishu(commands, ref, resource, pageSize, 'desc')
    if (!('messages' in result)) throw new Error('Expected Feishu thread messages')
    if (tally && 'skipped' in result) tally.skipped += result.skipped ?? 0
    if ('thread_id' in result && result.thread_id && thread.meta.threadId !== result.thread_id) {
      ctx.threads.patch(thread.key, { threadId: result.thread_id })
    }
    const encounteredKnown = result.messages.some(message => known.has(message.message_id))
    const { botId, appId } = bot(ctx)
    for (const message of result.messages.filter(item => !known.has(item.message_id) && !item.deleted).reverse()) {
      if (signal?.aborted) return
      const trigger = feishuTrigger(topicEvent(message, ref.chatId, direct, root), botId, appId)
      // Ignore messages older than the thread subscription on initial poll.
      if (!trigger || (!initialized && Date.parse(trigger.at) < since)) continue
      if (shared) routing.route(trigger)
      else await receive(ctx, trigger, enabled(ctx, routing), false, routing)
    }
    result.messages.forEach(message => known.add(message.message_id))
    ctx.state.set(checkpoint, [...known])
    if (initialized && encounteredKnown) break
    resource = result.next_resource
  }
  ctx.state.set(KV.feishu.initialized(thread.key), true)
}
