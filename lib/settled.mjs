/**
 * 「这段对话已经定了的部分」——最后一条 assistant 之前的全部消息。
 *
 * 网页路（lib/context.mjs）和 ACP 路（lib/acp-chat.mjs）都得按它算会话键：
 *   - 同一个对话往下聊，这段前缀不变 → 命中同一个会话
 *   - 历史被改（编辑、重新生成、切分支）→ 前缀变 → 开新会话
 *   - 这段对话第一轮时为空 → 调用方自己决定退化成什么
 *
 * 两处必须用同一个定义：分开写一份，改一处忘另一处就会出现「网页路认得出、
 * ACP 路认不出」这种一半好一半坏的状态。
 *
 * @param {Array<{role?: string}>} messages
 * @returns {Array} 前缀（可能为空数组）
 */
export function settledPrefix(messages) {
  if (!Array.isArray(messages)) return []
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'assistant') return messages.slice(0, i)
  }
  return []
}

/** 这段对话的第一条 user 消息正文（没有就返回空串）。 */
export function firstUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const text = messageText(message)
    if (text) return text
  }
  return ''
}

/** 消息正文归一成字符串（content 可能是字符串，也可能是 [{type:'text',text}] 数组）。 */
export function messageText(message) {
  const content = message?.content
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return ''
  return content
    .map((part) => (typeof part === 'string' ? part : String(part?.text ?? '')))
    .join('\n')
    .trim()
}
