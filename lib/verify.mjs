/**
 * 半自动过验证。
 *
 * 风控被触发时，豆包要的是「在网页上发一句话」。插件拿这个账号已有的 Cookie
 * 开一个浏览器窗口、停在聊天页，再自动把这句话发出去——用户不用自己去翻网址、
 * 找账号、再回来重试。
 *
 * 窗口开着的同时插件看着冷却计时（session.challengeLeft()），
 * 冷却一结束就把窗口关上、临时目录清掉。
 *
 * **默认自动开窗**，要关就设 DOUBAO_VERIFY_WINDOW=off。
 * 0.5.2 曾经按 issue #24 改成默认关（agent 后台跑时突然弹浏览器很打扰），
 * 但那样风控只能靠用户自己去网页过——多个账号时很折腾。这里改回默认开，
 * 留了 off / manual 两个开关；同一个账号 60 秒内只开一次（ATTEMPT_COOLDOWN），
 * 用户手动关掉的窗口这一轮冷却里不再重开（userClosed）。
 *
 * 发完那句话如果弹了滑块 / 点选验证码，截图会落在数据目录的 verify/ 下，
 * 那一步得人点。
 */
import { readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { launchDebugBrowser } from './cdp.mjs'

const CHAT_URL = 'https://www.doubao.com/chat/'
/** 灌 Cookie 用的 URL：按 www.doubao.com 的 host-only cookie 灌（见 writeCookies） */
const COOKIE_URL = 'https://www.doubao.com/'

/** 自动开窗是否开启。默认开；要关就设 DOUBAO_VERIFY_WINDOW=off（或 0 / false / manual）。 */
export function autoWindowEnabled() {
  const flag = String(process.env.DOUBAO_VERIFY_WINDOW ?? '').trim().toLowerCase()
  if (!flag) return true
  return !(flag === 'off' || flag === '0' || flag === 'false' || flag === 'no' || flag === 'manual')
}

/** 正在开的窗口，按账号记。同一个账号不重复开。 */
const openWindows = new Map()

/** 自动验证窗口的「等放行就关」轮询定时器，按账号记。 */
const passWatchers = new Map()

/** 轮询冷却是否结束的间隔。 */
const PASS_POLL_MS = 30_000

/** 启动时清理的过期临时 profile：超过这个时间还没人用就删掉 */
const STALE_PROFILE_MS = 60 * 60 * 1000

/**
 * 清掉临时目录里过期的 `doubao-login-*` profile 目录（issue #47）。
 *
 * 自动验证窗口的浏览器是 detached 起的：用户手动关了窗口、或插件重载/重启后，
 * 对应的临时 profile 就没人删了（每次 170–200MB）。启动时顺手清掉过期的。
 */
export function cleanupStaleProfiles({ dir = tmpdir(), maxAgeMs = STALE_PROFILE_MS, now = Date.now() } = {}) {
  let removed = 0
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith('doubao-login-')) continue
      const path = join(dir, name)
      try {
        const info = statSync(path)
        if (!info.isDirectory()) continue
        if (now - info.mtimeMs < maxAgeMs) continue
        rmSync(path, { recursive: true, force: true })
        removed += 1
      } catch { /* 还占着的就等下次启动再删 */ }
    }
  } catch { /* 目录读不了就算了 */ }
  return removed
}

/**
 * 等验证窗口的账号被服务端放行，然后自动关掉窗口（issue #47）。
 *
 * 之前 autoPass 发完「你好」就结束了：`closeVerifyWindow` 有定义、没调用点，
 * 验证过了窗口也不会关，一直挂在桌面上。
 *
 * 这里在窗口开着的时候每隔 PASS_POLL_MS 看一次 session.challengeLeft()，
 * 冷却归零就 closeVerifyWindow（kill 进程树 + 删临时目录）。
 * 不再拿 /alice/user/launch 去「探测放没放行」——那个接口在对话仍被拦时照样 200，
 * 探测会误判成已放行（也正因为如此，session 里已经去掉了 probeChallenge）。
 */
export function watchPass(session, uid, { pollMs = PASS_POLL_MS } = {}) {
  if (!uid || passWatchers.has(uid)) return false
  const tick = async () => {
    passWatchers.delete(uid)
    if (!openWindows.has(uid)) return
    let passed = false
    try {
      const left = session?.challengeLeft?.()
      passed = typeof left === 'number' && left === 0
    } catch { /* 取值失败就当还没结束 */ }
    if (passed) {
      await closeVerifyWindow(session).catch(() => {})
      return
    }
    if (openWindows.has(uid)) passWatchers.set(uid, setTimeout(tick, pollMs))
  }
  const timer = setTimeout(tick, pollMs)
  timer.unref?.()
  passWatchers.set(uid, timer)
  return true
}

/** 停掉某个账号的等放行轮询 */
function stopWatch(uid) {
  const timer = uid ? passWatchers.get(uid) : undefined
  if (timer) clearTimeout(timer)
  if (uid) passWatchers.delete(uid)
}

/** 上次尝试开窗口的时间，按账号记。防止一个反复失败的重试把窗口弹爆。 */
const lastAttempt = new Map()

/**
 * 用户主动关掉的账号。关掉之后这一轮冷却里不再自动重开——
 * issue #24 里用户反馈的就是「关掉后每分钟又弹一次」。
 */
const userClosed = new Map()

/** 同一个账号两次尝试开窗口至少隔这么久 */
const ATTEMPT_COOLDOWN = 60_000

/**
 * 给这个账号开一个过验证窗口。
 *
 * @param {object} session DesktopSession
 * @param {object} [options]
 * @param {boolean} [options.userInitiated] 用户主动点的。主动触发时忽略所有拦阻条件。
 * @returns {Promise<{ opened: boolean, reason?: string }>}
 */
export async function openVerifyWindow(session, { userInitiated = false } = {}) {
  const uid = session.binding?.uid
  if (!uid) return { opened: false, reason: '这个账号没有 uid，无法定位' }

  const existing = openWindows.get(uid)
  if (existing) {
    // 已经开着就不重复开：用户可能正在里面操作，再开一个只会让他更困惑
    return { opened: false, reason: '验证窗口已经开着' }
  }

  if (!userInitiated) {
    // 用户主动关过，就别再自作主张开
    if (userClosed.has(uid)) {
      return { opened: false, reason: '用户关掉了窗口' }
    }
    // 一个请求失败后 magpie 会换账号重试，同账号也可能被连着打几次。
    // 不节流的话每次失败都会弹一个新窗口出来。
    const last = lastAttempt.get(uid) ?? 0
    if (Date.now() - last < ATTEMPT_COOLDOWN) {
      return { opened: false, reason: '刚刚已经尝试过了' }
    }
  }
  lastAttempt.set(uid, Date.now())
  userClosed.delete(uid)

  // 把账号的 Cookie 写成浏览器能读的形式。
  // Chrome 的 --user-data-dir 是空目录，不灌 Cookie 打开就是未登录状态，
  // 用户还得再登一次——那就失去"省事"的意义了。
  const cookies = [...(session.jar?.cookies?.values?.() ?? [])]
  if (!cookies.length) return { opened: false, reason: '没有可用的 Cookie' }

  let browser
  try {
    // 开 about:blank 而不是直接开 chat：先在空白页把 Cookie 灌好，再导航到
    // /chat/。如果先访问了 chat 页（匿名态），它会把「未登录」记进页面状态，
    // 之后 reload 也不认（实测：reload 后还是登录按钮）。
    browser = await launchDebugBrowser({ url: 'about:blank' })
  } catch (error) {
    return { opened: false, reason: error.message }
  }

  let cdp = null
  try {
    cdp = await writeCookies(browser.port, cookies)
  } catch {
    // 灌 Cookie 失败也还能用：用户手动登录即可，窗口已经开了
  }

  openWindows.set(uid, browser)
  // 窗口被用户手动关掉（浏览器进程退出）：清掉记录、停掉等放行的轮询；
  // 临时目录由 cdp 那边在进程退出时删（#47）。
  browser?.onExit?.(() => {
    if (openWindows.get(uid) === browser) openWindows.delete(uid)
    stopWatch(uid)
  })
  // 灌进去了就自动把验证要的那句话发出去（#40 之后默认就开窗了）
  if (cdp) autoPass(cdp).catch(() => {})
  // 窗口开着的时候就轮询服务端是否放行，放行后自己把窗口关掉（#47）
  watchPass(session, uid)
  return { opened: true }
}

/**
 * 通过 CDP 把 Cookie 灌进刚开的浏览器，并把会话留出来给后面自动发消息用。
 *
 * 之前这里调的是 readViaDebugPort —— 它返回的是 Cookie 数组，不是会话对象
 * （`session?.send` 永远是 undefined），循环跑满 40 次之后抛超时，又被
 * openVerifyWindow 的 catch 静默吞掉。结果窗口是开了，但里面是没登录的
 * 登录页——用户还得再登一次（多账号时根本登不回来）。
 */
async function writeCookies(port, cookies) {
  const { attachPage } = await import('./cdp.mjs')
  // 先等页面（about:blank）起来
  for (let i = 0; i < 40; i++) {
    let cdp
    try {
      cdp = await attachPage(port)
      // 两个踩过的坑：
      //  1. jar 里的 domain 是不带点的 `doubao.com`，直接传 CDP 会被当成
      //     host-only cookie，只给 doubao.com 自己——www.doubao.com 收不到。
      //     结果 sessionid 进不了页面请求，页面还是登录页。统一用 url 形式
      //     按 www.doubao.com 灌。
      //  2. 必须灌完再导航（浏览器开的是 about:blank），理由见 openVerifyWindow。
      const list = cookies
        .filter((c) => c?.name)
        .map((c) => ({
          name: c.name,
          value: c.value ?? '',
          url: COOKIE_URL,
          secure: c.secure ?? true,
          httpOnly: c.httpOnly ?? false,
          sameSite: c.sameSite || 'Lax',
        }))
      if (list.length) await cdp.send('Network.setCookies', { cookies: list })
      await cdp.send('Page.navigate', { url: CHAT_URL })
      return cdp
    } catch {
      try { cdp?.close?.() } catch { /* ignore */ }
    }
    await new Promise((r) => setTimeout(r, 250))
  }
  throw new Error('浏览器启动超时')
}

/** 自动验证时发的那句话。要短、像正常消息，别带指令感。 */
const AUTO_SAY = '你好'

/** 聊天页输入框的候选选择器，挑第一个可见的 */
const EDITOR_FOUND = `(() => {
  const sels = ['textarea', '[contenteditable="true"]', '[contenteditable=""]'];
  for (const s of sels) { const el = document.querySelector(s); if (el && el.offsetParent !== null) return s; }
  return '';
})()`

/** 页面上疑似验证码的东西（iframe / 可见的 captcha、verify 元素） */
const CAPTCHA_FOUND = `(() => {
  const hits = [];
  for (const f of document.querySelectorAll('iframe')) {
    const s = f.src || '';
    if (/captcha|verify|secsdk|security/i.test(s)) hits.push('iframe ' + s.slice(0, 100));
  }
  for (const el of document.querySelectorAll('[class*="captcha" i],[id*="captcha" i]')) {
    if (el.offsetParent !== null) hits.push((el.tagName || '').toLowerCase() + ' ' + String(el.className || el.id).slice(0, 60));
  }
  return hits.slice(0, 5);
})()`

/** 在页面里跑一段 JS，返回它的值 */
async function pageEval(cdp, expression) {
  const r = await cdp.send('Runtime.evaluate', { expression, returnByValue: true })
  if (r?.exceptionDetails) throw new Error(r.exceptionDetails?.text || '页面脚本出错')
  return r?.result?.value
}

/** 轮询等某个条件成立（页面加载完、输入框出现） */
async function waitUntil(cdp, expression, { tries = 40, gap = 500 } = {}) {
  for (let i = 0; i < tries; i++) {
    try { if (await pageEval(cdp, expression)) return true } catch { /* 页面还在导航 */ }
    await new Promise((r) => setTimeout(r, gap))
  }
  return false
}

/** 把验证码那一屏截下来，落到数据目录的 verify/ 下，方便用户回来看 */
async function saveCaptchaShot(cdp) {
  try {
    const { data } = await cdp.send('Page.captureScreenshot', { format: 'png' })
    if (!data) return
    const { mkdir, writeFile } = await import('node:fs/promises')
    const { join } = await import('node:path')
    const { cacheRoot } = await import('./paths.mjs')
    const dir = join(cacheRoot(), 'verify')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, `captcha-${Date.now()}.png`), Buffer.from(data, 'base64'))
  } catch { /* 截图失败就算了 */ }
}

/**
 * 打开窗口后自动把验证要的那句话发出去。
 *
 * 豆包要的「人工验证」就是在网页聊天页发一句话。流程：等页面加载完 →
 * 找输入框 → 打字 → 回车 → 看有没有弹验证码（弹了就截图落盘，那步得人点）。
 *
 * 接受任意带 `send(method, params)` 的对象（cdp.mjs 的 connect() 返回的也是它），
 * 测试里直接喂个假的就行。
 *
 * @returns {Promise<{ sent: boolean, captcha: boolean, captchaHits?: string[] }>}
 */
export async function autoPass(cdp, { gap = 500 } = {}) {
  if (!cdp?.send) return { sent: false, captcha: false }

  // 浏览器是从 about:blank 导航过来的：先等地址变成 /chat/ 且 readyState complete。
  // 只等 readyState 不行——about:blank 一开始就是 complete。
  await waitUntil(cdp, `location.href.includes('doubao.com/chat') && document.readyState === 'complete'`, { tries: 60, gap })

  // 输入框是 SPA 后渲染的，可能比 readyState 晚一点出来
  let sel = ''
  for (let i = 0; i < 40; i++) {
    try { sel = await pageEval(cdp, EDITOR_FOUND) } catch { /* 还在导航 */ }
    if (sel) break
    await new Promise((r) => setTimeout(r, gap))
  }
  if (!sel) return { sent: false, captcha: false }

  await pageEval(cdp, `(() => { const el = document.querySelector(${JSON.stringify(sel)}); if (el) el.focus(); return !!el; })()`)
  await cdp.send('Input.insertText', { text: AUTO_SAY })
  await new Promise((r) => setTimeout(r, 200))
  for (const type of ['keyDown', 'keyUp']) {
    await cdp.send('Input.dispatchKeyEvent', {
      type, key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13, nativeVirtualKeyCode: 13,
    })
  }

  // 给它一点时间出验证码
  let hits = []
  for (let i = 0; i < 10; i++) {
    try { hits = (await pageEval(cdp, CAPTCHA_FOUND)) || [] } catch { /* ignore */ }
    if (Array.isArray(hits) && hits.length) break
    if (i === 9) break
    await new Promise((r) => setTimeout(r, gap))
  }
  const captcha = Array.isArray(hits) && hits.length > 0
  if (captcha) {
    console.warn(`[doubao] 验证窗口里出现验证码（${hits[0]}），截图已存到数据目录 verify/ 下，这一步得人点。`)
    await saveCaptchaShot(cdp)
  }
  return { sent: true, captcha, ...(captcha ? { captchaHits: hits } : {}) }
}

/**
 * 关掉这个账号的验证窗口。
 *
 * @param {object} session
 * @param {object} [options]
 * @param {boolean} [options.byUser] 是用户关的。记下来，这一轮冷却里别自动重开。
 */
export async function closeVerifyWindow(session, { byUser = false } = {}) {
  const uid = session.binding?.uid
  const browser = uid ? openWindows.get(uid) : undefined
  if (uid) stopWatch(uid)
  if (!browser) return false
  openWindows.delete(uid)
  // 关掉之后允许立刻重开：用户可能是点错了或想换个方式
  lastAttempt.delete(uid)
  // 用户明确关掉了，就不要再自作主张弹出来（issue #24）
  if (byUser && uid) userClosed.set(uid, Date.now())
  try { await browser.close() } catch { /* 已经关了 */ }
  return true
}

/** 有没有开着的窗口 */
export function hasVerifyWindow(session) {
  return openWindows.has(session.binding?.uid)
}

/**
 * 风控时给用户的提示。
 *
 * 默认会开窗（并在窗口里自动发一句话），要关设 DOUBAO_VERIFY_WINDOW=off。
 */
export function verifyHint(session) {
  const enabled = autoWindowEnabled()
  if (enabled) {
    return '已尝试为你打开验证窗口并自动发一条消息；如果没弹出来，手动打开 https://www.doubao.com/chat/ 发一句话即可。'
  }
  return '打开 https://www.doubao.com/chat/ 发一句话即可解除验证；验证通过后插件会自动探测并恢复。'
}

export const _internal = { openWindows, userClosed, passWatchers, watchPass, cleanupStaleProfiles }

// 插件启动时顺手清掉上次残留的过期临时 profile（#47）
try { cleanupStaleProfiles() } catch { /* 清理失败不影响插件 */ }
