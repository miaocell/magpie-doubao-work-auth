/**
 * 豆包 CLI 的 ACP 客户端。
 *
 * 为什么要有这条路：网页反代拿到的模型跑在服务端的 Linux 沙箱里，读不到本机
 * 文件（issue #21/#28/#29）。`doubao acp serve` 是本地进程，session 接受 cwd，
 * 工具（read/write/bash）在本机执行——实测模型真能读到我们指定的目录。
 *
 * 协议是 JSON-RPC 2.0，按行分隔，走子进程的 stdin/stdout。三件事要分清：
 *
 *   1. 我们发出去的请求（有 id，等 result）
 *   2. 服务端发来的通知（有 method、没 id，不等回复）
 *   3. 服务端发来的请求（有 method、有 id，要我们回）
 *
 * 第 3 类里最重要的是 `session/request_permission`：模型要改文件、跑命令时，
 * 得我们批准。默认策略是不批准（见 decidePermission），交给调用方定。
 *
 * 会话可以在另一个进程里 load 回来（实测过），所以这个客户端不需要常驻——
 * 空闲一段时间就退出，下次用的时候重启，靠 sessionId 续上。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { ProviderError } from './errors.mjs'

/** 空闲这么久就把子进程收掉。ACP 启动很快（实测 1-2 秒），不值得一直挂着占内存。 */
const IDLE_EXIT_MS = 5 * 60 * 1000

/** 单条请求的默认超时。prompt 走自己的空闲超时，这个只兜住 initialize 之类的短请求。 */
const DEFAULT_TIMEOUT_MS = 120_000

/** spawn 到 initialize 应答之间最多等多久 */
const START_TIMEOUT_MS = 30_000

/** 单条消息的上限。正常消息远小于这个数，超过说明协议层出问题了。 */
const MAX_BUFFER = 8 * 1024 * 1024

/**
 * 找豆包 CLI 的可执行文件。
 *
 * 官方 npm 包会装到 %LOCALAPPDATA%\doubao_cli\app\current\，但本机那次安装
 * 因为缺 C:\Windows\System32\tar.exe 失败了，是手工解压的。所以这里既看
 * 标准位置，也允许用环境变量指定。
 */
export function findCli() {
  const candidates = []
  if (process.env.DOUBAO_CLI_PATH) candidates.push(process.env.DOUBAO_CLI_PATH)
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA
    if (local) candidates.push(join(local, 'doubao_cli', 'app', 'current', 'doubao.exe'))
  } else if (process.platform === 'darwin') {
    candidates.push(join(process.env.HOME || '', 'Library/Application Support/doubao_cli/app/current/doubao'))
  } else {
    const data = process.env.XDG_DATA_HOME || join(process.env.HOME || '', '.local/share')
    candidates.push(join(data, 'doubao_cli/app/current/doubao'))
  }
  for (const path of candidates) {
    if (path && existsSync(path)) return path
  }
  return undefined
}

/** CLI 是否可用。不可用时 ACP 相关的模型不该出现在列表里，而不是请求时报错。 */
export function cliAvailable() {
  return Boolean(findCli())
}

/**
 * 一次 ACP 会话进程。
 *
 * 生命周期：ensureStarted() 按需起，idle 计时器到点收掉。崩溃后下一次请求会
 * 重新起进程，已建立的 sessionId 靠 session/load 续上。
 */
export class AcpClient {
  constructor(options = {}) {
    this.exe = options.exe || findCli()
    // 正常的调用是 `doubao acp serve`。留出 args 是为了测试时能用假 agent 顶替，
    // 不必真的起一个 72MB 的豆包 CLI。
    this.args = options.args ?? ['acp', 'serve']
    this.cwd = options.cwd
    this.idleMs = options.idleMs ?? IDLE_EXIT_MS
    this.child = null
    this.buffer = ''
    this.nextId = 1
    this.pending = new Map()
    this.updateListeners = new Set()
    this.requestHandler = options.requestHandler
    this.starting = null
    this.idleTimer = null
    this.stopping = false
    this.initialized = false
    this.agentInfo = null
  }

  /** 起进程并握手。并发调用共用同一次启动。 */
  async ensureStarted() {
    if (this.child && this.initialized) {
      this.touch()
      return this
    }
    if (this.starting) return this.starting
    this.starting = this.#start().finally(() => { this.starting = null })
    return this.starting
  }

  async #start() {
    if (!this.exe) {
      throw new ProviderError(
        '没找到豆包 CLI。装好后 ACP 模式的模型才会出现：npm i -g @bytedance/doubao-cli，或者用 DOUBAO_CLI_PATH 指定可执行文件路径。',
        503, 'acp_cli_missing',
      )
    }

    const child = spawn(this.exe, this.args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    this.buffer = ''
    this.stopping = false

    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => this.#onData(chunk))
    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk) => {
      // CLI 启动时会往 stderr 打「正在拉取必要资源」，不是错误
      const text = String(chunk).trim()
      if (text && !/正在拉取必要资源/.test(text)) this.lastStderr = text.slice(0, 500)
    })

    const onGone = (reason) => {
      const wasChild = this.child === child
      this.child = null
      this.initialized = false
      this.#rejectPending(
        `豆包 CLI 进程退出了（${reason}）${this.lastStderr ? `：${this.lastStderr}` : ''}`,
        'acp_exit',
      )
      if (wasChild && !this.stopping) this.lastExit = reason
    }
    child.on('error', (error) => onGone(String(error?.message || error)))
    child.on('exit', (code, signal) => onGone(signal ? `signal ${signal}` : `code ${code}`))

    try {
      const info = await this.request('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'magpie-doubao-work-auth', version: '0.5.6' },
        // 我们实现了 fs 能力（读写由本进程代理），terminal 没有实现，
        // 声明成 false 让 CLI 自己想办法跑命令，别指望我们提供终端。
        clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      }, START_TIMEOUT_MS)

      this.initialized = true
      this.agentInfo = info?.agentInfo ?? null
      this.capabilities = info?.agentCapabilities ?? {}
      this.touch()
      return this
    } catch (error) {
      // initialize 失败（超时、CLI 崩了、参数被拒）时，这个进程没法用，
      // 必须收掉。之前没清，下次 ensureStarted 会再 spawn 一个，旧的泄漏在
      // 后台一直跑——724MB 的进程多堆几个就麻烦了。
      try { child.kill() } catch { /* 已经没了 */ }
      if (this.child === child) this.child = null
      this.initialized = false
      throw error
    }
  }

  /** 每次有活动就重置空闲计时器 */
  touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer)
    if (!this.idleMs) return
    this.idleTimer = setTimeout(() => this.stop(), this.idleMs)
    this.idleTimer.unref?.()
  }

  #onData(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try { message = JSON.parse(line) }
      catch { continue } // CLI 偶尔往 stdout 打非 JSON 的东西，忽略
      this.#dispatch(message)
    }
    // 兜底：如果吐了一堆没有换行的东西，buffer 会一直涨。
    // 正常情况下每条消息都有换行，超过 8MB 说明上游出了异常，
    // 丢掉并报错，别把整个进程的内存拖垮。
    if (this.buffer.length > MAX_BUFFER) {
      this.buffer = ''
      this.#rejectPending('豆包 CLI 输出了异常长的数据，已断开重连。', 'acp_protocol_error')
    }
  }

  #dispatch(message) {
    // 服务端发来的请求：有 method 也有 id，必须回
    if (message.method && message.id !== undefined) {
      this.touch()
      this.#handleServerRequest(message)
      return
    }
    // 通知：有 method 没 id
    if (message.method) {
      this.touch()
      for (const listener of this.updateListeners) {
        try { listener(message.params) } catch { /* 监听方自己出错不该影响协议 */ }
      }
      return
    }
    // 响应
    const entry = this.pending.get(message.id)
    if (!entry) return
    this.pending.delete(message.id)
    clearTimeout(entry.timer)
    this.touch()
    if (message.error) {
      entry.reject(translateAcpError(message.error))
    } else {
      entry.resolve(message.result)
    }
  }

  async #handleServerRequest(message) {
    const { method, id, params } = message
    let result
    try {
      result = await this.#serveRequest(method, params)
    } catch (error) {
      this.#send({ jsonrpc: '2.0', id, error: { code: -32000, message: String(error?.message || error) } })
      return
    }
    if (result === UNHANDLED) {
      this.#send({ jsonrpc: '2.0', id, error: { code: -32601, message: `不支持的方法：${method}` } })
      return
    }
    this.#send({ jsonrpc: '2.0', id, result: result ?? null })
  }

  async #serveRequest(method, params) {
    if (!this.requestHandler) return UNHANDLED
    return this.requestHandler(method, params)
  }

  #send(object) {
    if (!this.child?.stdin?.writable) return
    this.child.stdin.write(`${JSON.stringify(object)}\n`)
  }

  /** 发一条请求并等结果 */
  request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new ProviderError('豆包 CLI 进程不可用。', 502, 'acp_unavailable'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new ProviderError(
          `豆包 CLI 在 ${Math.round(timeoutMs / 1000)} 秒内没有完成 ${method}。`,
          504, 'acp_timeout',
        ))
      }, timeoutMs)
      timer.unref?.()
      this.pending.set(id, { resolve, reject, timer })
      this.#send({ jsonrpc: '2.0', id, method, params })
      this.touch()
    })
  }

  /** 订阅 session/update 之类的通知 */
  onUpdate(listener) {
    this.updateListeners.add(listener)
    return () => this.updateListeners.delete(listener)
  }

  /** 建新会话。cwd 必须是已存在的目录，否则 CLI 会拒。 */
  async newSession(cwd = this.cwd, options = {}) {
    await this.ensureStarted()
    return this.request('session/new', {
      cwd: cwd || process.cwd(),
      mcpServers: options.mcpServers ?? [],
    })
  }

  /** 复活一个已有会话。跨进程可用（实测过）。 */
  async loadSession(sessionId, cwd = this.cwd, options = {}) {
    await this.ensureStarted()
    return this.request('session/load', {
      sessionId,
      cwd: cwd || process.cwd(),
      mcpServers: options.mcpServers ?? [],
    })
  }

  /** 发一条消息。内容通过 onUpdate 流式回来，这里只等最终 stopReason。 */
  async prompt(sessionId, text, timeoutMs = DEFAULT_TIMEOUT_MS) {
    await this.ensureStarted()
    return this.request('session/prompt', {
      sessionId,
      prompt: [{ type: 'text', text }],
    }, timeoutMs)
  }

  /**
   * 取消正在进行的生成。
   *
   * ACP 里 `session/cancel` 是通知不是请求（不等回复），所以发完就返回。
   * 空闲超时用它把上游真停掉，不然我们这边关了流，CLI 还在白跑。
   */
  cancel(sessionId) {
    if (!this.child?.stdin?.writable) return
    this.#send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } })
  }

  /** 设权限模式：ask_always / ask_risky / always_allow；mode：default/auto/bypass_permissions/plan */
  async setSessionMode(sessionId, modeId) {
    await this.ensureStarted()
    return this.request('session/set_mode', { sessionId, modeId })
  }

  /** 收掉子进程。之后再用会重新起。 */
  stop() {
    if (this.idleTimer) { clearTimeout(this.idleTimer); this.idleTimer = null }
    if (!this.child) {
      // child 已经没了但 pending 还在（比如进程被外部杀掉、exit 事件还没来），
      // 这里补一刀，免得调用方一直等到超时。
      this.#rejectPending('豆包 CLI 已停止。')
      return
    }
    this.stopping = true
    const child = this.child
    this.child = null
    this.initialized = false
    // 先 reject 再 kill：kill 之后 exit 事件是异步的，这段时间里 pending 的
    // 调用方会白等。主动 reject 掉，语义上是「我们主动停的」。
    this.#rejectPending('豆包 CLI 已停止。')
    try { child.kill() } catch { /* 已经没了 */ }
  }

  /** 把所有挂着的请求拒掉。重复调用安全。 */
  #rejectPending(reason, code = 'acp_unavailable') {
    if (!this.pending.size) return
    for (const [, entry] of this.pending) {
      clearTimeout(entry.timer)
      entry.reject(new ProviderError(reason, 502, code))
    }
    this.pending.clear()
  }
}

const UNHANDLED = Symbol('unhandled')

/**
 * 把 ACP 的错误码翻成我们自己的。
 *
 * 目前实测到的只有两种：-32602 参数不对、-32000 需要登录。
 * 其余按原文透出，别猜。
 */
export function translateAcpError(error) {
  const code = error?.code
  const message = String(error?.message ?? '')
  if (/Authentication required/i.test(message)) {
    return Object.assign(
      new ProviderError(
        '豆包 CLI 还没登录。在终端运行 doubao login 扫码后重试（ACP 走 CLI 自己的登录，和网页端 Cookie 不通用）。',
        401, 'acp_login_required',
      ),
      { acpCode: code },
    )
  }
  if (code === -32602) {
    return Object.assign(new ProviderError(`豆包 CLI 拒绝了参数：${message}`, 400, 'acp_invalid_params'), { acpCode: code })
  }
  return Object.assign(new ProviderError(`豆包 CLI 报错：${message || '未知错误'}（${code}）`, 502, 'acp_error'), { acpCode: code })
}

/**
 * 默认的授权决策：一律拒绝。
 *
 * 按「有副作用的事默认不做」的约定，插件不替用户点同意。调用方要么自己实现
 * requestHandler 里的 session/request_permission，要么先设成 always_allow。
 * read 类不触发授权（实测），所以拒绝不影响读文件。
 */
export function denyPermission() {
  return { outcome: { outcome: 'cancelled' } }
}

/** 批准一次 */
export function allowPermission(optionId = 'allow_once') {
  return { outcome: { outcome: 'selected', optionId } }
}

export const _internal = { UNHANDLED }
