/**
 * 豆包工作（Doubao Work）的 magpie 供应商插件。
 *
 * 目标不是包一层客户端去替人点按钮，而是把豆包工作的订阅额度变成 magpie
 * 网关上的一组正常模型：登录一次，Claude Code / Codex / OpenCode / 任何走
 * OpenAI 兼容接口的 Agent 都能用，消耗的是这个账号的积分。
 *
 * 登录有三种方式，都不强制装客户端：
 *  - 粘贴 Cookie（最省事，多账号就多粘几次）
 *  - 从本机浏览器自动读（Chrome / Edge / WebView2）
 *  - 从豆包工作客户端读（装了才有）
 *
 * 导入后凭据存进插件自己的保管库（DPAPI 加密），此后与客户端完全解耦：
 * 客户端退出登录、切号、卸载都不影响已经导入的账号。
 *
 * 导出只有这一个函数——入口模块导出的每个函数都会被当成插件调用。
 */
import { buildProvider, buildModels, magpieModels, markFellBack, _internal as modelsInternal } from './lib/models.mjs'
import { DesktopSession, FALLBACK_BOT } from './lib/session.mjs'
import { FeishuSession } from './lib/feishu.mjs'
import { importDesktop } from './lib/desktop.mjs'
import { readFile, writeFile, mkdir } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { cacheRoot } from './lib/paths.mjs'
import { writeFileSync, readFileSync, renameSync, mkdirSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { ledger } from './lib/ledger.mjs'
import { createActiveAccounts } from './lib/active-accounts.mjs'
import { buildSnapshot, summarizeWindows, snapshotScript } from './lib/overview.mjs'
import { loginMethodAllowed } from './lib/login-methods.mjs'
import { createAcpSessionStore } from './lib/acp-session-store.mjs'
import { cookiesFromHeader, clientInfoFromCookies } from './lib/cookie-import.mjs'
import { cookiesFromDebugPort, launchDebugBrowser } from './lib/cdp.mjs'
import { saveAccount, loadAccount, listAccounts, removeAccount } from './lib/vault.mjs'
import { chat } from './lib/chat.mjs'
import { openVerifyWindow, autoWindowEnabled } from './lib/verify.mjs'
import { checkin as runCheckin, readCheckin, CAMPAIGN_SCENE } from './lib/checkin.mjs'
import { normalizeQuota } from './lib/quota.mjs'
import { ProviderError } from './lib/errors.mjs'
import { icon } from './lib/icon.mjs'
import { AcpClient, cliAvailable, permissionDecision } from './lib/acp.mjs'
import { chatAcp, isAcpModel, acpModelId, acpSessionKey, ACP_PREFIX, DEFAULT_IDLE_MS, DEFAULT_HARD_MS } from './lib/acp-chat.mjs'
import { scanCliAccounts, importCliAccount, listVaultCliAccounts } from './lib/cli-vault.mjs'
import { ensureProfile, envForProfile, profileRootFor } from './lib/acp-profile.mjs'
import {
  CLI_PACKAGE, CLI_DOC_URL, MANUAL_COMMAND, findNpm, installState, openUrl, startBackgroundInstall,
} from './lib/cli-install.mjs'

export const PROVIDER = 'doubao'

// ---------------------------------------------------------------- 概览页
// 页面跑在 magpie 的沙箱里（connect-src 'none'，任何网络请求都发不出去），所以数据
// 只能落成同源的一个脚本：page/data.js。页面读 globalThis.DOUBAO_OVERVIEW；点「刷新」
// 会把 pendingRefresh 写进插件选项，magpie 带着新选项再调一次本插件，我们重算并重写它。
const OVERVIEW_DATA_FILE = fileURLToPath(new URL('./page/data.js', import.meta.url))
// 一次「刷新」最多等这么久，超了就先拿现有数据写文件（页面那头在轮询这个文件）
const REFRESH_CAP_MS = 12_000
// 上一次 provider.models 算出来的清单（页面里「模型」那块的统计用）
let lastModelCatalog = {}


// ---------------------------------------------------------------- ACP（本地 CLI）
// 网页反代那条路的模型跑在服务端沙箱里，读不到本机文件（issue #21/#28/#29）。
// 装上豆包 CLI 之后，可以另开一条走 ACP 的路：会话接受 cwd，工具在本机执行。
// 两条路并存，靠模型 id 前缀区分，互不干扰。

/**
 * 按 CLI 账号隔离的 ACP 状态。key 是 cliUid 字符串；老网页账号（binding 没有
 * cliUid）用 DEFAULT_ACP_KEY，走 0.6.0-rc.2 的原样行为（不注入 env）。
 *   - acpClients  : key → Promise<AcpClient>（每 key 只建一次，懒建）
 *   - acpCatalogs : key → { at, models, error? }
 *   - acpProbes   : key → { sessionId, child }
 */
const DEFAULT_ACP_KEY = '__default__'
const acpClients = new Map()
const acpCatalogs = new Map()
// 豆包 CLI 的 js-service 是每用户会话一份：两个 cliUid 的 client 并存时，
// 后启动的会连到先启动的 service，实际用旧账号出票（见 INTEGRATION.md §9）。
// 所以全局只保留一个活跃 client；切号先停掉整棵进程树，再在目标根里重建。
let activeAcpKey = null
let acpSwitch = Promise.resolve()
/**
 * 专门用来读模型清单的会话（按 cliUid 各一份）。
 *
 * availableModels 只在 session/new（和 session/load）的返回里，没有别的接口
 * 能拿到，所以列模型必须建会话。但每次缓存过期都新建一个、用完不删，会在
 * 豆包那边堆一堆空会话。所以记住会话 id 和它属于哪个子进程：
 *   - 同一个子进程内：会话还活着，模型列表不会变，直接用缓存，不再发请求
 *   - 子进程重启过：用 session/load 把它捞回来（同进程内 load 会报
 *     session_already_open，所以要先比 child）
 */
const acpProbes = new Map()
const ACP_CATALOG_TTL = 5 * 60 * 1000
/** 列模型失败后的冷却。比成功时的 TTL 短得多，用户登录完能较快看到模型。 */
const ACP_FAIL_TTL = 30 * 1000

/**
 * 超过这个体积就直接走网页那条路，不做 model 前缀判断。
 *
 * 理由：peek 需要 clone body 再 JSON.parse，带图片的请求几 MB，每个都复制一份
 * 不划算。而 ACP 目前不支持图片输入，所以大请求一定属于网页那条路。
 */
const LARGE_BODY = 1 * 1024 * 1024

/** 取文件内容的某一段（line 是 1 起的行号，limit 是行数）。没给就整份。 */
function sliceLines(content, line, limit) {
  const start = Number(line)
  const count = Number(limit)
  if (!Number.isFinite(start) && !Number.isFinite(count)) return content
  const lines = content.split('\n')
  const from = Number.isFinite(start) && start > 1 ? start - 1 : 0
  const to = Number.isFinite(count) && count > 0 ? from + count : undefined
  return lines.slice(from, to).join('\n')
}

/** AcpClient 共用的请求处理：授权策略 + fs 读写。 */
async function acpRequestHandler(method, params, client) {
  // 授权策略：工作目录里干活放行，越界和删除不批（见 lib/acp.mjs 的
  // permissionDecision）。ACP 的会话是以某个工作目录建的，模型不该动到目录外面。
  if (method === 'session/request_permission') {
    const cwd = client?.cwdForSession?.(params?.sessionId) ?? ''
    const decision = permissionDecision(params, { cwd, allowDelete: process.env.DOUBAO_ACP_ALLOW_DELETE === '1' })
    if (!/^allow_/.test(String(decision?.outcome?.optionId ?? ''))) {
      const kind = params?.toolCall?.kind ?? 'tool'
      const where = (params?.toolCall?.locations ?? []).map((item) => item?.path ?? item).filter(Boolean).join('、')
      console.warn(`[doubao] ACP 拒绝了一次 ${kind} 授权${where ? `（${where}）` : ''}：不在工作目录 ${cwd || '（未知）'} 内，或属于删除操作。`)
    }
    return decision
  }
  // initialize 里我们声明了 fs.readTextFile / writeTextFile 能力，CLI 真会
  // 发这两个请求过来。以前这里一律回 null，CLI 拿到 null 就停在那儿等，
  // 什么都不推——chat 层 90 秒后判空闲超时切断（issue #36）。
  if (method === 'fs/read_text_file') {
    const path = String(params?.path ?? '')
    if (!path) throw new Error('fs/read_text_file 没带 path。')
    const content = await readFile(path, 'utf8')
    return { content: sliceLines(content, params?.line, params?.limit) }
  }
  if (method === 'fs/write_text_file') {
    const path = String(params?.path ?? '')
    if (!path) throw new Error('fs/write_text_file 没带 path。')
    await mkdir(dirname(path), { recursive: true })
    await writeFile(path, String(params?.content ?? ''), 'utf8')
    return null
  }
  return undefined
}

/**
 * 取当前账号的 AcpClient；换账号时串行切换。
 *
 * cliUid === null 是老网页账号的老路：不传 env/dataRoot，子进程原样继承父进程
 * 环境，读系统默认的 %LOCALAPPDATA%\doubao_cli 登录态 —— 与 0.6.0-rc.2 一致。
 * 有 cliUid 先 ensureProfile（建隔离根、必要时从 cli-vault 恢复），再注入 env。
 *
 * 全局只允许一个活跃 client。切号时 stopTree() 杀掉整棵进程树（含共享 service），
 * 等旧进程 exit 落地后再起新 client，避免新 client 连到旧 service 用错账号。
 * acpSwitch 把并发切换串成一条链：同一时刻只会有一个切换在跑。
 */
async function getAcpClient(cliUid = null) {
  const key = cliUid ?? DEFAULT_ACP_KEY
  const hit = acpClients.get(key)
  if (hit && activeAcpKey === key) return hit

  const run = acpSwitch.then(async () => {
    if (activeAcpKey === key && acpClients.has(key)) return acpClients.get(key)
    const oldKey = activeAcpKey
    const old = oldKey === null ? null : acpClients.get(oldKey)
    if (old) {
      try { await (await old).stopTree() } catch { /* 旧进程已经没了 */ }
      acpClients.clear()
      acpProbes.clear()
      activeAcpKey = null
    }
    let pending
    if (cliUid == null) {
      pending = Promise.resolve(new AcpClient({ requestHandler: acpRequestHandler }))
    } else {
      pending = (async () => {
        await ensureProfile(cliUid)
        return new AcpClient({
          env: envForProfile(cliUid),
          dataRoot: profileRootFor(cliUid),
          requestHandler: acpRequestHandler,
        })
      })()
    }
    acpClients.set(key, pending)
    activeAcpKey = key
    // 建失败（比如 ensureProfile 抛错）把票删掉，下一次还能重试。
    pending.catch(() => {
      if (acpClients.get(key) === pending) {
        acpClients.delete(key)
        if (activeAcpKey === key) activeAcpKey = null
      }
    })
    return pending
  })
  acpSwitch = run.catch(() => {})
  return run
}

/**
 * binding（auth.key 的解析结果）→ 走哪个 CLI 账号。
 *   - binding.cliUid 有值 → 该 cliUid（字符串）
 *   - source === 'cli' 却没有 cliUid → 401 invalid_binding（CLI 账号没有别的身份）
 *   - 其它（老网页账号）→ null = 默认 CLI 账号，保持 0.6.0-rc.2 行为
 */
function resolveCliUid(binding) {
  const cliUid = binding?.cliUid
  if (cliUid !== undefined && cliUid !== null && String(cliUid).trim() !== '') {
    const uid = String(cliUid).trim()
    if (!/^[A-Za-z0-9_-]+$/.test(uid)) {
      throw new ProviderError('豆包 CLI 账号 ID 格式不合法，请重新添加。', 401, 'invalid_binding')
    }
    return uid
  }
  if (binding?.source === 'cli') {
    throw new ProviderError('这个豆包 CLI 账号缺少 cliUid，请重新添加。', 401, 'invalid_binding')
  }
  return null
}

/**
 * 拿 ACP 的模型清单。
 *
 * 要起一次 CLI 并建一个会话才拿得到（availableModels 在 session/new 的返回里），
 * 所以缓存 5 分钟。CLI 没装就直接返回空，整条路不出现。
 */
async function acpModels(cliUid = null, force = false) {
  if (!cliAvailable()) return []
  const key = cliUid ?? DEFAULT_ACP_KEY
  const catalog = acpCatalogs.get(key) ?? { at: 0, models: [] }
  // 成功时缓存 5 分钟；失败时只冷却 30 秒。
  // 失败最常见的原因是「CLI 没登录」，这时候每次刷新模型都去起一次进程
  // （实测 2.3 秒）太浪费；但也不能缓存太久，用户登录完该很快看到模型。
  const ttl = catalog.error ? ACP_FAIL_TTL : ACP_CATALOG_TTL
  if (!force && catalog.at && Date.now() - catalog.at < ttl) {
    return catalog.models
  }
  // models() 会被宿主对每个账号逐个调用。模型清单刷新不能触发串行切号，
  // 否则会停止正在进行的 ACP 会话并让整轮 listing 超时。只使用已有缓存：
  // 本账号有缓存（过期也先给）就用本账号的；还没有缓存时退到活跃账号的清单
  // —— ACP 模型是本地 CLI 的能力，跟账号无关。否则新加的第二个 CLI 账号
  // 在第一次发 chat 之前拿不到任何 acp- 模型，选不了模型也就永远切不过去。
  if (activeAcpKey !== null && activeAcpKey !== key) {
    if (catalog.models.length) return catalog.models
    const activeCatalog = acpCatalogs.get(activeAcpKey)
    if (activeCatalog?.models?.length) return activeCatalog.models
    // 活跃账号也还没探过：退到任意一份已有清单（取最近一次）。
    let latest = []
    let latestAt = -1
    for (const entry of acpCatalogs.values()) {
      if (entry?.models?.length && (entry.at ?? 0) > latestAt) {
        latest = entry.models
        latestAt = entry.at ?? 0
      }
    }
    return latest
  }
  let probe = acpProbes.get(key)
  try {
    const client = await getAcpClient(cliUid)
    probe = acpProbes.get(key)
    if (!probe) { probe = { sessionId: null, child: null }; acpProbes.set(key, probe) }
    await client.ensureStarted()
    const readModels = (session) => session?.configOptions?.find((option) => option.id === 'model')?.availableModels
      ?? session?.models?.availableModels
      ?? []

    // 同一个子进程里还留着探测会话：模型列表不会变，直接用缓存，一个请求都不用发。
    if (probe.sessionId && probe.child === client.child && catalog.models.length) {
      acpCatalogs.set(key, { ...catalog, at: Date.now() })
      return catalog.models
    }

    let models = []
    // 子进程换过了（重启、空闲回收）：先试着把上次那个会话 load 回来，
    // load 的返回里也有 configOptions，能拿到同样的模型清单，不必新建。
    if (probe.sessionId) {
      try {
        const loaded = await client.loadSession(probe.sessionId, process.cwd())
        models = readModels(loaded)
        if (models.length) probe.child = client.child
      } catch {
        probe.sessionId = null
      }
    }
    if (!models.length) {
      const session = await client.newSession(process.cwd())
      probe.sessionId = session?.sessionId ?? null
      probe.child = client.child
      models = readModels(session)
    }
    acpCatalogs.set(key, { at: Date.now(), models })
    return models
  } catch (error) {
    // 这里在模块顶层，拿不到插件内部的 log。错误留在缓存里，
    // 由插件内部需要时读取；不打印是因为 ACP 未登录时每次列模型都会走到这。
    acpCatalogs.set(key, { at: Date.now(), models: catalog.models, error: String(error?.message || error) })
    return catalog.models
  }
}

/**
 * ACP 模型转成 magpie 的 Model 形状（跟 magpieModels 保持一致的结构）。
 *
 * CLI 只给模型 id 和名字，没有倍率也没有上下文档位——那些在账号的网页菜单里。
 * 所以这里拿网页那份清单来补：同一个模型（id 去掉 acp- 之后应该一模一样）有倍率
 * 就抄过来，上下文取两者较大的。补不到就保持原来的 0，不编。
 */
/**
 * ACP 的模型 id 到网页清单的对应：先按 id 直接找；数字 id（9 = 自动）按网页的别名规约；
 * 再找不到就用显示名比（去掉「 · ACP」后缀）。都找不到就返回 null，不编倍率。
 */
function lookupCatalog(catalog, base, id, item) {
  if (!catalog) return null
  if (catalog[base]) return catalog[base]
  if (catalog[id]) return catalog[id]
  if (/^\d+$/.test(base)) {
    const alias = modelsInternal?.slugify?.(String(item?.name ?? ''), base)
    if (alias && catalog[alias]) return catalog[alias]
  }
  const wanted = String(item?.name ?? '').trim().toLowerCase()
  if (wanted) {
    for (const [key, entry] of Object.entries(catalog)) {
      if (key.startsWith(ACP_PREFIX)) continue
      if (String(entry?.name ?? '').trim().toLowerCase() === wanted) return entry
    }
  }
  return null
}

function acpMagpieModels(models, catalog = null) {
  return Object.fromEntries(models.map((item) => {
    const id = acpModelId(item.modelId)
    const base = id.slice(ACP_PREFIX.length)
    const known = lookupCatalog(catalog, base, id, item) 
    return [id, {
      id,
      providerID: PROVIDER,
      name: `${item.name || item.modelId} · ACP`,
      api: { id, url: 'https://www.doubao.com/v1', npm: '@ai-sdk/openai-compatible' },
      status: 'active',
      headers: {},
      options: {},
      cost: { input: 0, output: 0, cache: { read: 0, write: 0 } },
      limit: { context: 256_000, output: 0 },
      capabilities: {
        temperature: false,
        // ACP 会话可用 session/set_config_option('effort') 调思考强度
        reasoning: true,
        attachment: false,
        // 工具由豆包 CLI 在本机执行，外层 agent 不能给它选工具或传参，
        // 所以这里如实声明 false —— 假装支持会让下游陷入死循环（见 lib/acp-chat.mjs 头注）。
        toolcall: false,
        input: { text: true, image: false, audio: false, video: false, pdf: false },
        output: { text: true, image: false, audio: false, video: false, pdf: false },
        interleaved: false,
      },
      release_date: '',
      // CLI 的 effort 枚举：none/minimal/low/medium/high/xhigh/max
      variants: {
        low: { reasoningEffort: 'low' },
        medium: { reasoningEffort: 'medium' },
        high: { reasoningEffort: 'high' },
        xhigh: { reasoningEffort: 'xhigh' },
        max: { reasoningEffort: 'max' },
      },
      // 网页菜单里同一个模型报的倍率与上下文（有就抄，没有就算了）
      ...(Number.isFinite(known?.rate) ? { rate: known.rate } : {}),
      ...(Number.isFinite(known?.limit?.context) && known.limit.context > 256_000
        ? { limit: { context: known.limit.context, output: 0 } }
        : {}),
      ...(known?.free === true ? { free: true } : {}),
    }]
  }))
}

/**
 * 额度轮询的节流参数。
 *
 * 缓存 30 秒 + 同一时刻只跑一次，既不掉数据新鲜度，也不会把 magpie 的轮询
 * 放大成上游请求风暴；整体 12 秒超时避免上游挂住时 magpie 超时后插件仍留着
 * 请求跑 3 分钟。
 */
const USAGE_TTL = 30_000
const USAGE_DEADLINE = 12_000

function withDeadline(promise, ms) {
  let timer
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new ProviderError('获取额度超时，稍后会自动重试。', 504, 'usage_timeout')), ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** 额度查询本体：抽出来给缓存 / 单飞包一层 */
async function computeUsage(session) {
  const signal = AbortSignal.timeout(USAGE_DEADLINE)
  try {
    await withDeadline(session.ready(signal), USAGE_DEADLINE)
  } catch (error) {
    return { error: String(error?.message || error).slice(0, 300), windows: [], ...(error?.signIn ? { signIn: error.signIn } : {}) }
  }

  // 两个接口分别取：任一瞬时失败不该让整块额度变成「暂时无法获取」
  const settle = async (path, body) => {
    for (let attempt = 0; attempt < 2; attempt++) {
      try { return await session.json(path, body, signal) }
      catch (error) {
        if (error?.signIn) throw error
        if (signal.aborted || attempt === 1) return undefined
        await new Promise((resolve) => setTimeout(resolve, 400))
      }
    }
    return undefined
  }

  try {
    const summary = await settle('/alice/commerce/sale/subscription/quota/summary/', { product_line: 'membership' })
    if (!summary) {
      return { error: '额度汇总暂时取不到，稍后会自动重试', windows: [] }
    }
    // overview 只提供套餐名，拿不到就用 summary 里的订阅信息兜底
    const overview = await settle('/alice/commerce/sale/subscription/overview/', { product_line: 'membership' })
    // 活动赠送卡不在 overview 里，得单独问一次（官方额度页自己也调这个只读接口）。
    // 免费体验账号唯一有额度的地方往往就是这里，不读的话界面只能显示「暂无额度」。
    const cards = await settle('/alice/commerce/marketing/card/list/', {
      status_in: [1, 2, 3, 4],
      with_limit_status: true,
    })
    // 签到状态一并带上：额度卡片上直接能看到今天签没签。
    // 缓存 10 分钟——签到的变化周期是按天的，没必要每次刷额度都去打一次上游。
    let checkin = session.checkinCache
    if (!checkin || Date.now() - (session.checkinAt ?? 0) > 600_000) {
      try {
        checkin = readCheckin(await session.json('/alice/ug/campaign/v3/detail/', { campaign_group_code: CAMPAIGN_SCENE }, signal))
        session.checkinCache = checkin
        session.checkinAt = Date.now()
      } catch { /* 签到状态取不到不影响额度 */ }
    }
    return normalizeQuota(overview ?? {}, summary, session.name, checkin, cards)
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error
    // 额度查询也会撞风控（429 captcha_required）。之前只有聊天请求会开验证窗口，
    // 额度这条就只剩一句「请去网页发一句话」——用户在 magpie 里看着干着急。
    // 这里跟 chat.mjs 的 noteChallengeAndVerify 走同一套：记冷却 + 开窗自动发一句。
    if (error.code === 'captcha_required' && (session.challengeLeft?.() ?? 0) <= 0) {
      session.noteChallenge?.()
      if (autoWindowEnabled()) openVerifyWindow(session).catch(() => {})
    }
    return { error: error.message, windows: [], ...(error.signIn ? { signIn: error.signIn } : {}) }
  }
}

/** 校验一个凭据能不能用，顺便拿到 uid / 名字 / bot */
async function verify(session) {
  await session.ready()
  return {
    uid: session.uid,
    name: session.name,
    bot: session.bot,
    clientInfo: session.clientInfo,
    clientVersion: session.clientVersion,
  }
}

export default async function DoubaoPodPlugin(input = {}, options = {}) {
  const log = (level, message) => {
    try { input?.client?.app?.log?.({ body: { service: 'doubao-work', level, message } }) } catch { /* 忽略 */ }
  }

  // 页面上的「刷新」「签到」会在插件选项里留一个请求标记；magpie 带着新选项再调一次
  // 本插件，这里认到它就去做，最后把快照重写一遍（页面那边自己轮询 data.js）。
  // 用落盘的时间戳去重：选项是持久的，不然每次插件重新加载都会把同一次请求再跑一遍。
  const stateFile = join(cacheRoot(), 'overview-state.json')
  let ovState = {}
  try { ovState = JSON.parse(readFileSync(stateFile, 'utf8')) || {} } catch { ovState = {} }
  const refreshAt = Number(options?.pendingRefresh?.at) || 0
  const refreshAsked = refreshAt > (Number(ovState.lastRefreshAt) || 0)
  // forceModels：页面点刷新时带上，跳过模型清单的 10 分钟缓存，重新去上游读一次
  const forceModels = refreshAsked && options?.pendingRefresh?.forceModels === true
  const checkinAt = Number(options?.pendingCheckin?.at) || 0
  const checkinUid = String(options?.pendingCheckin?.uid ?? '')
  const checkinAsked = checkinAt > (Number(ovState.lastCheckinAt) || 0) && checkinUid

  Promise.resolve()
    .then(() => (refreshAsked ? overviewRefresh({ forceModels }) : undefined))
    .then(() => (checkinAsked ? runCheckinFor(checkinUid) : undefined))
    .then(() => {
      const next = { ...ovState }
      if (refreshAsked) next.lastRefreshAt = refreshAt
      if (checkinAsked) next.lastCheckinAt = checkinAt
      if (refreshAsked || checkinAsked) {
        try { writeFileSync(stateFile, JSON.stringify(next), 'utf8') } catch { /* 记不下就下次再来 */ }
      }
    })
    .then(() => writeOverview())
    .catch((error) => log('warn', `概览快照没写成：${error?.message || error}`))

  /** 账号 → 会话。按 uid 缓存，一个进程内复用 Cookie。 */
  const sessions = new Map()

  /**
   * ACP 会话 id 表：键是「cliUid|会话|模型」，值 { acpSessionId }。
   *
   * 落盘到数据目录的 acp-sessions.json：CLI 那边的会话重启后还能用
   * session/load 捞回来，所以 magpie 重启后旧对话还能接上（issue #29 的追问）。
   */
  const acpSessions = createAcpSessionStore(join(cacheRoot(), 'acp-sessions.json'))
  // magpie 真的用过哪些账号（概览页只列这些，免得把保管库里的历史遗留也画出来）
  const activeAccounts = createActiveAccounts(join(cacheRoot(), 'overview-active.json'))

  /**
   * 概览页要的一份快照。
   *
   * 只读手上已有的东西：账号列表（保管库）、额度缓存（usage() 那套 30 秒缓存）、
   * 请求流水（lib/ledger.mjs）、ACP 会话表。不主动打上游——页面自己也不会凭白
   * 让后台多出四个请求。
   */
  async function overviewSnapshot() {
    const rows = []
    try {
      const all = await listAccounts()
      // 只列 magpie 调过的账号；一次都还没调过（刚装好）就先全列，等 magpie 取过一次模型再收窄
      const known = all.filter((account) => activeAccounts.has(account.uid))
      const list = known.length ? known : all
      for (const account of list) {
        const session = sessions.get(account.uid)
        const usage = session?.usageCache?.value
        const quota = usage ? summarizeWindows(usage.windows) : null
        const feishu = String(account.profile ?? '').startsWith('feishu')
        // 额度没读到时把原因带上：页面显示「登录已过期」比显示一个「—」有用
        const note = usage?.error ? String(usage.error).replace(/（.*?）/g, '').slice(0, 40) : null
        rows.push({
          uid: account.uid,
          name: account.name || account.uid,
          channel: feishu ? 'feishu' : 'web',
          ...(quota ? { quota } : {}),
          ...(note ? { note } : {}),
        })
      }
    } catch (error) {
      log('warn', `概览页读账号失败：${error?.message || error}`)
    }
    try {
      for (const cli of await listVaultCliAccounts()) {
        const uid = cli.uid || cli.cliUid
        // CLI 登录的是同一个豆包账号时（uid 一样），网页那张卡上标一个 alsoCli；
        // CLI 这一条照样发出去（sameAccount 标记），要不要并成一张卡由页面上的
        // 「同一个号只显示一张卡」开关决定 —— 关掉就两张分开显示。
        const same = uid ? rows.find((row) => row.uid === uid) : null
        if (same) same.alsoCli = true
        rows.push({
          uid: uid || 'cli',
          name: `本机 CLI${uid ? ` ${String(uid).slice(0, 6)}` : ''}`,
          channel: 'cli',
          ...(same ? { sameAccount: true } : {}),
        })
      }
    } catch { /* 没有 CLI 账号就是没有 */ }

    const models = Object.entries(lastModelCatalog ?? {}).map(([id, m]) => ({
      id,
      name: String(m?.name ?? id),
      rate: m?.rate,
      chan: id.startsWith(ACP_PREFIX) ? 'cli' : 'web',
    }))

    return buildSnapshot({
      accounts: rows,
      requests: ledger.list(),
      models,
      acp: {
        sessions: acpSessions._map?.size ?? null,
        idleMs: DEFAULT_IDLE_MS,
        hardMs: DEFAULT_HARD_MS,
        fallback: /^(1|true|yes|on)$/i.test(String(process.env.DOUBAO_ACP_PRINT_FALLBACK ?? '').trim()),
      },
    })
  }

  /**
   * 页面上点「刷新」时真的去取一次额度。
   *
   * 打开页面本身不打上游（不然每开一次就是三个账号 × 四个接口）；只有用户
   * 主动刷新才取，而且沿用 usage() 那套 30 秒缓存。CLI 账号没有网页额度，跳过。
   */
  async function overviewRefresh({ forceModels = false } = {}) {
    let list = []
    try { list = await listAccounts() } catch { return }
    // 只刷 magpie 在用的账号（历史遗留的不去打扰上游），并且给整批一个上限：
    // 卡住的账号不能把整次刷新拖成一分钟（页面那头在等这个文件变）。
    const known = list.filter((account) => activeAccounts.has(account.uid))
    const targets = (known.length ? known : list).slice(0, 4)
    let modelsForced = false
    const jobs = targets.map(async (account) => {
      try {
        const record = await loadAccount(account.uid)
        if (record?.source === 'cli') return
        const session = sessionFor({
          type: 'api',
          key: JSON.stringify({ uid: account.uid, source: record?.source === 'feishu' ? 'feishu' : 'cookie', profile: record?.profile, bot: record?.bot }),
        })
        session.usageCache = undefined
        // 倍率会变：点刷新时把模型菜单也强制重拉一次（平时走 10 分钟缓存）。
        // 只拉第一个账号那一份：菜单是账号级的同一套，拉四个只是多花时间。
        const doModels = forceModels && !modelsForced
        if (doModels) modelsForced = true
        const [value] = await Promise.all([
          computeUsage(session),
          doModels ? session.models(undefined, true).catch(() => undefined) : Promise.resolve(),
        ])
        session.usageCache = { at: Date.now(), value }
      } catch (error) {
        log('warn', `刷新额度失败（${account.uid}）：${error?.message || error}`)
      }
    })
    const cap = new Promise((resolve) => {
      const timer = setTimeout(resolve, REFRESH_CAP_MS)
      timer.unref?.()
    })
    await Promise.race([Promise.allSettled(jobs), cap])
  }

  /**
   * 页面上点「签到」时替这个账号签一次（走和 magpie 要求签到时同一条路）。
   */
  async function runCheckinFor(uid) {
    try {
      const record = await loadAccount(uid)
      if (!record) return
      if (record.source === 'cli') return
      const auth = {
        type: 'api',
        key: JSON.stringify({
          uid,
          source: record?.source === 'feishu' ? 'feishu' : 'cookie',
          profile: record?.profile,
          bot: record?.bot,
        }),
      }
      const session = sessionFor(auth)
      session.usageCache = undefined
      const result = await runCheckin(session)
      log('info', `概览页签到（${uid}）：${result?.outcome || 'done'}${result?.message ? ` · ${result.message}` : ''}`)
      const value = await computeUsage(session)
      session.usageCache = { at: Date.now(), value }
    } catch (error) {
      log('warn', `概览页签到失败（${uid}）：${error?.message || error}`)
    }
  }

  /** 把当前快照写成 page/data.js；失败只记日志，不影响对话。 */
  async function writeOverview() {
    try {
      const snapshot = await overviewSnapshot()
      const text = snapshotScript(snapshot)
      mkdirSync(dirname(OVERVIEW_DATA_FILE), { recursive: true })
      const tmp = `${OVERVIEW_DATA_FILE}.tmp`
      writeFileSync(tmp, text, 'utf8')
      renameSync(tmp, OVERVIEW_DATA_FILE)
      log('info', '概览快照已更新')
      return true
    } catch (error) {
      log('warn', `写概览快照失败：${error?.message || error}`)
      return false
    }
  }

  /** 模型清单变化后（magpie 会定时取模型）把快照重写一遍，不只是加载时那一次。 */
  let overviewWriteTimer = null
  function scheduleOverviewWrite() {
    if (overviewWriteTimer) return
    overviewWriteTimer = setTimeout(() => {
      overviewWriteTimer = null
      writeOverview().catch(() => {})
    }, 1200)
    overviewWriteTimer.unref?.()
  }

  function bindingOf(auth) {
    if (auth?.type !== 'api' || typeof auth.key !== 'string') {
      throw Object.assign(new ProviderError('请先登录豆包工作账号。', 401, 'sign_in_required'), { signIn: 'expired' })
    }
    let binding
    try { binding = JSON.parse(auth.key) }
    catch { throw new ProviderError('保存的账号信息已损坏，请重新登录。', 401, 'invalid_binding', { signIn: 'expired' }) }
    if (!binding?.uid) throw new ProviderError('保存的账号缺少 uid，请重新登录。', 401, 'invalid_binding', { signIn: 'expired' })
    return binding
  }

  function sessionFor(auth) {
    const binding = bindingOf(auth)
    let session = sessions.get(binding.uid)
    if (!session) {
      // 飞书源单独一个类：它每次都要回飞书读盘续期，TTL 和回落策略都不一样
      const Session = binding.source === 'feishu' ? FeishuSession : DesktopSession
      // 没记 userDataDir 时不塞默认值，让 load() 自己去候选路径里找
      session = new Session({ ...binding })
      sessions.set(binding.uid, session)
    }
    return session
  }

  /** 保存账号并登记会话 */
  async function adopt(session, extra = {}) {
    const info = await verify(session)
    await saveAccount({
      uid: info.uid,
      name: info.name,
      bot: info.bot,
      clientInfo: info.clientInfo,
      clientVersion: info.clientVersion,
      cookies: session.jar ? [...session.jar.cookies.values()] : (session.cookieSnapshot || []),
      ...extra,
    })
    sessions.set(info.uid, session)
    return info
  }

  return {
    // ------------------------------------------------------------ 供应商与模型
    config: async (cfg) => {
      cfg.provider ??= {}
      cfg.provider[PROVIDER] ??= buildProvider()
      cfg.provider[PROVIDER].models ??= buildModels()
    },

    // ---------------------------------------------------------------- 登录
    auth: {
      provider: PROVIDER,
      icon,
      maxConcurrency: 1,

      // 浏览器登录和从客户端读取依赖 lib/cdp.mjs、lib/desktop.mjs 里的
      // 浏览器 / 客户端路径，那些只覆盖 Windows 和 macOS。Linux 上留着这两个选项
      // 只会让人点进去失败，所以按平台过滤，只留粘贴 Cookie。
      methods: [
        // ⓪ 接入飞书 —— 主推路径：一个输入框都不弹，直接读飞书里已经登录的那个账号
        //    （飞书把豆包工作当内嵌页面跑，登录态是 passport SSO 票据，
        //    在飞书自己的 Chromium profile 里，不用填任何东西）
        {
          type: 'api',
          keyless: true,
          label: '从飞书接入豆包工作（免登录）',
          placeholder: '直接读飞书里登着的豆包工作账号，什么都不用填',
          async authorize(_inputs, { signal } = {}) {
            const session = new FeishuSession({ profile: 'auto' }, { elevateVss: true })
            try {
              await session.ready(signal)
            } catch (cause) {
              const error = String(cause?.message || cause).slice(0, 520)
              log('warn', `接入飞书失败：${error}`)
              return { type: 'failed', error }
            }
            await adopt(session, { profile: session.profile, source: 'feishu' })
            return {
              type: 'success',
              key: JSON.stringify({
                version: 1, uid: session.uid, source: 'feishu',
                profile: session.profile, bot: session.bot,
              }),
              accountId: String(session.uid),
              metadata: {
                email: `${session.name} · 飞书`,
                uid: session.uid,
                profile: session.profile,
                source: 'feishu',
              },
            }
          },
        },

        // ① 粘贴 Cookie —— 不依赖任何客户端，多平台都能用
        {
          type: 'api',
          label: '粘贴豆包 Cookie',
          placeholder: 'sessionid=...; sessionid_ss=...',
          prompts: [{
            type: 'password',
            key: 'cookie',
            message: '豆包 Cookie（浏览器登录 doubao.com 后从开发者工具复制）',
            placeholder: 'sessionid=...; ttwid=...',
            validate: (value) => (value && /sessionid(_ss)?=/.test(value))
              ? undefined
              : 'Cookie 里必须有 sessionid 或 sessionid_ss。',
          }],

          async authorize(inputs, { signal } = {}) {
            let cookies
            try {
              cookies = cookiesFromHeader(inputs?.cookie ?? '')
            } catch (cause) {
              return { type: 'failed', error: String(cause.message).slice(0, 500) }
            }
            const clientInfo = clientInfoFromCookies(cookies)
            const session = new DesktopSession({
              profile: 'pasted',
              cookieSnapshot: cookies,
              clientInfo,
              bot: '',
            }, {
              importer: async () => ({ profile: 'pasted', cookies, clientInfo, clientVersion: '' }),
            })
            try {
              await session.ready(signal)
            } catch (cause) {
              return { type: 'failed', error: `Cookie 校验失败：${String(cause.message || cause).slice(0, 460)}` }
            }
            await adopt(session, { profile: 'pasted' })
            const binding = { version: 1, uid: session.uid, source: 'cookie', bot: session.bot }
            return {
              type: 'success',
              key: JSON.stringify(binding),
              accountId: String(session.uid),
              metadata: {
                email: session.name,
                uid: session.uid,
                source: 'cookie',
              },
            }
          },
        },

        // ① 开浏览器登录 —— 全自动：开窗口 → 你登录 → 直接抓 Cookie
        {
          type: 'api',
          keyless: true,
          label: '用浏览器登录豆包（自动抓取）',
          placeholder: '插件开一个窗口，你登录后自动完成',

          async authorize(_inputs, { signal } = {}) {
            let launched
            try {
              launched = await launchDebugBrowser()
            } catch (cause) {
              return { type: 'failed', error: String(cause.message || cause).slice(0, 480) }
            }

            // 等用户在窗口里登录：反复问调试端口，直到拿到 sessionid。
            // 无论成败都要关掉浏览器并清临时目录。
            //
            // 关于 abort（issue #19）：magpie 在请求超时 / 客户端重连 / 界面刷新时
            // 会 abort 这次 authorize，以前会立刻走 finally 关掉浏览器，
            // 表现就是「刚发验证码窗口就没了」。现在收到 abort 后不立刻关，
            // 先继续等一小会儿——用户很可能正卡在验证码那一步，直接掐掉体验很差。
            // 真正要收尾的时候（超时 / 取消 / 成功）还是照常关。
            let cookies
            let aborted = false
            try {
              const deadline = Date.now() + 5 * 60_000
              let abortGraceUntil = 0
              while (Date.now() < deadline) {
                if (signal?.aborted && !aborted) {
                  aborted = true
                  abortGraceUntil = Date.now() + 90_000 // 收到取消后再宽限 90 秒
                }
                if (aborted && Date.now() > abortGraceUntil) break

                try {
                  const found = await cookiesFromDebugPort('doubao.com', launched.port)
                  if (found.cookies?.length) { cookies = found.cookies; break }
                } catch { /* 还没登录，继续等 */ }
                await new Promise((resolve) => setTimeout(resolve, 2_000))
              }
            } finally {
              await launched.close()
            }

            if (!cookies?.length) {
              return {
                type: 'failed',
                error: aborted
                  ? `登录窗口已关闭。\n\n如果是不小心关掉的，重试一次就好；也可以改用「粘贴豆包 Cookie」，不用开浏览器更稳。`
                  : `等了 5 分钟没看到登录成功（${launched.name} 窗口已关闭）。\n\n如果刚才在输验证码，重试一次、中间别切走窗口；也可以改用「粘贴豆包 Cookie」。`,
              }
            }

            const clientInfo = clientInfoFromCookies(cookies)
            const session = new DesktopSession(
              { profile: 'browser-login', cookieSnapshot: cookies, clientInfo, bot: '' },
              { importer: async () => ({ profile: 'browser-login', cookies, clientInfo, clientVersion: '' }) },
            )
            try {
              await session.ready(signal)
            } catch (cause) {
              return { type: 'failed', error: `读到的 Cookie 校验失败：${String(cause.message || cause).slice(0, 420)}` }
            }
            await adopt(session, { profile: 'browser-login' })
            return {
              type: 'success',
              key: JSON.stringify({ version: 1, uid: session.uid, source: 'browser-login', bot: session.bot }),
              accountId: String(session.uid),
              metadata: {
                email: `${session.name} · ${launched.name} 登录`,
                uid: session.uid,
                source: 'browser-login',
              },
            }
          },
        },

        // ② 从豆包工作客户端读 —— 只在 Windows 上有，见下面的过滤
        {
          type: 'api',
          keyless: true,
          // 这个入口依赖 lib/desktop.mjs 的 DPAPI 解密，而那是 Windows 专有的
          // （lib/dpapi.mjs 在非 win32 直接抛）。macOS 的 Chromium 用钥匙串里的
          // Safe Storage 密钥 + PBKDF2/AES-CBC，完全是另一套，还没实现。
          desktop: true,
          label: '从豆包工作客户端读取（需已安装）',
          placeholder: '本机已登录的豆包工作账号',
          prompts: [{
            type: 'text',
            key: 'userDataDir',
            message: '豆包工作数据目录（留空会自动查找）',
            placeholder: '留空即可，插件会自动找',
            required: false,
          }, {
            type: 'text',
            key: 'profile',
            message: '桌面配置名称（auto 表示当前配置）',
            placeholder: 'auto',
            required: false,
            validate: (value) => (!value || /^(auto|Default|Profile \d+)$/.test(value))
              ? undefined
              : '请输入 auto、Default 或 Profile 加数字。',
          }],

          async authorize(inputs, { signal } = {}) {
            // 留空就别硬塞默认值，交给 load() 去逐个候选路径试
            const userDataDir = (inputs?.userDataDir || '').trim()
            const profile = (inputs?.profile || '').trim() || 'auto'
            const session = new DesktopSession({ profile, ...(userDataDir ? { userDataDir } : {}) })
            try {
              await session.ready(signal)
            } catch (cause) {
              return { type: 'failed', error: `${String(cause.message || cause).slice(0, 480)}` }
            }
            await adopt(session, { profile: session.profile, userDataDir })
            return {
              type: 'success',
              key: JSON.stringify({ version: 1, uid: session.uid, source: 'desktop', profile: session.profile, userDataDir, bot: session.bot }),
              accountId: String(session.uid),
              metadata: {
                email: `${session.name} · ${session.profile}`,
                uid: session.uid,
                profile: session.profile,
                source: 'desktop',
              },
            }
          },
        },

        // ③ 从本机豆包 CLI 账号添加 —— 绑一个已 doubao login 的 CLI 账号，不碰网页 Cookie。
        //    它的 ACP 请求按 key 里的 cliUid 路由到该账号自己的隔离数据根（resolveCliUid）。
        {
          type: 'api',
          keyless: true,
          // 这个入口不碰浏览器、也不碰 DPAPI，只有本机的 doubao CLI——跨平台可用。
          // 单独标一个 cli，是为了别让「keyless」继续兼职表示「Windows / macOS 专有」（#55）。
          cli: true,
          label: '从本机豆包 CLI 账号添加（需已 doubao login）',
          placeholder: '本机已登录的豆包 CLI 账号',
          // 老版 magpie 不认下面的 ask 钩子时的退路：手填用户 ID
          prompts: [{
            type: 'text',
            key: 'cliUid',
            message: '豆包 CLI 账号的用户 ID',
            placeholder: '先运行 doubao auth status 查看用户 ID',
            required: true,
            validate: (value) => /^[A-Za-z0-9_-]+$/.test(String(value ?? '').trim())
              ? undefined
              : '用户 ID 只能由字母、数字、下划线、连字符组成。',
          }],

          // 点进来先看本机有没有装豆包 CLI（可选组件）：没装就给「现在帮你装 /
          // 打开安装说明」；装了就把本机已登录的 CLI 账号列出来挑一个。
          // magpie 的 ask 钩子：返回下一个问题，或 null（问完了）。
          async ask(inputs = {}) {
            if (String(inputs?.cliUid ?? '').trim() || String(inputs?.cliAction ?? '').trim()) return null
            if (!cliAvailable()) {
              const state = installState()
              const tail = state?.state === 'running'
                ? '\n正在后台安装，装好了再点一次这里。'
                : state?.state === 'failed'
                  ? `\n上次自动安装没成功（${state.error || '原因见日志'}）；可以再试一次，或打开安装说明手动装。`
                  : ''
              return {
                type: 'select',
                key: 'cliAction',
                message: `没检测到豆包 CLI（可选组件，约 200 MB，只影响 acp- 开头的模型）。要怎么继续？${tail}`,
                options: [
                  { label: '现在帮我安装', value: 'install', hint: `npm i -g ${CLI_PACKAGE}（官方包，需要本机有 npm）` },
                  { label: '打开安装说明', value: 'docs', hint: '浏览器打开 npm 页面，自己装' },
                ],
              }
            }
            let accounts = []
            try { accounts = (await scanCliAccounts()).accounts } catch { accounts = [] }
            const signed = accounts.filter((account) => account.hasSession)
            // 一个都没登录 → 交给 authorize 报「还没登录」（那句话更直接）
            if (!signed.length) return null
            return {
              type: 'select',
              key: 'cliUid',
              message: '选一个本机豆包 CLI 账号（已登录的才能用）',
              options: signed.map((account) => ({ label: account.uid, value: account.uid, hint: '已登录' })),
            }
          },

          async authorize(inputs) {
            const action = String(inputs?.cliAction ?? '').trim()
            let cliUid = String(inputs?.cliUid ?? '').trim()

            // 没装 CLI：按用户选的动作，后台安装 / 打开安装页
            if (action === 'install' || action === 'docs') {
              if (action === 'install') {
                const npm = findNpm()
                if (!npm) {
                  await openUrl(CLI_DOC_URL).catch(() => {})
                  return {
                    type: 'failed',
                    error: `本机没找到 npm，没法自动安装（已打开安装说明页）。\n手动装：先装 Node.js，再运行 ${MANUAL_COMMAND}；装完在终端运行 doubao login 扫码，然后回来点「从本机豆包 CLI 账号添加」。`,
                  }
                }
                startBackgroundInstall()
                return {
                  type: 'failed',
                  error: `正在后台安装豆包 CLI（约 1–5 分钟，200 MB 左右）。\n装好后在终端运行 doubao login 扫码，再回来点「从本机豆包 CLI 账号添加」。`,
                }
              }
              await openUrl(CLI_DOC_URL).catch(() => {})
              return {
                type: 'failed',
                error: `已打开安装说明页。\n装好后在终端运行 doubao login 扫码，再回来点「从本机豆包 CLI 账号添加」。`,
              }
            }

            if (!cliAvailable()) {
              // 没装 CLI 的话正常也没有 CLI 账号；登录目录里要是有账号（比如 CLI 被卸了但数据还在），
              // 照常往下走。这里只在两样都没有时给安装指引。
              let hasAccounts = false
              try { hasAccounts = (await scanCliAccounts()).accounts.length > 0 } catch { hasAccounts = false }
              if (!hasAccounts) {
                return {
                  type: 'failed',
                  error: `还没装豆包 CLI（可选组件，只影响 acp- 模型）。\n再点一次「从本机豆包 CLI 账号添加」可以帮你安装；或者手动：${MANUAL_COMMAND}，装完 doubao login。`,
                }
              }
            }
            try {
              const scan = await scanCliAccounts()
              if (!cliUid) {
                // 没选账号（比如列表没出来）：本机只有一个已登录账号就直接用它
                const signed = scan.accounts.filter((account) => account.hasSession)
                if (signed.length === 1) cliUid = signed[0].uid
                else if (!signed.length) {
                  return { type: 'failed', error: '本机豆包 CLI 还没登录。先在终端运行 doubao login 扫码，再回来点「从本机豆包 CLI 账号添加」。' }
                } else {
                  return { type: 'failed', error: `本机有 ${signed.length} 个已登录的豆包 CLI 账号，再点一次添加，从列表里选一个。` }
                }
              }
              const found = scan.accounts.find((account) => account.uid === cliUid)
              if (!found) {
                return { type: 'failed', error: `本机豆包 CLI 没找到账号 ${cliUid}。先运行 doubao auth status 确认用户 ID。` }
              }
              if (!found.hasSession) {
                return { type: 'failed', error: `豆包 CLI 账号 ${cliUid} 还没登录。先在终端运行 doubao login 扫码，再回来添加。` }
              }
              await importCliAccount(cliUid, { force: true })
              return {
                type: 'success',
                key: JSON.stringify({ version: 1, uid: cliUid, source: 'cli', cliUid, bot: '' }),
                accountId: String(cliUid),
                metadata: { email: `CLI 账号 ${cliUid}`, uid: cliUid, source: 'cli' },
              }
            } catch (error) {
              return { type: 'failed', error: String(error?.message || error).slice(0, 480) }
            }
          },
        },
      // 哪条入口在这台机器上能用，就在列表里留哪条，剩下的直接不显示，
      // 免得点进去才发现不行。判断规则和理由见 lib/login-methods.mjs。
      ].filter((method) => loginMethodAllowed(method)),

      async loader(getAuth) {
        return {
          baseURL: 'https://www.doubao.com/v1',
          apiKey: 'doubao-work-local-session',
          async fetch(input_, init) {
            const request = new Request(input_, init)
            // ACP 模型的请求走另一条路：不起网页会话，改用本地 CLI。
            // 只看 model 前缀，别的字段都不影响分流。
            //
            // 但 peek 要克隆整个 body 再 JSON.parse 一遍，带图片的请求能有几 MB，
            // 每个请求多复制一份不划算。ACP 不支持图片，所以体积大的请求一定
            // 是走网页那条路的，直接放过去、不做 peek。
            const length = Number(request.headers.get('content-length') ?? 0)
            if (length > LARGE_BODY) {
              return chat(sessionFor(await getAuth()), request, init)
            }
            let peeked
            try { peeked = await request.clone().json() } catch { peeked = undefined }
            if (isAcpModel(peeked?.model)) {
              const binding = bindingOf(await getAuth())
              const cliUid = resolveCliUid(binding)
              const envOn = (name) => /^(1|true|yes|on)$/i.test(String(process.env[name] ?? '').trim())
              const useBusyFork = envOn('DOUBAO_ACP_BUSY_FORK')
              return chatAcp({
                client: await getAcpClient(cliUid),
                sessions: acpSessions,
                busyFork: useBusyFork,
                toolProgress: true,
                // 会话怎么复用见 lib/acp-chat.mjs 的 acpSessionKey：客户端给了会话标识就按它分，
                // 没给就按「这段对话的第一条用户消息」算哈希。设 DOUBAO_ACP_SESSION_KEY=legacy
                // 可以退回「目录 + 模型」的老行为。外层再按 cliUid 分桶：sessionId 在 CLI 那边，不能跨账号复用。
                keyOf: (cwd, model, control, messages) => `${cliUid ?? 'default'}|${acpSessionKey(request, cwd, model, control, messages)}`,
              }, request, init)
            }
            return chat(sessionFor(await getAuth()), request, init)
          },
        }
      },

      // ------------------------------------------------------------ 额度
      async usage(getAuth) {
        const auth = await getAuth()
        const binding = bindingOf(auth)
        activeAccounts.touch(binding.uid)
        // CLI 账号（第 4 种登录方式）只有 CLI 登录态、没有网页 Cookie：不能走
        // sessionFor，那会去读网页保管库而报 credential_missing，magpie 还会把
        // 账号标成 signed out（#49）。CLI 自身也没有额度查询命令，如实回空额度、
        // 不带 error / signIn ——成功读取也会顺带把之前误标的登录失效清掉。
        if (binding.source === 'cli') return { windows: [] }
        const session = sessionFor(auth)
        // 额度轮询节流：magpie 开着窗口时可能每分钟
        // 调几次 usage，每次都打 4 个上游接口的话后台流量本身就把账号送进风控。
        // 缓存 30 秒 + 同一时刻只跑一次 + 12 秒整体超时。
        if (session.usageCache && Date.now() - session.usageCache.at < USAGE_TTL) {
          return session.usageCache.value
        }
        if (session.usagePending) return session.usagePending
        const pending = computeUsage(session).then((value) => {
          session.usageCache = { at: Date.now(), value }
          // 额度到了，把概览快照也刷新一下（页面里的账号行就是从这里来的）
          scheduleOverviewWrite()
          return value
        }).finally(() => {
          if (session.usagePending === pending) session.usagePending = undefined
        })
        session.usagePending = pending
        return pending
      },

      // ------------------------------------------------------------ 每日签到
      async checkin(getAuth) {
        const auth = await getAuth()
        const binding = bindingOf(auth)
        activeAccounts.touch(binding.uid)
        // CLI 账号没有网页登录态：签到查询走 sessionFor 会报 credential_missing
        // 并被当成登录失效（#49）。明确告诉它不适用，也不碰网页 Session。
        if (binding.source === 'cli') {
          return { outcome: 'inactive', message: 'CLI 账号只有 ACP 模型，不提供网页签到查询' }
        }
        return runCheckin(sessionFor(auth))
      },
    },

    // ------------------------------------------------------- 每个账号的模型
    provider: {
      id: PROVIDER,
      async models(provider, { auth } = {}) {
        if (!auth) return provider.models
        const binding = bindingOf(auth)
        activeAccounts.touch(binding.uid)
        // source === 'cli' 的账号只有 CLI 登录态，没有网页 Cookie：不能走 sessionFor
        // （那会去读网页凭据）。它只有该 cliUid 自己的 ACP 模型：ACP 没装/没登录
        // 就是 {}，不回退网页基线。
        if (binding.source === 'cli') {
          const cliUid = resolveCliUid(binding)
          try {
            const only = acpMagpieModels(await acpModels(cliUid), provider.models)
            lastModelCatalog = only
            scheduleOverviewWrite()
            return only
          } catch (error) {
            log('warn', `ACP 模型挂载失败：${error?.message}`)
            return {}
          }
        }
        let base = provider.models
        let fellBackWhy = ''
        try {
          const catalog = await sessionFor(auth).models()
          base = magpieModels(catalog, PROVIDER)
        } catch (error) {
          log('warn', `获取豆包工作模型失败：${error?.message}`)
          if (error?.signIn) throw error
          fellBackWhy = `豆包工作的模型列表没取到：${error?.message ?? error}`
        }
        // ACP 模型是本地 CLI 的能力，跟账号无关：CLI 没装或没登录就加不上，
        // 但那不该影响网页那条路的模型列表。
        try {
          const acpList = await acpModels(resolveCliUid(binding))
          if (acpList.length) Object.assign(base, acpMagpieModels(acpList, base))
        } catch (error) {
          log('warn', `ACP 模型挂载失败：${error?.message}`)
        }
        // 退回基线时把原因带上，magpie 才会显示真原因而不是它自己的通用猜测（#37）
        lastModelCatalog = base
        scheduleOverviewWrite()
        return fellBackWhy ? markFellBack(base, fellBackWhy) : base
      },
    },
  }
}

export const _internal = {
  PROVIDER,
  acpMagpieModels,
  FALLBACK_BOT,
  listAccounts,
  loadAccount,
  removeAccount,
  // 路由纯函数与按账号的 ACP 状态（测试用；不改默认导出的插件形状）。
  resolveCliUid,
  getAcpClient,
  acpModels,
  acpClients,
  acpCatalogs,
  acpProbes,
  getActiveAcpKey: () => activeAcpKey,
  resetAcpState: () => {
    acpClients.clear()
    acpCatalogs.clear()
    acpProbes.clear()
    activeAcpKey = null
    acpSwitch = Promise.resolve()
  },
}
