/** The event stream is bot-wide. Managed projects must discard other chats before recording any event or reading its context. */
export function projectChatAllowed(config: Record<string, unknown> | undefined, chatId: unknown, direct: unknown): boolean {
  if (process.env.DSH_SUPERAGENT_MANAGED_PROJECTS !== '1') return true
  const chats = config?.chats
  return direct !== true && typeof chatId === 'string' && /^oc_[a-zA-Z0-9]+$/.test(chatId)
    && config?.directMessages === false && (config.otherChats ?? 'none') === 'none'
    && Array.isArray(chats) && chats.length === 1 && chats[0]?.chatId === chatId
}
