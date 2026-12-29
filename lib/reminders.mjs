/**
 * 去掉客户端塞进消息里的 <system-reminder>…</system-reminder> 块。
 *
 * Claude Code、DSH 这类客户端会把工作目录、运行时快照、时间等当成一条条
 * role=user 的消息发过来（或塞在消息内容里），内容全包在 system-reminder 里。
 * 那些不是用户说的话。
 *
 * 单独一个模块是因为两处都要用：取「用户说的话」时要剥掉它，
 * 网页那头算会话键也要剥掉它（lib/context.mjs，issue #46）。
 */
const REMINDER_BLOCK = /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>/g

export function stripReminders(text) {
  return String(text ?? '').replace(REMINDER_BLOCK, '').trim()
}
