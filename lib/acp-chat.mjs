/**
 * 把 ACP 会话翻译成 OpenAI 兼容的 SSE。
 *
 * 为什么单独一个文件：chat.mjs 处理的是网页接口（自己拼 protocol 请求体、
 * 解析自家的 patch_object），ACP 是完全不同的一套——JSON-RPC、事件通知、
 * 工具由 CLI 在本机执行。硬塞进 chat.mjs 只会让两边都难读。
 *
 * 一个关键的认知：ACP 的工具调用**不转成 OpenAI 的 tool_calls**。
 * 工具由豆包 CLI 自己执行（它读文件、跑命令），外层 agent 既不能选工具、
 * 也不能给工具传参。如果硬转成 tool_calls 发下去，下游会以为该它执行，
 * 返回的结果又塞不回已经跑完的 ACP 工具调用里，只能死循环。
 * 所以工具事件只作为「正在干什么」的旁注，最终交付给下游的是纯文本。
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { ProviderError } from './errors.mjs'
import { allowPermission } from './acp.mjs'

/** ACP 模型的 id 前缀。带这个前缀的请求走 ACP，其余照旧走网页反代。 */
export const ACP_PREFIX = 'acp-'

export function isAcpModel(model) {
  return typeof model === 'string' && model.startsWith(ACP_PREFIX)
}

/**
 * 把 ACP 的模型 id 变成我们对外暴露的 id。
 *
 * ACP 返回的是上游原始格式（person-qwen4-max、person-deepseek-v4-1-flash-261017），
 * 直接用会和网页那条路的 id 撞车且难读。去 person- 前缀、去日期后缀、点换横杠，
 * 跟 models.mjs 里 slugify 的规则保持一致。
 */
export function acpModelId(rawId) {
  const base = String(rawId ?? '')
    .replace(/^person-/, '')
    .replace(/-(261017|261111|260813|261010|\d{6})$/, '')
  return ACP_PREFIX + base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}

/** 从我们暴露的 id 反查回 ACP 的原生 id */
export function rawModelId(modelId, available = []) {
  const wanted = String(modelId ?? '').slice(ACP_PREFIX.length)
  for (const item of available) {
    if (acpModelId(item.modelId) === ACP_PREFIX + wanted) return item.modelId
  }
  return undefined
}

/**
 * 取工作目录。
 *
 * magpie 把下游 agent 的工作目录放在 `X-Magpie-Work-Dir` 请求头里，**值是
 * percent-encoded 的**。源码注释原文（internal/provider/plugins.go）：
 *
 *   WorkDirHeader and WorkGitHeader tell a plugin's fetch where the agent
 *   that asked works, as the agent says it in its request: the folder,
 *   percent-encoded (decodeURIComponent reads it)
 *
 * 写入侧是 `h.Set(provider.WorkDirHeader, url.PathEscape(dir))`
 * （internal/gateway/workdir.go）。host.js 不解码，原样交给插件的 fetch
 * （internal/plugin/host.js 的 fetchAs 把 params.headers 直接塞进 Headers），
 * 所以解码是插件自己的事——一步没做，existsSync 就会永远失败，
 * 静默退回进程自己的工作目录，模型读的就不是用户的项目。
 *
 * 另外几个候选是别的客户端可能写的名字，依次兜底；都取不到、或者目录已经
 * 不存在（magpie 传的项目可能刚被删）就退回 fallback。
 */
export function workDirOf(request, fallback = process.cwd()) {
  const headers = request.headers
  const keys = [
    'x-magpie-work-dir',
    'x-magpie-cwd',
    'x-working-directory',
    'x-workspace-dir',
  ]
  for (const key of keys) {
    const value = headers.get(key)
    if (!value || !value.trim()) continue
    const raw = value.trim()
    // 先按 percent-encoded 解；解不开（不是编码过的）就当原值用
    let dir = raw
    try { dir = decodeURIComponent(raw) } catch { dir = raw }
    if (existsSync(dir)) return dir
  }
  return fallback
}

/** 把 messages 里最后一条 user 的文本取出来。ACP 自己维护上下文，只发增量。 */
export function lastUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || message.role !== 'user') continue
    if (typeof message.content === 'string') return message.content
    if (Array.isArray(message.content)) {
      return message.content
        .map((part) => {
          if (typeof part === 'string') return part
          if (part?.type === 'text') return String(part.text ?? '')
          return ''
        })
        .join('')
    }
    if (message.content != null) return String(message.content)
  }
  return ''
}

/** 一轮生成的开始/结束时间，用来填 usage */
function usageOf(promptChars, replyChars, startedAt) {
  const promptTokens = Math.max(1, Math.round(promptChars / 1.6))
  const completionTokens = Math.max(1, Math.round(replyChars / 1.6))
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
  }
}

/**
 * 判断是不是「CLI 的共享运行时断了」。
 *
 * 这个错误实测长这样：
 *   豆包 CLI 进程退出了（code 3）：auth_unavailable: 运行时与共享服务断开连接，
 *   任务已停止。请重试
 *
 * 原因通常是进程被外部杀掉（比如 taskkill /IM doubao.exe），或者 CLI 自己
 * 的守护进程重启。它不是业务错误——重起一个进程就好了，所以值得自动重试一次，
 * 而不是把这句话甩给用户让他自己再点一遍。
 */
export function isRuntimeGone(error) {
  const message = String(error?.message ?? '')
  if (!/auth_unavailable|共享服务断开|运行时与共享服务/.test(message)) return false
  return error?.code === 'acp_exit' || error?.code === 'acp_error' || error?.code === 'acp_unavailable'
}

/** 起进程 + 找/建会话。失败且是运行时断了就重启进程再试一次。 */
async function prepareSession(deps, cwd, key, attempts = 2) {
  // 同一个 key 的会话准备要串行。
  //
  // 并发两个请求都走到这里时，各自 newSession 会在豆包那边建出两个会话，
  // 后写的那条覆盖 registry，先建的那个就没人记得了——泄漏。串起来之后
  // 第二个会等第一个建完，直接命中 registry。
  if (!key) return doPrepare(deps, cwd, key, attempts)
  const previous = sessionChains.get(key) ?? Promise.resolve()
  const current = previous.then(
    () => doPrepare(deps, cwd, key, attempts),
    () => doPrepare(deps, cwd, key, attempts),
  )
  // 存一条「已消化错误」的版本，避免链条上留下未处理的 rejection
  const guarded = current.then(() => {}, () => {})
  sessionChains.set(key, guarded)
  // 这个 map 按 key 累积，给个上限（超出后清空，最坏情况是并发那次重新串）
  if (sessionChains.size > 200) sessionChains.clear()
  guarded.then(() => {
    if (sessionChains.get(key) === guarded) sessionChains.delete(key)
  })
  return current
}

/** key → 该 key 上正在进行的准备链 */
const sessionChains = new Map()

async function doPrepare(deps, cwd, key, attempts = 2) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await deps.client.ensureStarted()
      const remembered = key ? await deps.sessions.get(key) : undefined
      if (remembered?.acpSessionId) {
        try {
          // 会话可能已经被 CLI 那边回收（重启、过太久），load 失败就退回到新建
          await deps.client.loadSession(remembered.acpSessionId, cwd)
          return remembered.acpSessionId
        } catch (error) {
          // 运行时断了要往外抛，交给外层重试；单纯的「会话没了」才退回新建
          if (isRuntimeGone(error)) throw error
        }
      }
      const created = await deps.client.newSession(cwd)
      const sessionId = created?.sessionId
      if (!sessionId) throw new ProviderError('豆包 CLI 没有返回 sessionId。', 502, 'acp_no_session')
      if (key) await deps.sessions.put(key, { acpSessionId: sessionId })
      return sessionId
    } catch (error) {
      lastError = error
      if (attempt + 1 >= attempts || !isRuntimeGone(error)) throw error
      // 运行时断了：收掉旧进程，稍等一下再重来。CLI 那边清理需要一点时间，
      // 立刻重起容易又撞上同一个状态。
      deps.client.stop()
      await new Promise((resolve) => setTimeout(resolve, 800))
    }
  }
  throw lastError
}

/**
 * 跑一次 ACP 对话，返回 OpenAI 形状的 SSE 响应。
 *
 * @param {object} deps
 * @param {import('./acp.mjs').AcpClient} deps.client
 * @param {object} deps.sessions  { get(key), put(key, value) } 用来记 sessionId
 * @param {Function} deps.keyOf   算会话键的函数，参数是 (messages, model)
 */
/** 空闲多久算卡住。实测 p90 首字 11 秒、整体 p90 12.7 秒，90 秒足够宽松。 */
export const DEFAULT_IDLE_MS = 90_000

/** 硬上限，防止会话永远挂着。到点了即使还在慢慢爬也收掉。 */
export const DEFAULT_HARD_MS = 10 * 60 * 1000

export async function chatAcp(deps, input, init = {}) {
  const request = new Request(input, init)
  let body
  try { body = await request.json() }
  catch { return jsonError(new ProviderError('请求体不是合法 JSON。', 400, 'invalid_request')) }

  const model = String(body?.model ?? '')
  const messages = body?.messages
  const text = lastUserText(messages)
  if (!text.trim()) {
    return jsonError(new ProviderError('ACP 模式需要至少一条 user 消息，且内容不能为空。', 400, 'invalid_request'))
  }

  const cwd = workDirOf(request)
  const key = deps.keyOf ? deps.keyOf(cwd, model) : ''
  const signal = init.signal ?? request.signal

  // 客户端已经断了就别费劲起进程、建会话了。
  if (signal?.aborted) {
    return jsonError(Object.assign(new Error('请求已取消。'), { status: 499, code: 'client_closed_request' }))
  }

  let sessionId
  try {
    sessionId = await prepareSession(deps, cwd, key)
  } catch (error) {
    return jsonError(error)
  }

  const id = `chatcmpl-acp-${randomUUID().replaceAll('-', '').slice(0, 12)}`
  const created = Math.floor(Date.now() / 1000)
  const encode = new TextEncoder()

  const stream = new ReadableStream({
    async start(controller) {
      let closed = false
      let chars = 0
      let idleTimer = null
      let unsubscribe = () => {}
      let promptRetried = false
      // 用对象持有，重试时会换 sessionId，闭包里得看到新值
      const ctx = { sessionId }
      const startedAt = Date.now()
      const idleMs = deps.idleMs ?? DEFAULT_IDLE_MS
      const hardMs = deps.hardMs ?? DEFAULT_HARD_MS

      const push = (payload) => {
        if (closed) return
        controller.enqueue(encode.encode(`data: ${JSON.stringify(payload)}\n\n`))
      }
      const delta = (content, finishReason = null) => push({
        id, object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta: content ? { content } : {}, finish_reason: finishReason }],
      })

      /**
       * 每收到一块数据就把「多久没动静」的计时器重置。
       *
       * 之前用的是固定总时长，跑到点就切——但大任务明明一直在出字也会被切，
       * 用户看到半截内容加一个超时错误。只看空闲才是对的：还在输出就说明在
       * 干活，不该打断。真卡住了（90 秒一个字没有）才收掉，并通知 CLI 取消，
       * 免得我们这边关了流它还在后台白跑。
       */
      const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer)
        idleTimer = setTimeout(() => {
          idleTimer = null
          try { deps.client.cancel?.(ctx.sessionId) } catch { /* 取消失败也要关流 */ }
          push({
            error: {
              message: `豆包 CLI 已经有 ${Math.round(idleMs / 1000)} 秒没有任何输出了，已中断这次生成。`,
              type: 'acp_idle_timeout',
              code: 'acp_idle_timeout',
            },
          })
          if (!closed) {
            try { controller.enqueue(encode.encode('data: [DONE]\n\n')) } catch { /* 已关闭 */ }
          }
          cleanup()
        }, idleMs)
        idleTimer.unref?.()
      }

      // 订阅 ACP 的通知，把文本增量实时转成 SSE
      const attach = () => {
        unsubscribe = deps.client.onUpdate((params) => {
          if (params?.sessionId && params.sessionId !== ctx.sessionId) return
          const update = params?.update
          if (!update) return
          // 任何 update 都算「还在动」，包括工具调用——工具跑起来可能几十秒没文本
          armIdle()
          if (update.sessionUpdate === 'agent_message_chunk') {
            const piece = update.content?.text ?? ''
            if (piece) { chars += piece.length; delta(piece) }
          }
          // 工具事件不转成 tool_calls（见文件头说明），交给上层记日志就行
          if (deps.onToolCall && /tool_call/.test(update.sessionUpdate ?? '')) {
            try { deps.onToolCall(update) } catch { /* 旁路失败不该影响主流程 */ }
          }
        })
      }
      attach()

      const cleanup = () => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
        unsubscribe()
        if (!closed) { closed = true; try { controller.close() } catch { /* 已关闭 */ } }
      }

      // 客户端断开：不等上游，直接把流关掉
      const onAbort = () => { cleanup() }
      signal?.addEventListener?.('abort', onAbort, { once: true })

      armIdle()

      try {
        let result
        try {
          result = await deps.client.prompt(ctx.sessionId, text, hardMs)
        } catch (error) {
          // 运行时在生成途中断了，而且一个字都还没推出去：这时候重试是安全的
          // （不会重复输出）。已经推过内容的就只报错，不能重来。
          if (isRuntimeGone(error) && chars === 0 && !promptRetried && !closed) {
            promptRetried = true
            unsubscribe()
            deps.client.stop()
            await new Promise((resolve) => setTimeout(resolve, 800))
            ctx.sessionId = await prepareSession(deps, cwd, key)
            attach()
            armIdle()
            result = await deps.client.prompt(ctx.sessionId, text, hardMs)
          } else {
            throw error
          }
        }
        const stopReason = result?.stopReason
        const finish = stopReason === 'max_tokens' ? 'length' : 'stop'
        // 空回复也要给一个 delta，否则某些客户端拿不到 finish_reason
        delta('', finish)
        push({
          id, object: 'chat.completion.chunk', created, model,
          choices: [],
          usage: usageOf(text.length, chars, startedAt),
        })
        if (!closed) controller.enqueue(encode.encode('data: [DONE]\n\n'))
        cleanup()
      } catch (error) {
        // 已经推过内容就不能再改状态码了，只能在流里给一个 error 帧
        if (!closed) {
          push({
            error: {
              message: String(error?.message || error),
              type: error?.code || 'acp_error',
              code: error?.code || 'acp_error',
            },
          })
          if (!closed) controller.enqueue(encode.encode('data: [DONE]\n\n'))
        }
        cleanup()
      } finally {
        signal?.removeEventListener?.('abort', onAbort)
      }
    },
  })

  return new Response(stream, {
    status: 200,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      connection: 'keep-alive',
    },
  })
}

/** 还没开始推流时的错误，直接给 JSON */
export function jsonError(error) {
  const status = error?.status && error.status >= 400 ? error.status : 502
  const body = {
    error: {
      message: String(error?.message || error || '内部错误'),
      type: error?.code || 'internal_error',
      code: error?.code || 'internal_error',
    },
  }
  const headers = { 'content-type': 'application/json; charset=utf-8' }
  if (error?.signIn) headers['X-Magpie-Sign-In'] = error.signIn
  return new Response(JSON.stringify(body), { status, headers })
}

/** 默认的授权策略：全部批准。调用方可以换成自己的。 */
export const defaultPermissionHandler = async (method) => {
  if (method === 'session/request_permission') return allowPermission('allow_once')
  return undefined
}

export const _internal = { usageOf, workDirOf, lastUserText }
