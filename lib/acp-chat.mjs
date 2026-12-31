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
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, appendFileSync } from 'node:fs'
import { ledger } from './ledger.mjs'
import { ProviderError } from './errors.mjs'
import { allowPermission, normalizeCwd } from './acp.mjs'
import { stripReminders } from './reminders.mjs'
import { firstUserText, messageText } from './settled.mjs'
import { promptFromHistory, streamPrint } from './cli-print.mjs'

export { stripReminders }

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
 * 把请求里的思考强度归一成 CLI configOption `effort` 认识的值。
 *
 * 客户端可能传 low / high / max，也可能按 OpenAI 习惯传 3/4/5/6/7 数字；
 * `auto` 和空值返回 undefined（表示不指定，交给模型默认档）。
 * CLI 的合法值来自它自己的枚举：none/minimal/low/medium/high/xhigh/max。
 */
const EFFORT_NAMES = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const EFFORT_BY_NUMBER = { 3: 'low', 4: 'medium', 5: 'high', 6: 'xhigh', 7: 'max' }

export function normalizeEffort(value) {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value === 'number') return EFFORT_BY_NUMBER[value]
  const text = String(value).trim().toLowerCase()
  if (!text || text === 'auto') return undefined
  if (EFFORT_NAMES.has(text)) return text
  if (EFFORT_BY_NUMBER[text]) return EFFORT_BY_NUMBER[text]
  return undefined
}

/** 从请求里取思考强度：body.reasoning_effort 优先，其次 magpie 的 x-magpie-effort 头 */
function effortOf(body, request) {
  return normalizeEffort(
    body?.reasoning_effort ?? request.headers.get('x-magpie-effort') ?? body?.reasoning?.effort,
  )
}

/**
 * 可选的默认思考强度（环境变量 DOUBAO_ACP_DEFAULT_EFFORT）。
 * 仅在请求未显式指定 reasoning_effort / x-magpie-effort 时兜底生效；
 * 未设置时保持模型默认档位，不影响现有行为。
 */
function defaultEffortFromEnv() {
  return normalizeEffort(process.env.DOUBAO_ACP_DEFAULT_EFFORT)
}

/**
 * 解析 x-magpie-session 里的会话控制指令。
 *
 * 这个头平时是调用方自己的会话标识（Claude Code / Codex / DSH 的 session id），
 * 也可以写控件：
 *   - `new`：本轮强制新建一个豆包会话；
 *   - `acp:<acpSessionId>`：切到已有的某个豆包会话（CLI 的 session/load）；
 *   - `acp:list`：列出当前工作目录下的豆包会话（不发 prompt）。
 * 其余值仍然当调用方主会话标识，按「目录|模型|该标识」各用一个豆包会话。
 */
export function sessionControlOf(request) {
  const raw = String(request?.headers?.get?.('x-magpie-session') ?? '').trim()
  if (!raw) return { kind: 'auto', caller: '' }
  if (/^acp:list$/i.test(raw)) return { kind: 'list', caller: '' }
  if (/^acp:/i.test(raw)) {
    const id = raw.slice(4).trim()
    if (/^[A-Za-z0-9._-]{4,128}$/.test(id)) return { kind: 'load', caller: '', sessionId: id }
    return { kind: 'auto', caller: '' }
  }
  if (/^new$/i.test(raw)) return { kind: 'new', caller: '' }
  return { kind: 'auto', caller: raw.slice(0, 200) }
}

/**
 * 把请求指定的模型和思考强度应用到 ACP 会话上。
 *
 * 插件以前只把 model 当会话键，从不把它传给 CLI：CLI 建的每个会话都跑在
 * 自己的默认模型上，`acp-kimi-k3-1-pro` 永远拿不到 Kimi。
 * 这里在每轮 prompt 前做两件事：
 *   1. 用 session/set_model 把会话切到请求的模型（需要原生 modelId）；
 *   2. 如果给了思考强度，用 session/set_config_option 设 effort。
 * CLI 对同一会话记住设置，所以重复设置是幂等的。
 */
const TOOL_KIND_LABELS = {
  read: '读文件',
  edit: '改文件',
  write: '改文件',
  delete: '删文件',
  move: '移动文件',
  search: '搜索',
  execute: '执行命令',
  think: '思考',
  fetch: '拉取',
  tool: '工具',
}

/** 把 tool_call / tool_call_update 转成一行简短中文进度文本；占位标题返回空串。 */
export function formatToolProgress(update) {
  const rawKind = String(update?.kind ?? '').trim().toLowerCase()
  const kind = TOOL_KIND_LABELS[rawKind] ?? (rawKind || TOOL_KIND_LABELS.tool)
  const rawTitle = String(update?.title ?? '').trim()
  const status = String(update?.status ?? '').trim()
  const loc = update?.locations?.[0]?.path ? String(update.locations[0].path).trim() : ''
  const title = rawTitle && rawTitle !== '继续处理任务中' ? rawTitle : loc
  if (!title) return ''
  if (status === 'failed' || status === 'error') return `[${kind} · 失败] ${title}\n`
  if (status === 'in_progress' || update?.sessionUpdate === 'tool_call') return `[${kind}] ${title}\n`
  return ''
}

async function applySessionOptions(deps, sessionId, model, effort, hasEffort, isDefaultEffort = false) {
  const options = deps.client?.modelsForSession?.(sessionId) ?? []
  if (isAcpModel(model) && options.length) {
    const native = rawModelId(model, options)
    if (!native) {
      throw new ProviderError(`ACP 会话里没有模型 ${model}。`, 400, 'acp_unknown_model')
    }
    await deps.client.setSessionModel(sessionId, native)
  }
  if (effort && hasEffort) {
    try {
      await deps.client.setSessionConfigOption(sessionId, 'effort', effort)
    } catch (error) {
      if (isDefaultEffort) return
      // 模型不支持调思考强度时如实告诉调用方，不假装设置成功
      throw new ProviderError(
        `当前模型不支持思考强度 ${effort}：${String(error?.message || error)}`,
        400, 'acp_invalid_effort',
      )
    }
  }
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

/**
 * 一轮对话里「用户说的话」。
 *
 * 之前只看最后一条 role=user 的文本——碰上 DSH 发的最后一条正好是
 * <system-reminder>（issue #29 里豆包收到的全是那一段，用户打的话一句没到），
 * 就从后往前找：去掉 reminder 之后还有字的才算。
 */
/** 发给 CLI 的那句话的指纹：用来判断下一轮客户端的「历史」还认不认得它。 */
export function textFingerprint(text) {
  return createHash('sha256').update(String(text ?? '').trim()).digest('hex').slice(0, 16)
}

/**
 * 一轮请求带过来的 user 文本指纹集合，以及它到底有没有带历史。
 *
 * 只有带了 assistant 消息才算「带历史」：只发当前一句话的客户端，历史不在它手里，
 * 这种情况下我们没法判断对话有没有被改写，只能什么都不说（沿用记下的会话）。
 */
export function historyProbe(messages) {
  const prints = new Set()
  let carriesHistory = false
  if (!Array.isArray(messages)) return { prints, carriesHistory }
  for (const message of messages) {
    if (!message) continue
    if (message.role === 'assistant') carriesHistory = true
    if (message.role !== 'user') continue
    const raw = stripReminders(messageText(message))
    const text = userQueryOf(raw) || raw
    if (text.trim()) prints.add(textFingerprint(text))
  }
  return { prints, carriesHistory }
}

export function lastUserText(messages) {
  if (!Array.isArray(messages)) return ''
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i]
    if (!message || message.role !== 'user') continue
    let raw = ''
    if (typeof message.content === 'string') raw = message.content
    else if (Array.isArray(message.content)) {
      raw = message.content
        .map((part) => {
          if (typeof part === 'string') return part
          if (part?.type === 'text') return String(part.text ?? '')
          return ''
        })
        .join('')
    } else if (message.content != null) raw = String(message.content)
    const text = stripReminders(raw)
    // Cursor / Grok Build 这类客户端把用户打的那句包在 <user_query> 里，旁边
    // 还带着整段上下文（user_info、rules、文件列表…）。ACP 自己维护会话历史，
    // 每轮只需把这一句发过去——整段发既重复又浪费额度，标签也会显示在豆包里（#52）。
    const query = userQueryOf(text)
    if (query) {
      dumpRawUser(raw, query)
      return query
    }
    if (text) {
      dumpRawUser(raw, text)
      return text
    }
  }
  return ''
}

const USER_QUERY = /<user_query(?:\s[^>]*)?>([\s\S]*?)<\/user_query>/gi

/** 取 <user_query>…</user_query> 里最后一段正文（极少数客户端会把上文也裹进去，取最后那段才是这次问的） */
export function userQueryOf(text) {
  let found = ''
  for (const match of String(text ?? '').matchAll(USER_QUERY)) found = match[1]
  return found.trim()
}

const DUMP_LIMIT = 20_000

/**
 * 诊断用：设了 `DOUBAO_ACP_RAW_DUMP=<文件路径>` 时，把每轮最后一条 user 消息的原文、
 * 实际发给 CLI 的文本、以及原文里出现的尖括号标签名追加写进那个文件。
 *
 * 为什么要有：客户端升级之后可能换一套包装（新的标签名、query 放进别的块里），
 * 我们只认 `<user_query>` 就会认不出来、把整段上下文原样发过去（#52 反复就出在这）。
 * 拿到一次原文就能直接看出新标签叫什么，不用猜。不设这个环境变量时什么都不做。
 */
export function dumpRawUser(raw, sent) {
  const target = String(process.env.DOUBAO_ACP_RAW_DUMP ?? '').trim()
  if (!target) return
  try {
    const tags = [...new Set([...String(raw ?? '').matchAll(/<([a-zA-Z][\w-]*)(?:\s[^>]*)?>/g)].map((m) => m[1]))]
    const block = [
      `--- ${new Date().toISOString()}`,
      `tags: ${tags.length ? tags.join(', ') : '(none)'}`,
      `sent: ${JSON.stringify(String(sent ?? '').slice(0, DUMP_LIMIT))}`,
      'raw:',
      String(raw ?? '').slice(0, DUMP_LIMIT),
      '',
    ].join('\n')
    appendFileSync(target, block, 'utf8')
  } catch (error) {
    console.warn(`[doubao] 写 ACP 原文诊断失败（${target}）：${String(error?.message || error).slice(0, 200)}`)
  }
}

/**
 * 会话复用键：优先按客户端自己的会话标识分。
 *
 * magpie 把客户端自带的会话头（Claude Code 的 x-claude-code-session-id、
 * Codex 的 session-id、OpenCode 的 x-opencode-session、DSH 的
 * x-deepseek-harness-session-id……）转成 x-magpie-session 传给插件。
 * 按「会话 + 模型」分：同一个对话多轮接得上，切换对话不会串到一条 ACP 会话上。
 * 没有这个头（老版 magpie 或直连）时退回「工作目录 + 模型」。
 * 这个头里若是控制指令（new / acp:<id> / acp:list）就①不当会话标识，退回目录+模型。
 *
 * 子代理（Claude Code 等的 subagent）沿用主对话的 x-magpie-session，自己的 id
 * 在 x-magpie-subagent 头里（magpie 另外传）。带子代理 id 时单独分一条会话——
 * 不分的话子代理的 prompt 会打进主对话那条 ACP 会话，两边上下文串在一起。
 */
/** 提取首条非空 user 消息文本的短哈希。会话键改用前缀后，这里只给「子代理没带 id」时留个可辨认的标记。 */
export function firstUserHash(messages) {
  const text = userQueryOf(stripReminders(firstUserText(messages))) || stripReminders(firstUserText(messages))
  return text ? createHash('sha256').update(text).digest('hex').slice(0, 10) : ''
}

/** 判断是不是上游返回的「会话正忙」（-32901 The session is busy.）。 */
export function isSessionBusy(error) {
  const message = String(error?.message ?? '')
  return /-32901|session is busy/i.test(message)
}

/** 每个 AcpClient 正在占用中的 sessionId 集合，避免并发撞同一条会话。 */
const busyByClient = new WeakMap()

function busySetOf(client) {
  if (!client || typeof client !== 'object') return null
  let set = busyByClient.get(client)
  if (!set) {
    set = new Set()
    busyByClient.set(client, set)
  }
  return set
}

/** 键里用的哈希：模型 + 内容，截断到 32 位够用。 */
function digestOf(model, text) {
  return createHash('sha256').update(`${model}\u0000${text}`).digest('hex').slice(0, 32)
}

/**
 * 会话键：显式头优先；没有头时按「这段对话的第一条用户消息」分。
 *
 * 为什么不是「工作目录 + 模型」：同一目录、同一模型下开第二段对话会接到第一段的
 * ACP 会话上，旧上下文全在（#52「每轮都带着第一次对话的内容」）。
 *
 * 为什么不是「已经定了的前缀」：第一轮只有一个消息，前缀为空；按前缀需要一套
 * 「第一轮记种子、后面几轮别名回来」的机制，真机验证时发现它有个洞——第一轮的
 * 键是所有对话共用的，某段对话先占了那个键之后，后面几段的第一轮直接接进了别人的
 * 会话，而且它们的种子键压根没被记下来，第二轮又各开一条新的（一段对话被劈成两半）。
 *
 * 现在这个定义没有别名、没有时间窗口，只有一条规则：
 *   键 = hash(模型 + 第一条 user 消息)
 * 同一段对话往下聊，第一条消息永远不变 → 命中同一条会话；不同对话开头不同 → 分开。
 * 代价：两段对话如果第一句一字不差（都是「你好」），会共用一条会话；要分开就由客户端
 * 发 `x-magpie-session: new`。
 *
 * 还有一个前提：客户端每轮要带历史。只发当前这一条消息的客户端，每轮算出来都是新键，
 * 每轮会新建一条会话——那种情况设 `DOUBAO_ACP_SESSION_KEY=legacy` 退回共享键。
 */
export function acpSessionKey(request, cwd, model, control = sessionControlOf(request), messages = undefined, options = {}) {
  const sub = String(request?.headers?.get?.('x-magpie-subagent') ?? '').trim().slice(0, 200)
  const tag = sub ? `|sub:${sub}` : ''
  // 不论有没有调用方会话头，键里都必须带工作目录：
  // 同一个客户端会话 id 或同样的第一句话可能出现在不同项目目录下（换项目、复用的
  // 会话头等），键里不带 cwd 就会把 A 目录的豆包会话拿到 B 目录接着用——工具全跑在旧目录里。
  const dir = cwd || ''
  // 显式头永远优先：客户端自己说了是哪段会话，就不用我们猜。
  if (control.kind === 'auto' && control.caller) return `session:${control.caller}${tag}|${dir}|${model}`

  const fallback = `${dir}${tag}|${model}`
  if (options.legacy ?? /^legacy$/i.test(String(process.env.DOUBAO_ACP_SESSION_KEY ?? '').trim())) return fallback

  const list = Array.isArray(messages) ? messages : []
  const first = stripReminders(firstUserText(list))
  const text = userQueryOf(first) || first
  // tag 和目录进哈希：子代理跟主对话即使第一句一样，也必须是两条会话，否则子代理会看到主对话的上下文；
  // 不同项目目录下第一句一样，也不能共用一条会话（否则工作目录会漂）。
  return text ? `s:${digestOf(`${model}${tag}|${normalizeCwd(dir)}`, text)}` : fallback
}

/**
 * 从 messages 里找工作目录（magpie 没传 x-magpie-work-dir 时的兜底）。
 *
 * magpie 会从请求正文解析 Claude Code / Codex / OpenCode 的目录写法，但 DSH
 * 的 runtime-context 是「Current working directory: "C:\\x"」（JSON 引号串），
 * 它认的写法里没有这一种 → 这个头不出现 → ACP 的 cwd 退回 magpie 自己进程的
 * 目录（issue #29 截图里那个 .config\magpie）。这里补一手。
 */
export function workDirInMessages(messages) {
  if (!Array.isArray(messages)) return ''
  const re = /Current working directory:\s*("(?:[^"\\]|\\.)*")/
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i]
    if (!m || m.role !== 'user') continue
    const raw = typeof m.content === 'string'
      ? m.content
      : Array.isArray(m.content) ? m.content.map((p) => (p?.type === 'text' ? String(p.text ?? '') : '')).join('') : ''
    const hit = re.exec(raw)
    if (!hit) continue
    let dir = ''
    try { dir = JSON.parse(hit[1]) } catch { dir = hit[1].slice(1, -1) }
    if (dir && existsSync(dir)) return dir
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

/** 起进程 + 找/建会话（可选在串行链内原子性完成 busy 判定与占位）。失败且是运行时断了就重启进程再试一次。 */
async function prepareSession(deps, cwd, key, attempts = 2, control = { kind: 'auto', caller: '' }, claim = null, probe = null) {
  const run = async () => {
    const sid = await doPrepare(deps, cwd, key, attempts, control, probe)
    return claim ? claim(sid) : sid
  }
  // 同一个 key 的会话准备要串行。
  //
  // 并发两个请求都走到这里时，各自 newSession 会在豆包那边建出两个会话，
  // 后写的那条覆盖 registry，先建的那个就没人记得了——泄漏。串起来之后
  // 第二个会等第一个建完，直接命中 registry（若开启 busyFork，也在同一串行链内判定占用并 fork，关闭竞态窗口）。
  if (!key) return run()
  const previous = sessionChains.get(key) ?? Promise.resolve()
  const current = previous.then(run, run)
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

/** 记住的「之前发过的话」在这轮历史里还找得到吗。找不到就说明客户端那边动了历史。 */
function looksDiverged(remembered, probe) {
  if (!probe?.carriesHistory) return false
  const sent = Array.isArray(remembered?.sent) ? remembered.sent : []
  if (!sent.length) return false
  const prints = probe.prints ?? new Set()
  return !sent.some((fp) => prints.has(fp))
}

/** 把这一轮发的话追加进「发过的话」列表，只留最近 8 条。 */
function nextSent(previous, probe) {
  const list = Array.isArray(previous) ? previous.slice(-8) : []
  const fp = probe?.sent
  if (fp && !list.includes(fp)) list.push(fp)
  return list.slice(-8)
}

async function rememberSent(deps, key, entry) {
  if (!key) return
  const value = { ...entry }
  if (!value.sent?.length) delete value.sent
  await deps.sessions.put(key, value)
}

async function doPrepare(deps, cwd, key, attempts = 2, control = { kind: 'auto', caller: '' }, probe = null) {
  let lastError
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await deps.client.ensureStarted()
      // 显式切到某个已有会话：直接 load，并记到当前键下（之后自动复用会接着它）
      if (control.kind === 'load' && control.sessionId) {
        try {
          await deps.client.loadSession(control.sessionId, cwd)
          if (key) await deps.sessions.put(key, { acpSessionId: control.sessionId, cwd })
          return control.sessionId
        } catch (error) {
          if (isRuntimeGone(error)) throw error
          // 工作目录不一致要如实告诉调用方，而不是含糊地说「会话找不到」
          if (error?.code === 'acp_session_cwd_mismatch' || /different working directory/i.test(String(error?.message || ''))) {
            throw new ProviderError(
              `豆包会话 ${control.sessionId} 不属于当前工作目录 ${cwd}，不能在这里复用。`,
              409, 'acp_session_cwd_mismatch',
            )
          }
          throw new ProviderError(
            `豆包会话 ${control.sessionId} 加载失败：${String(error?.message || error)}`,
            404, 'acp_session_not_found',
          )
        }
      }
      // 显式新建：跳过已记的会话，直接建一个新的并记到当前键下
      if (control.kind !== 'new') {
        const remembered = key ? await deps.sessions.get(key) : undefined
        if (remembered?.acpSessionId) {
          // 记下的工作目录和这次不一致（老版本键里不带目录时会这样）：绝不复用，
          // 否则模型在旧项目目录里干活。
          const dirChanged = remembered.cwd && normalizeCwd(remembered.cwd) !== normalizeCwd(cwd)
          // 历史对不上也不复用。
          //
          // ACP 的上下文在 CLI 那边，我们每轮只发最后一句。客户端那边把历史压掉、
          // 改写或者回退之后，它以为的「上文」和我们发过去的那串话已经不是一个东西了，
          // 继续接在旧会话上，模型会拿被裁掉的版本当上下文（表现为答非所问，而且越跑越偏）。
          // 判断办法：看这一轮带上来的历史里，还认不认得我们之前发过的话。
          const lostTrack = !dirChanged && looksDiverged(remembered, probe)
          if (dirChanged) {
            console.warn(`[doubao] 之前的 ACP 会话 ${remembered.acpSessionId} 属于目录 ${remembered.cwd}，本次工作目录是 ${cwd}，不复用，改开新会话。`)
          } else if (lostTrack) {
            console.warn(`[doubao] 客户端这次带的历史里找不到之前发过的话（可能压缩或改写了），ACP 会话 ${remembered.acpSessionId} 不再接续，改开新会话。`)
          } else {
            try {
              // 会话可能已经被 CLI 那边回收（重启、过太久），load 失败就退回到新建
              await deps.client.loadSession(remembered.acpSessionId, cwd)
              await rememberSent(deps, key, {
                acpSessionId: remembered.acpSessionId,
                cwd,
                sent: nextSent(remembered.sent, probe),
              })
              return remembered.acpSessionId
            } catch (error) {
              // 运行时断了要往外抛，交给外层重试；单纯的「会话没了 / 目录对不上」才退回新建
              if (isRuntimeGone(error)) throw error
              // 退回新建会丢上下文（用户看到的就是「上下文忽然没了」）：打一行日志方便排查
              console.warn(`[doubao] 之前的 ACP 会话 ${remembered.acpSessionId} 加载失败（${String(error?.message || error).slice(0, 200)}），改开新会话。`)
            }
          }
        }
      }
      const created = await deps.client.newSession(cwd)
      const sessionId = created?.sessionId
      if (!sessionId) throw new ProviderError('豆包 CLI 没有返回 sessionId。', 502, 'acp_no_session')
      await rememberSent(deps, key, { acpSessionId: sessionId, cwd, sent: nextSent([], probe) })
      // 第一轮的种子键也记一份：下一轮算出前缀键时靠它接回来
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
/**
 * 空闲多久算卡住。
 *
 * 短对话实测 p90 首字 11 秒、整体 p90 12.7 秒，原来定的 90 秒；但 ACP 跑长任务时
 * 实测首次输出可以在 115 秒之后才来（issue #36：「鹈鹕骑车」这类整页任务
 * 首次输出 57–116 秒不等）。90 秒会被误杀，提到 3 分钟。
 */
export const DEFAULT_IDLE_MS = 180_000

/** 兜底通道默认关：换条路重跑意味着上游会再跑一次，让用户自己决定。 */
function printFallbackEnabled(env = process.env) {
  return /^(1|true|yes|on)$/i.test(String(env.DOUBAO_ACP_PRINT_FALLBACK ?? '').trim())
}

/** 硬上限，防止会话永远挂着。到点了即使还在慢慢爬也收掉。 */
export const DEFAULT_HARD_MS = 10 * 60 * 1000

/**
 * 总时长上限也可以用环境变量改：长工作流任务跑满十分钟也可能还在干活
 * （issue #62）。设 `DOUBAO_ACP_HARD_MS=0` 表示不限时，其余按毫秒算。
 */
function hardMsFromEnv() {
  const raw = String(process.env.DOUBAO_ACP_HARD_MS ?? '').trim()
  if (!raw) return DEFAULT_HARD_MS
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return DEFAULT_HARD_MS
  return value
}

/**
 * 空闲阈值可以被环境变量改：长任务（大批文件、长思考）期间 CLI 可能很久
 * 不推 session/update，默认 3 分钟对那种任务也可能紧（issue #36）。
 * 设 DOUBAO_ACP_IDLE_MS=300000 就是 5 分钟。
 */
function idleMsFromEnv() {
  const value = Number(process.env.DOUBAO_ACP_IDLE_MS)
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_IDLE_MS
}

/**
 * 流静默期间的心跳间隔（默认 15 秒，`DOUBAO_ACP_HEARTBEAT_MS=0` 关闭）。
 *
 * 豆包 CLI 埋头调工具时可能很久不推正文/思考文本，插件这边虽然还在跑，
 * 但客户端（Claude Code 等）读流长时间收不到任何字节，会判成超时未响应。
 * 所以只要距上次下发超过这个间隔，就往 reasoning_content 推一行进度提示，
 * 让流一直有数据；不影响正文（客户端不会把思考当回答）。
 */
export const DEFAULT_HEARTBEAT_MS = 15_000

function heartbeatMsFromEnv() {
  const raw = String(process.env.DOUBAO_ACP_HEARTBEAT_MS ?? '').trim()
  if (!raw) return DEFAULT_HEARTBEAT_MS
  const value = Number(raw)
  if (!Number.isFinite(value) || value < 0) return DEFAULT_HEARTBEAT_MS
  return value
}

export async function chatAcp(deps, input, init = {}) {
  const request = new Request(input, init)
  let body
  try { body = await request.json() }
  catch { return jsonError(new ProviderError('请求体不是合法 JSON。', 400, 'invalid_request')) }

  const model = String(body?.model ?? '')
  const messages = body?.messages
  const control = sessionControlOf(request)

  // 工作目录：先看 magpie 传的头；没有的话（比如 DSH 的「Current working
  // directory: "…"」magpie 不认）从 messages 里自己找；都没有才用进程目录。
  // 退回进程目录时必须留日志：magpie 进程的目录是 ~/.config/magpie，
  // 静默退回去的话模型就在插件自己的目录里读写，而且没人知道为什么。
  const headerDir = workDirOf(request, '')
  const messageDir = headerDir ? '' : workDirInMessages(messages)
  const cwd = headerDir || messageDir || process.cwd()
  if (!headerDir && !messageDir) {
    console.warn(`[doubao] 请求里没有有效的工作目录（x-magpie-work-dir 缺失或目录不存在），本次退回进程目录 ${cwd}。`)
  }

  // 查看会话模式：不建会话、不发 prompt，只把当前工作目录下的豆包会话列出来。
  if (control.kind === 'list') {
    try {
      const sessions = await deps.client.listSessions(cwd)
      return listReply({
        id: `chatcmpl-acp-${randomUUID().replaceAll('-', '').slice(0, 12)}`,
        created: Math.floor(Date.now() / 1000),
        model, sessions, cwd,
      })
    } catch (error) {
      return jsonError(error)
    }
  }

  const text = lastUserText(messages)
  if (!text.trim()) {
    return jsonError(new ProviderError('ACP 模式需要至少一条 user 消息，且内容不能为空。', 400, 'invalid_request'))
  }

  // 会话键：客户端带了会话头就用它，没带就按第一条 user 消息算（见 acpSessionKey）。
  // keyOf 可以返回字符串，也可以返回 { key }（多包一层是为了以后加别的键维度）。
  const planned = deps.keyOf
    ? deps.keyOf(cwd, model, control, messages)
    : acpSessionKey(request, cwd, model, control, messages)
  const key = typeof planned === 'string' ? planned : planned.key
  // 这一轮要发出去的那句话 + 客户端带上来的历史指纹：复用旧会话之前拿它对一对，
  // 看客户端的历史是不是被压缩/改写过了（见 doPrepare 里的 lostTrack）。
  const probe = { ...historyProbe(messages), sent: textFingerprint(text) }
  const signal = init.signal ?? request.signal
  const requestedEffort = effortOf(body, request)
  const fallbackEffort = normalizeEffort(deps.defaultEffort) ?? defaultEffortFromEnv()
  const isDefaultEffort = requestedEffort === undefined && Boolean(fallbackEffort)
  const effort = requestedEffort ?? fallbackEffort

  // 客户端已经断了就别费劲起进程、建会话了。
  if (signal?.aborted) {
    return jsonError(Object.assign(new Error('请求已取消。'), { status: 499, code: 'client_closed_request' }))
  }

  const busy = deps.busyFork ? busySetOf(deps.client) : null
  let heldSessionId = null
  const holdBusy = (sid) => {
    if (!busy || !sid) return
    if (heldSessionId && heldSessionId !== sid) busy.delete(heldSessionId)
    busy.add(sid)
    heldSessionId = sid
  }
  const releaseBusy = () => {
    if (!busy || !heldSessionId) return
    busy.delete(heldSessionId)
    heldSessionId = null
  }

  const claimSession = async (sid) => {
    if (!busy) return sid
    let target = sid
    if (control.kind !== 'load' && busy.has(target)) {
      const forked = await deps.client.newSession(cwd)
      if (!forked?.sessionId) throw new ProviderError('豆包 CLI 没有返回 sessionId。', 502, 'acp_no_session')
      target = forked.sessionId
      // fork 出来的会话要写回登记表，否则它既不会被下一轮复用、也没人回收，
      // 在豆包那边就是一条越攒越多的死会话。
      if (key) await deps.sessions.put(key, { acpSessionId: target, cwd })
    }
    holdBusy(target)
    return target
  }

  let sessionId
  try {
    sessionId = await prepareSession(deps, cwd, key, 2, control, busy ? claimSession : null, probe)
    try {
      await applySessionOptions(deps, sessionId, model, effort, effort !== undefined, isDefaultEffort)
    } catch (error) {
      if (busy && isSessionBusy(error) && control.kind !== 'load') {
        const forked = await deps.client.newSession(cwd)
        if (!forked?.sessionId) throw error
        sessionId = forked.sessionId
        if (key) await deps.sessions.put(key, { acpSessionId: sessionId, cwd })
        holdBusy(sessionId)
        await applySessionOptions(deps, sessionId, model, effort, effort !== undefined, isDefaultEffort)
      } else {
        throw error
      }
    }
  } catch (error) {
    releaseBusy()
    // 连会话都没建起来（握手失败、CLI 状态坏了）：如果开了兜底，换 `doubao -p` 把这一轮跑完。
    const prompt = promptFromHistory(messages)
    const exe = deps.printExe ?? deps.client?.exe
    if (prompt.trim() && exe && (deps.printFallback ?? printFallbackEnabled())) {
      const fallbackId = `chatcmpl-acp-${randomUUID().replaceAll('-', '').slice(0, 12)}`
      console.warn(`[doubao] ACP 建会话失败（${String(error?.message || error).slice(0, 200)}），改用 doubao -p 兜底。`)
      return printFallbackReply({
        id: fallbackId,
        created: Math.floor(Date.now() / 1000),
        model,
        exe,
        args: deps.printArgs ?? null,
        cwd,
        prompt,
        timeoutMs: deps.hardMs ?? hardMsFromEnv(),
        signal: init.signal ?? request.signal,
      })
    }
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
      let unsubscribeActivity = () => {}
      let promptRetried = false
      const seenToolLines = new Set()
      // 最后一条工具进度：硬超时的时候带进错误里，好知道卡在哪（issue #62）
      let lastToolLine = ''
      // 用对象持有，重试时会换 sessionId，闭包里得看到新值
      const ctx = { sessionId }
      const startedAt = Date.now()
      let firstAt = 0
      const idleMs = deps.idleMs ?? idleMsFromEnv()
      const hardMs = deps.hardMs ?? hardMsFromEnv()
      const heartbeatMs = deps.heartbeatMs ?? heartbeatMsFromEnv()
      let heartbeatTimer = null
      let lastPushAt = Date.now()

      const push = (payload) => {
        if (closed) return
        controller.enqueue(encode.encode(`data: ${JSON.stringify(payload)}\n\n`))
        lastPushAt = Date.now()
        armHeartbeat()
      }

      /**
       * 心跳只在「距上次下发已经超过 heartbeatMs」时补一行 thinking 文本。
       * 正常出字/思考/工具进度都会重置计时，不会额外刷屏。
       */
      const armHeartbeat = () => {
        if (heartbeatTimer) { clearTimeout(heartbeatTimer); heartbeatTimer = null }
        if (!heartbeatMs || closed) return
        heartbeatTimer = setTimeout(() => {
          heartbeatTimer = null
          if (closed) return
          const waited = Math.max(1, Math.round((Date.now() - lastPushAt) / 1000))
          push({
            id, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: { reasoning_content: `[豆包 CLI 仍在执行…已等待 ${waited}s]\n` }, finish_reason: null }],
          })
        }, heartbeatMs)
        heartbeatTimer.unref?.()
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
       * 干活，不该打断。真卡住了（一个字都没有、超过空闲阈值）才收掉，并通知 CLI
       * 取消，免得我们这边关了流它还在后台白跑。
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
        // 「还在动」的旁路：CLI 发 fs/read_text_file 来等我们回话（处理期间
        // 不会有 session/update），只盯 update 会被误判成卡住（issue #36）。
        unsubscribeActivity?.()
        unsubscribeActivity = deps.client.onActivity?.(() => armIdle()) ?? (() => {})
        unsubscribe = deps.client.onUpdate((params) => {
          if (params?.sessionId && params.sessionId !== ctx.sessionId) return
          const update = params?.update
          if (!update) return
          // 任何 update 都算「还在动」，包括工具调用——工具跑起来可能几十秒没文本
          armIdle()
          if (update.sessionUpdate === 'agent_message_chunk') {
            const piece = update.content?.text ?? ''
            if (piece) {
              if (!firstAt) firstAt = Date.now()
              chars += piece.length
              delta(piece)
            }
          }
          // 思考过程单独走 reasoning_content 字段：正文不掺思考，但也不丢
          if (update.sessionUpdate === 'agent_thought_chunk') {
            const piece = update.content?.text ?? ''
            if (piece) {
              push({
                id, object: 'chat.completion.chunk', created, model,
                choices: [{ index: 0, delta: { reasoning_content: piece }, finish_reason: null }],
              })
            }
          }
          // 工具事件不转成 tool_calls（见文件头说明）；开启 toolProgress 时把简短进度推到思考流
          if (/tool_call/.test(update.sessionUpdate ?? '')) {
            if (deps.toolProgress) {
              const line = formatToolProgress(update)
              if (line) {
                const callKey = `${update.toolCallId ?? ''}|${line}`
                if (!seenToolLines.has(callKey)) {
                  seenToolLines.add(callKey)
                  if (seenToolLines.size > 200) seenToolLines.clear()
                  lastToolLine = line.trim()
                  push({
                    id, object: 'chat.completion.chunk', created, model,
                    choices: [{ index: 0, delta: { reasoning_content: line }, finish_reason: null }],
                  })
                }
              }
            }
            if (deps.onToolCall) {
              try { deps.onToolCall(update) } catch { /* 旁路失败不该影响主流程 */ }
            }
          }
        })
      }
      attach()

      const cleanup = () => {
        if (idleTimer) { clearTimeout(idleTimer); idleTimer = null }
        if (heartbeatTimer) { clearTimeout(heartbeatTimer); heartbeatTimer = null }
        unsubscribe()
        unsubscribeActivity?.()
        releaseBusy()
        if (!closed) { closed = true; try { controller.close() } catch { /* 已关闭 */ } }
      }

      // 客户端断开：不等上游，直接把流关掉
      const onAbort = () => { cleanup() }
      signal?.addEventListener?.('abort', onAbort, { once: true })

      armIdle()
      armHeartbeat()

      /**
       * 发一轮 prompt，并把「硬超时」处理掉：到点先 `session/cancel` 通知 CLI 停，
       * 再把错误抛出去并带上最后一条工具进度。
       *
       * 不发 cancel 的话，我们这边已经报错关了流，CLI 还在后台接着跑——用户看到的
       * 是「报错了但豆包还在动」，额度还在烧（issue #62）。
       */
      const runPrompt = async (sid) => {
        try {
          return await deps.client.prompt(sid, text, hardMs)
        } catch (error) {
          if (error?.code !== 'acp_timeout') throw error
          try { deps.client.cancel?.(sid) } catch { /* 取消失败也要把错误抛出去 */ }
          const tail = lastToolLine ? ` 最后一条工具进度：${lastToolLine}` : ''
          throw new ProviderError(`${String(error.message || error)}${tail}`, error.status ?? 504, 'acp_timeout')
        }
      }

      /**
       * 兜底：换 `doubao -p` 把这一轮重做完，边收边当正文发出去。
       *
       * 只在 ACP 一个字都没吐出来时才会走到这里。失败就报错——兜底再失败就没别的手段了，
       * 而且要让调用方看到两条通道各自的原因。
       */
      const runPrintFallback = async (cause) => {
        const prompt = promptFromHistory(messages)
        if (!prompt.trim()) throw cause
        const exe = deps.printExe ?? deps.client?.exe
        if (!exe) throw cause
        try {
          for await (const piece of streamPrint({ exe, cwd, prompt, timeoutMs: hardMs, args: deps.printArgs ?? null })) {
            if (closed) break
            if (!piece) continue
            chars += piece.length
            armIdle()
            delta(piece)
          }
        } catch (fallbackError) {
          throw new ProviderError(
            `豆包 CLI 这条路走不通（${String(cause?.message || cause).slice(0, 200)}），兜底通道也没成功（${String(fallbackError?.message || fallbackError).slice(0, 200)}）。`,
            502, 'acp_unavailable',
          )
        }
      }

      try {
        let result
        try {
          result = await runPrompt(ctx.sessionId)
        } catch (error) {
          // 运行时在生成途中断了，而且一个字都还没推出去：这时候重试是安全的
          // （不会重复输出）。已经推过内容的就只报错，不能重来。
          if (isRuntimeGone(error) && chars === 0 && !promptRetried && !closed) {
            promptRetried = true
            unsubscribe()
            releaseBusy()
            deps.client.stop()
            await new Promise((resolve) => setTimeout(resolve, 800))
            ctx.sessionId = await prepareSession(deps, cwd, key, 2, control, busy ? claimSession : null, probe)
            await applySessionOptions(deps, ctx.sessionId, model, effort, effort !== undefined, isDefaultEffort)
            attach()
            armIdle()
            result = await runPrompt(ctx.sessionId)
          } else if (deps.busyFork && isSessionBusy(error) && chars === 0 && !promptRetried && !closed && control.kind !== 'load') {
            promptRetried = true
            unsubscribe()
            const forked = await deps.client.newSession(cwd)
            if (!forked?.sessionId) throw error
            ctx.sessionId = forked.sessionId
            if (key) await deps.sessions.put(key, { acpSessionId: ctx.sessionId, cwd })
            holdBusy(ctx.sessionId)
            await applySessionOptions(deps, ctx.sessionId, model, effort, effort !== undefined, isDefaultEffort)
            attach()
            armIdle()
            result = await runPrompt(ctx.sessionId)
          } else if (chars === 0 && !closed && (deps.printFallback ?? printFallbackEnabled())) {
            // 两条 ACP 路都走不通，但一个字都还没发出去：换 `doubao -p` 把这一轮做完。
            // 已经推过内容就不行了——重跑会把同一轮输出两遍。
            await runPrintFallback(error)
            result = { stopReason: 'end_turn' }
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
          // 回传本轮实际使用的豆包会话 id，调用方可用它查看/切换会话
          doubao_session_id: ctx.sessionId,
        })
        if (!closed) controller.enqueue(encode.encode('data: [DONE]\n\n'))
        try {
          ledger.record({ model, chan: 'cli', dur: Date.now() - startedAt, ttft: firstAt ? firstAt - startedAt : null, res: 'ok' })
        } catch { /* 流水失败不影响结果 */ }
        cleanup()
      } catch (error) {
        // 已经推过内容就不能再改状态码了，只能在流里给一个 error 帧
        try {
          ledger.record({ model, chan: 'cli', dur: Date.now() - startedAt, ttft: firstAt ? firstAt - startedAt : null, res: 'error', note: String(error?.code || 'error').slice(0, 40) })
        } catch { /* 同上 */ }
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
      // 回传本轮实际使用的豆包会话 id，调用方可据此查看或切换
      'x-doubao-session': sessionId,
    },
  })
}

/**
 * 兜底通道的 SSE：`doubao -p` 的 stdout 当正文流出去。
 *
 * 只有连会话都没建起来（握手失败、CLI 状态坏了）才会走到这里，所以没有工具事件、
 * 没有思考块，只有一段文本。形状仍按 OpenAI 的 chunk 走，客户端不用区分。
 */
function printFallbackReply({ id, created, model, exe, args, cwd, prompt, timeoutMs, signal }) {
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    async start(controller) {
      let closed = false
      const send = (payload) => {
        if (closed) return
        try { controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)) } catch { closed = true }
      }
      const onAbort = () => { closed = true }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      try {
        for await (const piece of streamPrint({ exe, args: args ?? null, cwd, prompt, timeoutMs })) {
          if (closed) break
          if (!piece) continue
          send({
            id, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: { content: piece }, finish_reason: null }],
          })
        }
        if (!closed) {
          send({
            id, object: 'chat.completion.chunk', created, model,
            choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
          })
          try { controller.enqueue(encoder.encode('data: [DONE]\n\n')) } catch { /* 已断 */ }
        }
      } catch (error) {
        send({
          error: {
            message: String(error?.message || error),
            type: error?.code || 'acp_print_failed',
            code: error?.code || 'acp_print_failed',
          },
        })
      } finally {
        closed = true
        try { controller.close() } catch { /* 已关 */ }
      }
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' },
  })
}

/**
 * 会话列表的 SSE 回复（查看会话模式）。
 *
 * magpie 对插件只认流式 SSE（非流式 JSON 会被判成 "did not stream"），
 * 所以这里也按 SSE 发：正文是一段人读的会话清单，最后一个 chunk 带
 * `doubao_sessions` 结构化列表，便于脚本读取。
 */
function listReply({ id, created, model, sessions, cwd }) {
  const lines = sessions.map((s) => {
    const title = s.title || '未命名会话'
    const at = s.updatedAt ? String(s.updatedAt).slice(0, 16).replace('T', ' ').replace('Z', '') : ''
    return `- ${s.sessionId}  ${title}${at ? `  (${at})` : ''}`
  })
  const content = lines.length
    ? `当前工作目录 ${cwd} 下的豆包会话（${sessions.length} 个）：\n${lines.join('\n')}`
    : `当前工作目录 ${cwd} 下没有豆包会话。`
  const encoder = new TextEncoder()
  const stream = new ReadableStream({
    start(controller) {
      const send = (payload) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
      send({
        id, object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
        doubao_sessions: sessions,
      })
      send({
        id, object: 'chat.completion.chunk', created, model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
      })
      controller.enqueue(encoder.encode('data: [DONE]\n\n'))
      controller.close()
    },
  })
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive' },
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

export const _internal = { usageOf, workDirOf, lastUserText, sessionControlOf }
