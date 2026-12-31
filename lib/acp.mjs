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
import { join, posix, resolve, win32 } from 'node:path'
import { ProviderError } from './errors.mjs'

/**
 * 归一化工作目录，用来比较「是不是同一个目录」。
 *
 * Windows 上路径大小写不敏感、正反斜杠都可能出现、结尾可能带分隔符，
 * 直接字符串比较会把 D:\work\x 和 d:/work/x/ 当成两个目录。
 */
export function normalizeCwd(dir) {
  const text = String(dir ?? '').trim()
  if (!text) return ''
  let out
  try { out = resolve(text) } catch { out = text }
  return process.platform === 'win32' ? out.toLowerCase() : out
}

/** 空闲这么久就把子进程收掉。ACP 启动很快（实测 1-2 秒），不值得一直挂着占内存。 */
const IDLE_EXIT_MS = 5 * 60 * 1000

/** 单条请求的默认超时。prompt 走自己的空闲超时，这个只兜住 initialize 之类的短请求。 */
const DEFAULT_TIMEOUT_MS = 120_000

/** spawn 到 initialize 应答之间最多等多久 */
const START_TIMEOUT_MS = 30_000

/** 单条消息的上限。正常消息远小于这个数，超过说明协议层出问题了。 */
const MAX_BUFFER = 8 * 1024 * 1024

/**
 * 起 CLI 进程用的 spawn 选项。
 *
 * POSIX 上用 detached 让子进程自己当进程组组长：豆包 CLI 的 `--type=service` 是
 * 「每用户会话一份」的共享服务，只 kill 主进程会把它留成孤儿，下一个账号的 client
 * 会连上去、用旧账号出票（#57）。成了组长之后 `process.kill(-pid)` 才能整组收掉。
 * Windows 走 `taskkill /T /F`，那里 detached 反而会让子进程脱离控制台，不能开。
 */
export function spawnOptionsFor(env, platform = process.platform) {
  return {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: platform !== 'win32',
    // 有覆盖项才传 env，并且要在父环境上合并：整个替换会把 PATH 之类全丢掉。
    // 没传就保持不写 env，子进程原样继承父进程环境。
    ...(env ? { env: { ...process.env, ...env } } : {}),
  }
}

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
    // 「还在动」的旁路监听：收到 CLI 的通知、服务端请求、请求应答都触发。
    // chat 层拿它重置空闲计时器——CLI 发 fs/read_text_file 来等我们回话时
    // 不会有 session/update，只订 update 的话会被误判成卡住（issue #36）。
    this.activityListeners = new Set()
    this.requestHandler = options.requestHandler
    this.starting = null
    this.idleTimer = null
    this.stopping = false
    this.initialized = false
    this.agentInfo = null
    // 本进程里已经打开的会话。真实的 CLI 不允许对「已在本进程打开的会话」
    // 再 session/load，会回 -32901 The session is busy.；而 chat 层每轮都会
    // load 一次还记得的会话。不认这个集合的话每轮 load 都失败、退回 newSession，
    // 豆包那边就每轮多一个空的新会话，上下文全丢（issue #40）。
    this.openSessions = new Set()
    // spawn 时合并进 process.env 的覆盖项。按账号隔离 CLI 数据根靠它：
    // USERPROFILE 等变量决定进程读写哪个目录。null 表示原样继承父进程环境（老行为）。
    this.env = options.env ?? null
    // 仅做标识/日志，不参与协议；上层拿它认领这个 client 绑的是哪个隔离数据根。
    this.dataRoot = options.dataRoot ?? null
    // 会话 → 该会话可选模型列表（session/new、session/load 的返回里才带）。
    // 用来在每轮对话前把请求里的 acp-* 模型 id 翻成 CLI 原生 id 再切过去；
    // 不记的话复用的会话永远停在 CLI 默认模型。
    this.sessionModels = new Map()
    // 会话 → 工作目录。授权判定要知道「这个改动是不是在项目里」，
    // 而 session/request_permission 只带 sessionId，不带路径范围。
    this.sessionCwd = new Map()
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

    const child = spawn(this.exe, this.args, spawnOptionsFor(this.env))
    this.child = child
    // POSIX 上这个子进程是进程组组长（spawnOptionsFor 里的 detached），
    // 之后就能 process.kill(-pid) 把 --type=service 那些子进程一起收掉（#57）。
    this.groupLeader = process.platform !== 'win32'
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
      // 进程没了，它开着的会话当然也没了：换新进程后得重新 load
      if (wasChild) {
        this.openSessions.clear()
        this.sessionModels.clear()
        this.sessionCwd.clear()
      }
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
      this.#activity()
      this.#handleServerRequest(message)
      return
    }
    // 通知：有 method 没 id
    if (message.method) {
      this.touch()
      this.#activity()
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
    this.#activity()
    if (message.error) {
      entry.reject(translateAcpError(message.error))
    } else {
      entry.resolve(message.result)
    }
  }

  #activity() {
    for (const listener of this.activityListeners) {
      try { listener() } catch { /* 监听方出错不该影响协议 */ }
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
    // 第三个参数把 client 自己交出去：授权判定要知道请求来自哪个会话、
    // 那个会话的工作目录是什么。
    return this.requestHandler(method, params, this)
  }

  #send(object) {
    if (!this.child?.stdin?.writable) return
    this.child.stdin.write(`${JSON.stringify(object)}\n`)
  }

  /**
   * 发一条请求并等结果。
   *
   * timeoutMs <= 0 表示不限时：长工作流任务跑满十分钟也可能还在干活，
   * 要能把上限关掉（issue #62）。
   */
  request(method, params, timeoutMs = DEFAULT_TIMEOUT_MS) {
    if (!this.child?.stdin?.writable) {
      return Promise.reject(new ProviderError('豆包 CLI 进程不可用。', 502, 'acp_unavailable'))
    }
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs > 0
        ? setTimeout(() => {
          this.pending.delete(id)
          reject(new ProviderError(
            `豆包 CLI 在 ${Math.round(timeoutMs / 1000)} 秒内没有完成 ${method}。`,
            504, 'acp_timeout',
          ))
        }, timeoutMs)
        : null
      timer?.unref?.()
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

  /**
   * 订阅「这个进程还在动」——任何通知、服务端请求、请求应答都会触发。
   * 和 onUpdate 的区别：onUpdate 只收 session/update，这里收的是协议层的一切。
   */
  onActivity(listener) {
    this.activityListeners.add(listener)
    return () => this.activityListeners.delete(listener)
  }

  /** 建新会话。cwd 必须是已存在的目录，否则 CLI 会拒。 */
  async newSession(cwd = this.cwd, options = {}) {
    await this.ensureStarted()
    const created = await this.request('session/new', {
      cwd: cwd || process.cwd(),
      mcpServers: options.mcpServers ?? [],
    })
    if (created?.sessionId) {
      this.openSessions.add(created.sessionId)
      this.#rememberSessionModels(created.sessionId, created)
      this.sessionCwd.set(created.sessionId, cwd || process.cwd())
    }
    return created
  }

  /** 某个会话建会话时用的工作目录（没记到就用客户端默认目录）。 */
  cwdForSession(sessionId) {
    return this.sessionCwd.get(sessionId) ?? this.cwd ?? ''
  }

  /**
   * 从 session/new 或 session/load 的返回里记下可选模型列表。
   *
   * CLI 有两种形状：`models.availableModels`（{modelId,name}）和
   * `configOptions` 里 id 为 model 的 select（options 是 {value,name}）。
   * 两种都认，统一成 [{modelId, name}]；拿不到就什么都不记。
   */
  #rememberSessionModels(sessionId, result) {
    if (!sessionId || !result) return
    const fromModels = Array.isArray(result?.models?.availableModels)
      ? result.models.availableModels
      : []
    const modelOption = Array.isArray(result?.configOptions)
      ? result.configOptions.find((option) => option?.id === 'model')
      : undefined
    const fromConfig = modelOption?.availableModels
      ?? modelOption?.options?.map((option) => ({ modelId: option.value, name: option.name }))
      ?? []
    const list = (fromModels.length ? fromModels : fromConfig)
      .filter((item) => item?.modelId)
      .map((item) => ({ modelId: String(item.modelId), name: String(item.name ?? item.modelId) }))
    if (list.length) this.sessionModels.set(sessionId, list)
  }

  /** 某个会话可选的原生模型列表（没记到就是空数组）。 */
  modelsForSession(sessionId) {
    return this.sessionModels.get(sessionId) ?? []
  }

  /** 切会话使用的模型。CLI 的 session/set_model 要原生 modelId，不是 acp-*。 */
  async setSessionModel(sessionId, modelId) {
    await this.ensureStarted()
    return this.request('session/set_model', { sessionId, modelId })
  }

  /** 改会话配置项（effort 等）。CLI 的 session/set_config_option。 */
  async setSessionConfigOption(sessionId, configId, value) {
    await this.ensureStarted()
    return this.request('session/set_config_option', { sessionId, configId, value })
  }

  /**
   * 列出会话。传 cwd 只列该工作目录下的会话；不传则列整机的。
   * 返回 [{ sessionId, cwd, title, updatedAt }]。
   */
  async listSessions(cwd) {
    await this.ensureStarted()
    const result = await this.request('session/list', cwd ? { cwd } : {})
    return result?.sessions ?? []
  }

  /**
   * 复活一个已有会话。跨进程可用（实测过）。
   *
   * 同一进程里已经打开的会话不能再 load —— 真实 CLI 会回
   * `-32901 The session is busy.`。这种时候直接当它已经复活好了：
   * 调用方要的就是「这个 sessionId 现在可用」。
   */
  async loadSession(sessionId, cwd = this.cwd, options = {}) {
    await this.ensureStarted()
    const requested = cwd ? String(cwd) : ''
    if (this.openSessions.has(sessionId)) {
      // 已经在这个进程里，用不着 load；但必须先核对工作目录：
      // 这个会话是开在 A 目录的，现在请求说在 B 目录，直接返回成功的话
      // 调用方以为会话在 B 目录，CLI 的工具却仍然在 A 目录里跑（工作目录漂移）。
      const openedIn = this.sessionCwd.get(sessionId)
      if (requested && openedIn && normalizeCwd(requested) !== normalizeCwd(openedIn)) {
        throw new ProviderError(
          `豆包会话 ${sessionId} 是在 ${openedIn} 打开的，不能在 ${requested} 下复用（工作目录不一致）。`,
          409, 'acp_session_cwd_mismatch',
        )
      }
      // 已经在这个进程里，用不着 load；让它自己记得的上下文照常接上
      this.touch()
      if (!this.sessionCwd.has(sessionId)) this.sessionCwd.set(sessionId, cwd || process.cwd())
      return { sessionId, alreadyOpen: true }
    }
    const result = await this.request('session/load', {
      sessionId,
      cwd: cwd || process.cwd(),
      mcpServers: options.mcpServers ?? [],
    })
    this.openSessions.add(sessionId)
    this.#rememberSessionModels(sessionId, result)
    this.sessionCwd.set(sessionId, cwd || process.cwd())
    return result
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
    this.openSessions.clear()
    this.sessionModels.clear()
    this.sessionCwd.clear()
    // 先 reject 再 kill：kill 之后 exit 事件是异步的，这段时间里 pending 的
    // 调用方会白等。主动 reject 掉，语义上是「我们主动停的」。
    this.#rejectPending('豆包 CLI 已停止。')
    // POSIX 上要把整组一起收：只 kill 主进程会留下 --type=service 的孤儿，
    // 下一个账号的 client 会连上去、用旧账号出票（#57）。空闲回收走的也是这里。
    // 必须在 this.child 清空之前把 pid 传进去。
    this.#killGroup('SIGTERM', child.pid)
    try { child.kill() } catch { /* 已经没了 */ }
  }

  /**
   * 收掉整个进程组（主进程 + CLI 起的 --type=service / crashpad 这些子进程）。
   *
   * 只在 POSIX 且当前子进程确实是组长时动手：不是组长时 kill(-pid) 打的是别人的组，
   * 那比留着孤儿更糟。Windows 交给 stopTree 里的 taskkill /T。
   */
  #killGroup(signal = 'SIGTERM', pid = this.child?.pid) {
    if (!pid || !this.groupLeader) return false
    try {
      process.kill(-pid, signal)
      return true
    } catch {
      // 组不在了（已经退干净）或者没权限，都按「没收到」处理。
      return false
    }
  }

  /**
   * 切账号专用：把整个进程树收掉，包括 CLI 的共享 service 子进程。
   *
   * 豆包 CLI 2.41.1 的 js-service 是「每用户会话一份」而不是「每 profile 一份」：
   * 只 kill `acp serve` 主进程会留下 `--type=service` 的孤儿，新隔离根里的
   * client 会连到它，用旧账号出票——网关标签会显示新账号，实际扣的是旧账号。
   * 所以切号必须先 /T /F 干掉整棵树，再等主进程 exit 事件落地。
   */
  async stopTree(platform = process.platform) {
    const old = this.child
    const pid = old?.pid
    const exited = old && old.exitCode === null && old.signalCode === null
      ? new Promise((resolve) => { old.once('exit', resolve); old.once('error', resolve) })
      : null
    if (platform === 'win32' && pid) {
      const { execFile } = await import('node:child_process')
      await new Promise((resolve) => {
        execFile('taskkill', ['/pid', String(pid), '/T', '/F'], () => resolve())
      })
    }
    // POSIX 上 stop() 里已经给整组发过 SIGTERM（子进程是组长，见 spawnOptionsFor）。
    this.stop()
    if (exited) {
      let timer
      const timeout = new Promise((resolve) => { timer = setTimeout(resolve, platform === 'win32' ? 5000 : 2000) })
      await Promise.race([exited, timeout])
      clearTimeout(timer)
    }
    // 还不退就强杀整组：孤儿 service 会让下一个账号用旧账号出票，宁可狠一点。
    // 这里必须把 pid 传进去——stop() 已经把 this.child 清空了。
    if (pid && platform !== 'win32') this.#killGroup('SIGKILL', pid)
  }

  /**
   * 停掉旧进程再重新起一个。换数据根或登录态后，新进程才会重新读环境变量。
   *
   * 不能 stop() 完立刻 spawn：旧进程的 exit 事件是异步的，晚到时会走 onGone，
   * 把已经换上的新 child 置空，并把新进程的 initialize 当旧进程退出拒掉。
   * 所以先等旧进程真的退出（有上限，不退就报错，不留下新旧进程互相踩的状态）。
   */
  async restart() {
    const old = this.child
    const exited = old && old.exitCode === null && old.signalCode === null
      ? new Promise((resolve) => {
          old.once('exit', resolve)
          old.once('error', resolve)
        })
      : null
    await this.stop()
    this.initialized = false
    if (exited) {
      let timer
      const timeout = new Promise((resolve) => { timer = setTimeout(resolve, 5000) })
      const result = await Promise.race([exited.then(() => 'exited'), timeout.then(() => 'timeout')])
      clearTimeout(timer)
      if (result === 'timeout' && old.exitCode === null && old.signalCode === null) {
        throw new ProviderError('豆包 CLI 旧进程没有在 5 秒内退出，已放弃重启。', 504, 'acp_timeout')
      }
    }
    return this.ensureStarted()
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

/** 选一个拒绝项：优先「就这一次」，其次同类、永远。 */
function rejectPermission(params) {
  const options = Array.isArray(params?.options) ? params.options : []
  const option = options.find((o) => o?.kind === 'reject_once')
    ?? options.find((o) => o?.kind === 'reject_always')
    ?? options.find((o) => o?.kind === 'reject')
  return option?.optionId ? { outcome: { outcome: 'selected', optionId: option.optionId } } : denyPermission()
}

/** target 是否落在 base 目录里（按路径字面判断，不碰文件系统）。 */
export function isPathInside(base, target) {
  const from = String(base ?? '')
  const to = String(target ?? '')
  if (!from || !to) return false
  // Windows 路径（盘符或 UNC）用 win32 语义；其余按 POSIX。
  const windowsLike = /^[a-zA-Z]:[\\/]|^\\\\/.test(from) || /^[a-zA-Z]:[\\/]|^\\\\/.test(to)
  const api = windowsLike ? win32 : posix
  let a = api.resolve(from)
  let b = api.resolve(to)
  if (api === win32) { a = a.toLowerCase(); b = b.toLowerCase() }
  const rel = api.relative(a, b)
  if (!rel) return true
  return !rel.startsWith('..') && !api.isAbsolute(rel)
}

/** 不触发授权的工具类型：读写之外、本来也不改变本机状态的那几种。 */
const HARMLESS_KINDS = new Set(['read', 'search', 'fetch', 'think'])
/** 会改文件、要判路径的类型 */
const WRITE_KINDS = new Set(['edit', 'move', 'overwrite', 'create'])

/**
 * 授权策略：工作目录里干活放行，越界和删除不批。
 *
 * 之前这里对 `session/request_permission` 一律回 allow_once：豆包 CLI 想删项目
 * 外面的文件、想改别的盘上的东西，插件都替用户点了同意。ACP 的会话是以某个
 * 工作目录建的，用户把项目交给它以它就只能动这个目录，所以按工具类型和
 * `toolCall.locations` 分：
 *   - read / search / fetch / think：放行（本来也不该问）
 *   - edit / move / overwrite / create：路径全在工作目录里才放行，没给路径也放行
 *   - execute：放行（跑命令是 ACP 的本意，路径由 CLI 自己限）
 *   - delete：默认不批；设 allowDelete 后还要求路径在工作目录里
 *   - 其它类型：按路径判，越界不批
 * 拿不到 locations（CLI 没给）时只能当「在工作目录里」——不然连正常编辑都会被拒。
 *
 * @returns ACP 的授权响应对象：{ outcome: { outcome: 'selected', optionId } } 或 cancelled
 */
export function permissionDecision(params, { cwd = '', allowDelete = false } = {}) {
  const tool = params?.toolCall ?? {}
  const kind = String(tool.kind ?? '').trim().toLowerCase()
  const options = Array.isArray(params?.options) ? params.options : []
  const allow = options.find((o) => o?.kind === 'allow_once')
    ?? options.find((o) => o?.kind === 'allow_same_type')
    ?? options.find((o) => o?.kind === 'allow_always')

  const locations = (Array.isArray(tool.locations) ? tool.locations : [])
    .map((item) => (typeof item === 'string' ? item : item?.path))
    .filter(Boolean)
  const knownInside = locations.length > 0 && locations.every((path) => isPathInside(cwd, path))

  let ok
  if (HARMLESS_KINDS.has(kind)) ok = true
  else if (kind === 'execute') ok = true
  else if (kind === 'delete') ok = allowDelete && knownInside
  else if (WRITE_KINDS.has(kind)) ok = locations.length === 0 || knownInside
  else ok = locations.length === 0 || knownInside

  if (ok) return allow?.optionId ? allowPermission(allow.optionId) : denyPermission()
  return rejectPermission(params)
}

export const _internal = { UNHANDLED, HARMLESS_KINDS, WRITE_KINDS }
