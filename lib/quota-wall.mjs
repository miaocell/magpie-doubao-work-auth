/**
 * 豆包额度墙识别。
 *
 * 豆包把「近 7 天免费额度已用完，预计12月11日 19:57 恢复」当 HTTP 200 的正常正文返回，
 * 网关按成功处理，账号不休息、不换号、不换模型，会话就卡死在墙文上。
 * 这里把这种正文识别成可重试的额度耗尽错误，让网关按 429 换账号、并休息到真实恢复点。
 */

// 明确的额度耗尽表达：必须带「已用完/已使用完/已耗尽」，不认单独的「额度」二字
const EXHAUSTED_RE = /(?:近\s*7\s*天\s*)?免费额度已(?:使用)?用完|额度已(?:使用)?用完|免费额度已耗尽/

// 恢复时间点断言：墙文会给出一个明确的恢复时间（日期或时刻）。
// 普通回答里的「预计的恢复时间我查不到」「额度用完记得保存」不会给时间点，不会命中。
const RECOVER_AT_WORD_RE = /预计\s*\d{1,2}\s*月|预计\s*\d{1,2}-\d{1,2}|预计\s*\d{1,2}\s*日|将于\s*\d{1,2}\s*月|\d{1,2}:\d{2}\s*(?:恢复|重置)/

// 墙文里「预计12月11日 19:57 恢复」这种带日期时间的恢复点
const RECOVER_AT_RE = /预计\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日\s*(?:[T ]\s*)?(\d{1,2}):(\d{2})\s*(?:恢复|重置)/

// 另一种写法「预计 12-11 19:57 恢复」
const RECOVER_AT_DASH_RE = /预计\s*(\d{1,2})-(\d{1,2})\s+(\d{1,2}):(\d{2})\s*(?:恢复|重置)/

// 耗尽表达必须出现在开头这一小段：墙文是一句固定短提示，一定在正文最前面。
// 正文中间讨论「额度用完」不算墙。
const HEAD_LIMIT = 30

/**
 * 解析墙文里的恢复时间为 unix 秒。
 * 墙文是中文、北京时间（UTC+8）；没写年份时取今年，若已过去则取明年。
 * 解析不出返回 undefined，交给网关用自己的默认冷却。
 */
export function resetAtOf(text, now = new Date()) {
  const s = String(text ?? '')
  const m = s.match(RECOVER_AT_RE) || s.match(RECOVER_AT_DASH_RE)
  if (!m) return undefined
  const month = Number(m[1]), day = Number(m[2]), hour = Number(m[3]), minute = Number(m[4])
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) return undefined
  const utcOf = (year) => Date.UTC(year, month - 1, day, hour - 8, minute, 0, 0) // 北京时间减 8 小时
  let utc = utcOf(now.getFullYear())
  if (utc <= now.getTime()) utc = utcOf(now.getFullYear() + 1) // 跨年的墙文取明年
  if (utc <= now.getTime()) return undefined
  return Math.floor(utc / 1000)
}

/**
 * 判断一段正文是不是豆包额度墙。
 * 两条同时成立才算：耗尽表达出现在开头 + 给出了具体恢复时间点。
 * 正常回答提到「额度/恢复」但没有时间断言、或墙句出现在正文中间，都不算。
 * 命中返回 { resetsAt }（时间点格式认不出时为 undefined，走网关默认冷却），否则 null。
 */
export function detectQuotaWall(text) {
  const s = String(text ?? '')
  const head = s.slice(0, HEAD_LIMIT)
  if (!EXHAUSTED_RE.test(head)) return null
  if (!RECOVER_AT_WORD_RE.test(s.slice(0, 120))) return null
  return { resetsAt: resetAtOf(s) }
}

/**
 * 流式探测：攒正文前缀时判断「命中墙 / 继续攒 / 放行」。
 * 墙文可能被上游拆成很短的增量（首块只有「近」），所以除了关键词，
 * 还要认「仍可能是墙文开头」的前缀，避免过早放行漏掉墙。
 */
const WALL_LEADS = ['近7天免费额度已用完', '免费额度已用完', '额度已用完']
const WALL_HOLD_LIMIT = 120

const norm = (s) => String(s ?? '').replace(/[\s，,。]/g, '')

function couldBeWallPrefix(text) {
  const a = norm(text)
  if (!a) return true
  return WALL_LEADS.some((lead) => norm(lead).startsWith(a))
}

export function probeQuotaWall(text) {
  const wall = detectQuotaWall(text)
  if (wall) return { wall: true, ...wall }
  const s = String(text ?? '')
  // 只要当前前缀还可能是墙文开头就继续攒；一旦确定不是墙，立刻放行，
  // 避免正常回复里提到「额度」也被缓冲到流结束、拖慢首字。
  const hold = s.length < WALL_HOLD_LIMIT && couldBeWallPrefix(s)
  return { wall: false, hold }
}

export const _internal = { resetAtOf, detectQuotaWall, EXHAUSTED_RE, RECOVER_AT_WORD_RE, RECOVER_AT_RE, HEAD_LIMIT, WALL_HOLD_LIMIT }
