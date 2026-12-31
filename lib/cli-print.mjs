/**
 * 兜底：ACP 那条路彻底走不通时，用 `doubao -p` 把这一轮重做一遍。
 *
 * 为什么不接着重试 ACP：ACP 失败多数是会话侧的问题（CLI 那边的会话状态坏了、
 * 握手失败），重试同一个会话往往还是失败。`-p` 是一次性的干净任务，能把这一轮跑完；
 * 代价是它没有工具事件、也没有增量结构，只能把 stdout 当正文。
 *
 * 默认不开（`DOUBAO_ACP_PRINT_FALLBACK=1` 才启用）：换一条通道重跑意味着上游真的
 * 会再跑一次，有代价，交给用户决定。
 */
import { spawn } from 'node:child_process'
import { ProviderError } from './errors.mjs'

/** 把 OpenAI 形状的历史压成一段提示词（system / developer 不进正文）。 */
export function promptFromHistory(messages) {
  if (!Array.isArray(messages)) return ''
  const parts = []
  for (const message of messages) {
    const role = String(message?.role ?? '')
    if (role === 'system' || role === 'developer') continue
    const text = plainText(message?.content)
    if (!text) continue
    if (role === 'assistant') parts.push(`助手：${text}`)
    else if (role === 'tool') parts.push(`工具结果：${text}`)
    else parts.push(`用户：${text}`)
  }
  return parts.join('\n\n')
}

function plainText(content) {
  if (typeof content === 'string') return content.trim()
  if (!Array.isArray(content)) return content == null ? '' : String(content).trim()
  return content
    .map((part) => (typeof part === 'string' ? part : String(part?.text ?? '')))
    .join('\n')
    .trim()
}

/**
 * 跑一次 `doubao -p`，把 stdout 按块吐出来。
 *
 * 用 `-p -` 从 stdin 喂提示词：命令行长度有限，长对话拼出来的提示词动辄几百 KB，
 * 走参数会被系统截断。cwd 用 `-C` 显式给，免得跑在插件自己的目录里。
 *
 * @param {object} options
 * @param {string} options.exe
 * @param {string} options.cwd
 * @param {string} options.prompt
 * @param {number} [options.timeoutMs] 默认 2 分钟；到点连进程一起收掉
 * @param {string} [options.args] 测试用：替换默认参数
 */
export async function* streamPrint({ exe, cwd, prompt, timeoutMs = 120_000, args = null }) {
  const argv = args ?? ['-C', cwd, '-p', '-', '--output-format', 'text']
  const child = spawn(exe, argv, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
  let stderr = ''
  child.stderr?.on('data', (buf) => { stderr = (stderr + buf.toString('utf8')).slice(-2000) })
  child.stdin?.on('error', () => { /* 进程提前退出时写 stdin 会报错 */ })
  try { child.stdin?.end(prompt) } catch { /* 同上 */ }

  const queue = []
  let ended = false
  let failure = null
  let wake = null
  const notify = () => { if (wake) { const fn = wake; wake = null; fn() } }

  child.stdout?.setEncoding?.('utf8')
  child.stdout?.on('data', (piece) => { queue.push(piece); notify() })
  // stdout 读完不等于成功：还要看退出码，所以只等 close，别提前 return
  child.once('error', (error) => { failure = error; ended = true; notify() })
  child.once('close', (code) => {
    if (code !== 0 && !failure) {
      failure = new ProviderError(
        `兜底通道（doubao -p）失败：${stderr.trim().slice(0, 300) || `退出码 ${code}`}`,
        502, 'acp_print_failed',
      )
    }
    ended = true
    notify()
  })

  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    try { child.kill() } catch { /* 已经没了 */ }
    notify()
  }, timeoutMs)
  timer.unref?.()

  try {
    for (;;) {
      if (queue.length) { yield queue.shift(); continue }
      if (failure) throw failure
      if (timedOut) {
        throw new ProviderError(
          `兜底通道（doubao -p）超过 ${Math.round(timeoutMs / 1000)} 秒没有结束。`,
          504, 'acp_print_timeout',
        )
      }
      if (ended) return
      await new Promise((resolve) => { wake = resolve })
    }
  } finally {
    clearTimeout(timer)
    if (!ended) { try { child.kill() } catch { /* 已经没了 */ } }
  }
}
