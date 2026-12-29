/**
 * 浏览器代签。
 *
 * 网页端没有签到按钮，直接调 `/alice/ug/campaign/landing/checkin` 会被服务端
 * 拒（710010702），而且失败的那一次会把当天的领取资格吃掉（见 lib/checkin.mjs
 * 顶部）。但**活动页自己**发的请求是能过的：页面在「电脑版」环境下会渲染签到
 * 卡片（`[data-reward-code="daily_signin"]`），点一下它就由页面的 API 层带上
 * 完整的签名参数去领。
 *
 * 所以这里不拼任何请求：开一个无头浏览器，拿账号的 Cookie 登录态打开活动页，
 * 找到卡片点一下，读页面自己拿到的回执。和用户自己在电脑版上点一下是一回事，
 * 只是没人坐在屏幕前面。
 *
 * 默认开（magpie 只在用户开了「自动签到」或点了「立即签到」时才会调用 checkin），
 * 要关就设 DOUBAO_CHECKIN_BROWSER=off。
 */
import { attachPageWhenReady, launchDebugBrowser } from './cdp.mjs'

/** 活动页地址 */
export const EXPLORE_URL = 'https://www.doubao.com/pc/agent-explore'
/** 签到卡片的选择器 */
export const CARD_SELECTOR = '[data-reward-code="daily_signin"]'
/** 签到请求里固定的一段路径，用来抓回执 */
export const CHECKIN_API = 'landing/checkin'

const UA_BASE = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36'
/** 拿不到客户端版本时的兜底（只影响 UA 里的尾标） */
const DEFAULT_CLIENT_VERSION = '2.33.3'

/** 代签开关。默认开；DOUBAO_CHECKIN_BROWSER=off / 0 / false 关掉。 */
export function browserCheckinEnabled(env = process.env) {
  const flag = String(env.DOUBAO_CHECKIN_BROWSER ?? '').trim().toLowerCase()
  if (!flag) return true
  return !(flag === 'off' || flag === '0' || flag === 'false' || flag === 'no')
}

/**
 * 活动页只对「电脑版」渲染签到卡片。
 *
 * 判据在页面 JS 里看 UA：带 `SamanthaDoubao/<客户端版本>` 的才算。版本取自
 * 账号绑定的客户端版本，没有就用一个已知能过的版本号。
 */
export function desktopUserAgent(clientVersion) {
  const version = String(clientVersion ?? '').trim() || DEFAULT_CLIENT_VERSION
  return `${UA_BASE} SamanthaDoubao/${version}`
}

/**
 * 卡片状态 → 该做什么。
 *
 * 状态由页面探针给：`no_card`（没有卡片）、`card_nobtn`（卡片在但没有按钮，
 * 说明已签）、`btn:<按钮文字>`。纯函数，测试直接喂字符串。
 *
 * @returns {{ action: 'click' | 'stop', status?: 'done' | 'pending' | 'inactive', message?: string }}
 */
export function decideCard(state, { queryOnly = false } = {}) {
  const value = String(state ?? '')
  if (value === 'no_card') {
    return { action: 'stop', status: 'inactive', message: '活动页上没有签到卡片（账号没投放这个活动，或页面没认成电脑版）。' }
  }
  if (value === 'card_nobtn') {
    return { action: 'stop', status: 'done', message: '签到卡片上没有按钮，今天已经签过了。' }
  }
  if (!value.startsWith('btn:')) {
    return { action: 'stop', status: 'inactive', message: `签到卡片状态看不懂：${value.slice(0, 40)}` }
  }
  const text = value.slice(4)
  if (/已签到|已领取|已完成|明日/.test(text)) {
    return { action: 'stop', status: 'done', message: '签到卡片显示今天已经签过了。' }
  }
  if (!/签到|领取/.test(text)) {
    return { action: 'stop', status: 'inactive', message: `签到卡片的按钮是「${text.slice(0, 20)}」，不是可签的状态。` }
  }
  if (queryOnly) {
    return { action: 'stop', status: 'pending', message: '卡片还是可签状态，今天已经点过了，本轮不重复提交。' }
  }
  return { action: 'click' }
}

/** 页面探针：抓住页面自己发的签到请求的回执（fetch 和 XHR 两条路都兜住）。 */
const PROBE_SCRIPT = `(() => {
  const key = '${CHECKIN_API}';
  window.__doubaoCheckin = window.__doubaoCheckin || { body: '' };
  if (window.__doubaoCheckinInstalled) return;
  window.__doubaoCheckinInstalled = 1;
  const keep = (text) => { try { if (text) window.__doubaoCheckin.body = String(text); } catch (_) {} };
  const originalFetch = window.fetch;
  if (typeof originalFetch === 'function') {
    window.fetch = function (...args) {
      const first = args[0];
      const url = String(first && first.url ? first.url : first);
      return originalFetch.apply(this, args).then((response) => {
        if (url.indexOf(key) >= 0) { try { response.clone().text().then(keep); } catch (_) {} }
        return response;
      });
    };
  }
  const open = XMLHttpRequest.prototype.open;
  const send = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__checkinUrl = String(url);
    return open.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (String(this.__checkinUrl || '').indexOf(key) >= 0) {
      this.addEventListener('load', () => { try { keep(this.responseText); } catch (_) {} });
    }
    return send.apply(this, arguments);
  };
})()`

/** 探针：卡片在不在、按钮写了什么 */
const CARD_PROBE = `(() => {
  const card = document.querySelector('${CARD_SELECTOR}');
  if (!card) return 'no_card';
  const button = card.querySelector('button');
  return button ? ('btn:' + String(button.innerText || button.textContent || '').trim().slice(0, 30)) : 'card_nobtn';
})()`

/** 回执 → 结果。纯函数。 */
export function readCheckinReceipt(text) {
  if (!text) return null
  let parsed
  try { parsed = JSON.parse(text) } catch { return null }
  const data = parsed?.data
  if (parsed?.code === 0 && data && data.checked_in === true) {
    return {
      status: 'claimed',
      credit: Number(data.reward_amount) || 0,
      streak: Number(data.continuous_days) || 0,
      message: `签到成功${data.reward_amount ? `，获得 ${data.reward_amount} 额度` : ''}。`,
    }
  }
  if (parsed?.code === 0 && data) {
    return { status: 'failed', message: '页面说签到没成（checked_in 不是 true）。' }
  }
  const code = parsed?.code ?? parsed?.biz_error?.code
  const msg = parsed?.msg || parsed?.message || parsed?.status_msg || ''
  if (code !== undefined) {
    return { status: 'failed', message: `签到回执：${msg || 'code ' + code}（${code}）` }
  }
  return null
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

/**
 * 拟人鼠标轨迹：从 from 走到 to 的一串点（缓动 + 轻微摆动，终点精确落在 to）。
 *
 * 用真实输入事件（Input.dispatchMouseEvent）而不是 DOM 的 `button.click()`，
 * 是为了让页面收到完整的 pointer / mousemove 序列——只看 DOM click 的风控会起疑。
 */
export function mouseTrail(from, to, steps = 8) {
  const count = Math.max(2, Math.min(20, Number(steps) || 8))
  const points = []
  for (let i = 1; i <= count; i += 1) {
    const t = i / count
    const ease = 1 - (1 - t) ** 2
    const wave = i === count ? 0 : Math.sin(t * Math.PI) * 6
    points.push({
      x: Math.round((from.x + (to.x - from.x) * ease + wave) * 10) / 10,
      y: Math.round((from.y + (to.y - from.y) * ease - wave * 0.5) * 10) / 10,
    })
  }
  return points
}

/** 同一时刻只代签一个账号：几个无头浏览器一起起太占内存。 */
let queue = Promise.resolve()

/**
 * 无头浏览器代签。
 *
 * @param {object} session 账号会话（要能拿到 jar 里的 Cookie 和客户端版本）
 * @param {object} [options]
 * @param {boolean} [options.queryOnly] 只回查、不点击（今天已点过时用）
 * @param {() => Promise<void>} [options.reserve] 点击前落盘「今天点过」的预约
 * @returns {Promise<{ status: 'claimed'|'done'|'pending'|'inactive'|'failed', message?: string, credit?: number, streak?: number }>}
 */
export function browserCheckin(session, options = {}) {
  const run = queue.then(() => runOnce(session, options), () => runOnce(session, options))
  queue = run.catch(() => {})
  return run
}

/**
 * 把会话 jar 里的 Cookie 转成 CDP `Network.setCookies` 参数。
 *
 * 不能只传 `url: 'https://www.doubao.com/'`：那样 Cookie 会变成 `www.doubao.com`
 * host-only，跳转验证时 `accounts.doubao.com` 拿不到登录态，活动页会被踢回
 * `?ghh=1&loginSuccessBackUrl=%2Fpc%2Fagent-explore`。同时过滤空值与已过期项
 * （如 vault 里偶见的 `1969-12-31` 负时间戳）。
 */
export function toCdpCookies(rawCookies, nowSec = Date.now() / 1000) {
  const out = []
  for (const cookie of rawCookies ?? []) {
    if (!cookie?.name || cookie.value === undefined || cookie.value === null || cookie.value === '') continue
    const expires = Number(cookie.expires)
    const hasExpires = Number.isFinite(expires) && expires !== 0
    if (hasExpires && expires <= nowSec) continue
    const rawDomain = String(cookie.domain ?? '').trim()
    const host = rawDomain.replace(/^\./, '')
    const entry = {
      name: String(cookie.name),
      value: String(cookie.value),
      path: cookie.path || '/',
      secure: cookie.secure ?? true,
      httpOnly: cookie.httpOnly ?? false,
    }
    if (!host) {
      entry.url = 'https://www.doubao.com/'
    } else if (rawDomain.startsWith('.') || host === 'doubao.com') {
      entry.domain = `.${host}`
    } else {
      entry.domain = host
    }
    if (hasExpires) entry.expires = expires
    if (cookie.sameSite) entry.sameSite = cookie.sameSite
    out.push(entry)
  }
  return out
}

async function runOnce(session, { queryOnly = false, reserve, timeoutMs = 90_000, headless = true } = {}) {
  const list = toCdpCookies(session?.jar?.cookies?.values?.() ?? [])
  if (!list.length) return { status: 'failed', message: '这个账号没有可用的 Cookie，没法打开活动页。' }

  let browser
  try {
    browser = await launchDebugBrowser({ url: 'about:blank', headless })
  } catch (error) {
    return { status: 'failed', message: `打不开浏览器：${String(error?.message || error).slice(0, 160)}` }
  }

  let cdp
  const deadline = Date.now() + timeoutMs
  const expired = () => Date.now() > deadline

  try {
    cdp = await attachPageWhenReady(browser.port)
    // 页面自己发出去的签到请求，回执从 CDP 网络事件兜一份（探针被页面覆盖掉时还有它）
    let networkBody = ''
    cdp.on('Network.responseReceived', (event) => {
      const url = String(event?.response?.url ?? '')
      if (url.indexOf(CHECKIN_API) < 0 || !event?.requestId) return
      cdp.send('Network.getResponseBody', { requestId: event.requestId })
        .then((reply) => { if (reply?.body) networkBody = reply.body })
        .catch(() => {})
    })

    // 独立的 CDP 初始化并行发，减少串行往返；navigate 必须等它们完成后再发
    await Promise.all([
      cdp.send('Network.enable'),
      cdp.send('Page.enable'),
      cdp.send('Runtime.enable'),
      cdp.send('Network.setUserAgentOverride', { userAgent: desktopUserAgent(session?.clientVersion), acceptLanguage: 'zh-CN,zh;q=0.9' }),
      cdp.send('Page.addScriptToEvaluateOnNewDocument', { source: PROBE_SCRIPT }).catch(() => {}),
      cdp.send('Network.setCookies', { cookies: list }),
    ])
    await cdp.send('Page.navigate', { url: EXPLORE_URL })

    const evaluate = async (expression, extra = {}) => {
      const reply = await cdp.send('Runtime.evaluate', { expression, returnByValue: true, ...extra })
      if (reply?.exceptionDetails) return undefined
      return reply?.result?.value
    }

    // 等卡片渲染（SPA，慢的时候十几秒）：用 250ms 轮询替代 3.5s 盲睡
    let state = 'no_card'
    const cardDeadline = Math.min(deadline, Date.now() + 28_000)
    for (let i = 0; Date.now() < cardDeadline; i++) {
      await sleep(i === 0 ? 500 : 250)
      try { state = String(await evaluate(CARD_PROBE) ?? 'no_card') } catch { state = 'no_card' }
      if (state !== 'no_card') break
    }
    // 页面是导航后才装探针的情况：再补一次（已加载的上下文不会被 addScript 覆盖）
    await evaluate(PROBE_SCRIPT).catch(() => {})

    const decision = decideCard(state, { queryOnly })
    if (decision.action !== 'click') {
      return { status: decision.status, message: decision.message }
    }

    // 真实点击前先落盘预约：点过了今天就不再点第二次
    if (typeof reserve === 'function') await reserve()

    // 点击分两步：先算按钮中心，再走过去用真实输入事件按下抬起。
    // 只发 DOM 的 button.click() 没有 pointerdown/mousemove，页面上一些风控会看这个。
    const center = await evaluate(`(() => {
      const button = document.querySelector('${CARD_SELECTOR} button');
      if (!button) return null;
      const rect = button.getBoundingClientRect();
      return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 };
    })()`).catch(() => null)

    let dispatched = false
    if (center && Number.isFinite(center.x) && Number.isFinite(center.y)) {
      const start = { x: Math.max(20, center.x - 180), y: Math.max(80, center.y - 140) }
      for (const point of mouseTrail(start, center)) {
        await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y, buttons: 0 }).catch(() => {})
        await sleep(18)
      }
      const press = { x: center.x, y: center.y, button: 'left', clickCount: 1 }
      await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...press, buttons: 1 }).catch(() => {})
      await sleep(40)
      await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...press, buttons: 0 }).catch(() => {})
      dispatched = true
    }
    const domClick = () => evaluate(`(() => {
      const button = document.querySelector('${CARD_SELECTOR} button');
      if (!button) return false;
      button.click();
      return true;
    })()`, { userGesture: true })

    if (!dispatched) await domClick()

    // 等回执：先看探针，再看网络事件（250ms 轮询，最多 15s）
    let receipt = null
    let retried = dispatched === false
    const receiptStart = Date.now()
    const receiptDeadline = Math.min(deadline, receiptStart + 15_000)
    while (Date.now() < receiptDeadline) {
      await sleep(250)
      let body = ''
      try { body = String(await evaluate('(window.__doubaoCheckin && window.__doubaoCheckin.body) || ""') ?? '') } catch { /* 页面在跳转 */ }
      receipt = readCheckinReceipt(body || networkBody)
      if (receipt) break
      // 真实输入事件没点着（坐标算错、按钮被遮住）时 4 秒后补一次 DOM 点击
      if (!retried && Date.now() - receiptStart >= 4_000) {
        retried = true
        await domClick().catch(() => {})
      }
    }
    if (!receipt) {
      return { status: 'pending', message: '点了签到但没等到回执，稍后回查签到状态。' }
    }
    return receipt
  } catch (error) {
    return { status: 'failed', message: `打开活动页失败：${String(error?.message || error).slice(0, 160)}` }
  } finally {
    try { cdp?.close?.() } catch { /* ignore */ }
    try { await browser?.close?.() } catch { /* ignore */ }
  }
}

export const _internal = { CARD_PROBE, PROBE_SCRIPT, EXPLORE_URL }
