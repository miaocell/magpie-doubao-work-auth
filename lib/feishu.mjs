/**
 * 飞书里的豆包工作登录态。
 *
 * 飞书把豆包工作当成内嵌网页跑在自己的 Chromium 里，那里登录用的是一整套
 * passport SSO 票据（passport_access_token、ttwid、x-flow-device-id…），
 * 不是网页版那对 sessionid。票据存在飞书自己的 profile 目录里：
 *
 *   %APPDATA%\LarkShell\aha\users\<hash>\profile_<scene>\Network\Cookies
 *
 * 要做成这件事得跨三个坎：
 *
 *   - 飞书开着时 Cookies 库被独占锁住，copyFile / readFile 都会 EBUSY。
 *     Windows 上走一次卷影副本（VSS）从快照里拷文件，锁对快照无效，用户不用退出飞书。
 *   - 登录态落在哪个 profile 不确定（aha/users/<hash>/ 下面有好几个 scene，
 *     老版本还有 Default / Profile N）。所以把所有 Cookies 库都找出来读一遍，
 *     带着登录票据的、最近被写过的那份优先，其余按票据完整度打分。
 *   - 票据会轮换：飞书开着时 ttwid / msToken 会刷新。这里每次调用都重读盘，
 *     会话定期（见 FEISHU_TTL）或服务端说登录过期时再读一次，就自动续上了。
 */
import { copyFile, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { unprotect } from './dpapi.mjs'
import { readCookies } from './sqlite.mjs'
import { _internal as desktopInternal } from './desktop.mjs'
import { DesktopSession } from './session.mjs'
import { ProviderError } from './errors.mjs'
import { loadAccount } from './vault.mjs'

/** 飞书客户端的 User Data 目录候选（命中概率从高到低） */
export function feishuUserDataDirs() {
  const home = homedir()
  const roaming = process.env.APPDATA || join(home, 'AppData', 'Roaming')
  const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
  if (process.platform === 'win32') {
    return [
      join(roaming, 'LarkShell'),
      join(roaming, 'Feishu'),
      join(roaming, 'Lark'),
      join(local, 'Feishu'),
      join(local, 'Lark'),
      join(local, 'Doubao', 'User Data'),
      join(local, 'DoubaoWork', 'User Data'),
      join(roaming, 'Doubao', 'User Data'),
      join(roaming, 'DoubaoWork', 'User Data'),
    ]
  }
  if (process.platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    return [join(support, 'LarkShell'), join(support, 'Feishu'), join(support, 'Lark'), join(support, 'Doubao')]
  }
  const config = process.env.XDG_CONFIG_HOME || join(home, '.config')
  return [join(config, 'LarkShell'), join(config, 'Feishu'), join(config, 'Lark'), join(config, 'Doubao')]
}

/** 在 User Data 下面把所有 Cookies 库找出来（新旧两种布局：直接放 / 放 Network/ 里） */
async function findCookieStores(root, depth = 0, found = []) {
  if (depth > 4) return found
  let entries
  try { entries = await readdir(root, { withFileTypes: true }) }
  catch { return found }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    if (entry.name === 'Cache' || entry.name === 'Code Cache' || entry.name === 'GPUCache') continue
    const dir = join(root, entry.name)
    if (entry.name === 'Network') {
      const db = join(dir, 'Cookies')
      if (existsSync(db)) found.push(db)
      continue
    }
    if (existsSync(join(dir, 'Cookies'))) found.push(join(dir, 'Cookies'))
    await findCookieStores(dir, depth + 1, found)
  }
  return found
}

/* --------------------------------------------------------------- 快照 */

/** 卷影副本脚本：给系统卷拍快照，再从快照里把被锁的那个文件拷出来 */
function vssScript(source, destination) {
  const volume = source.slice(0, 2) // "C:"
  const esc = (text) => String(text).replace(/'/g, "''")
  return [
    "$ErrorActionPreference='Stop'",
    `$src='${esc(source)}'`,
    `$dst='${esc(destination)}'`,
    `$c=(Get-WmiObject -List Win32_ShadowCopy).Create('${volume}\\','ClientAccessible')`,
    'if($c.ReturnValue -ne 0){ exit 2 }',
    '$sc=Get-WmiObject Win32_ShadowCopy | Where-Object { $_.ID -eq $c.ShadowID }',
    'try{',
    // Copy-Item 不认 \\?\GLOBALROOT 前缀，会静默什么都不做——得走 .NET。
    '  [System.IO.File]::Copy($sc.DeviceObject + $src.Substring(2), $dst, $true)',
    '  if(-not (Test-Path $dst)){ exit 3 }',
    '} catch { exit 4 } finally { $sc.Delete() }',
  ].join('\n')
}

/**
 * 给 .ps1 文件加 UTF-8 BOM。
 *
 * 提权的路径要把脚本落成文件交给 powershell.exe -File；Windows PowerShell 5.1
 * 读没有 BOM 的脚本会按系统 ANSI（中文系统是 GBK）解码。路径里带中文用户名时，
 * 字节被解成乱码、脚本就找不到源文件——加 BOM 才按 UTF-8 读。
 */
export function ps1WithBom(script) {
  return `\uFEFF${script}`
}

/** 跑一段 PowerShell；退出码非零即 reject */
function runPowerShell(script, timeout = 60_000) {
  return new Promise((resolve, reject) => {
    execFile(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', script],
      { windowsHide: true, timeout },
      (error) => (error ? reject(error) : resolve()),
    )
  })
}

/**
 * 用卷影副本拷被锁的文件。普通权限建不了快照；elevate=true（只在首次登录）
 * 时用管理员身份再试一次，桌面上会弹一次 UAC。
 */
async function vssCopy(source, destination, elevate = false, workDir = '') {
  try {
    await runPowerShell(vssScript(source, destination), 60_000)
  } catch (error) {
    if (!elevate || !workDir) throw error
    const scriptFile = join(workDir, `vss-${Date.now()}.ps1`)
    await writeFile(scriptFile, ps1WithBom(vssScript(source, destination)), 'utf8')
    const esc = (text) => String(text).replace(/'/g, "''")
    const launcher = [
      "$ErrorActionPreference='Stop'",
      'try {',
      `  $p = Start-Process -FilePath 'powershell.exe' -Verb RunAs -ArgumentList @('-NoProfile','-NonInteractive','-ExecutionPolicy','Bypass','-File','${esc(scriptFile)}') -PassThru -Wait`,
      '  exit $p.ExitCode',
      '} catch { exit 5 }',
    ].join('\n')
    await runPowerShell(launcher, 180_000)
  }
}

/**
 * 给 Cookies 库取一份能读的快照：先试直接拷 / 直接读（飞书没开时够用），
 * 被锁就走卷影副本。
 */
async function readableSnapshot(source, workDir, elevate = false) {
  const snapshot = join(workDir, `Cookies-${createHash('sha1').update(source).digest('hex').slice(0, 8)}`)
  const readonly = new Set(['EBUSY', 'EPERM', 'EACCES'])
  const problems = []

  try {
    await copyFile(source, snapshot)
    return { snapshot, via: 'copy' }
  } catch (error) {
    problems.push(`copy:${error.code}`)
    if (!readonly.has(error.code)) throw error
  }
  try {
    await writeFile(snapshot, await readFile(source))
    return { snapshot, via: 'read' }
  } catch (error) {
    problems.push(`read:${error.code}`)
  }
  if (process.platform === 'win32') {
    try {
      await vssCopy(source, snapshot, elevate, workDir)
      return { snapshot, via: 'vss' }
    } catch {
      problems.push('vss:建不了卷影副本（一般是没有管理员权限）')
    }
  }
  const advice = process.platform === 'win32'
    ? '\n\n两个办法：\n  1. 用管理员身份运行一次 magpie（建卷影副本要权限）；\n  2. 或者先退出飞书，再点一次「接入飞书」。'
    : '\n\n请先退出飞书客户端再试。'
  throw new Error(`飞书正在运行，Cookies 库被独占（${problems.join(' / ')}）。${advice}`)
}

/* --------------------------------------------------------------- 解密 */

const DPAPI_MARK = Buffer.from('DPAPI', 'ascii')
let cachedMaster = null

/** 飞书 Local State 里的加密主密钥（DPAPI 包着） */
async function masterKey(userDataDir) {
  if (cachedMaster?.dir === userDataDir) return cachedMaster.key
  const statePath = join(userDataDir, 'Local State')
  let state
  try { state = JSON.parse(await readFile(statePath, 'utf8')) }
  catch (error) {
    if (error.code === 'ENOENT') throw new Error(`${userDataDir} 下没有 Local State，不是飞书的数据目录。`)
    throw new Error(`读 ${statePath} 失败：${error.message}`)
  }
  const encoded = state?.os_crypt?.encrypted_key
  if (!encoded) throw new Error('Local State 里找不到 os_crypt.encrypted_key。')
  const blob = Buffer.from(encoded, 'base64')
  if (!blob.subarray(0, 5).equals(DPAPI_MARK)) throw new Error('encrypted_key 的格式不对（不是 DPAPI）。')
  const key = await unprotect(blob.subarray(5))
  if (key.length !== 32) throw new Error(`主密钥长度不对：${key.length} 字节。`)
  cachedMaster = { dir: userDataDir, key }
  return key
}

/* --------------------------------------------------------------- 票据 */

/** 各个 Cookie 值多少分——能直接换出会话的排最前 */
const TICKET_SCORE = new Map(Object.entries({
  passport_access_token: 100,
  sessionid: 90,
  sessionid_ss: 90,
  'x-flow-device-id': 20,
  ttwid: 20,
  msToken: 10,
  bd_sso_hi3jfd: 10,
  passport_csrf_token: 5,
}))

const LOGIN_COOKIES = new Set(['passport_access_token', 'sessionid', 'sessionid_ss'])

/** 从某个 Cookies 库里解出豆包相关的 Cookie */
async function cookiesFromDb(storePath, userDataDir, workDir, elevate = false) {
  const { snapshot, via } = await readableSnapshot(storePath, workDir, elevate)
  for (const suffix of ['-wal', '-shm']) {
    try { await copyFile(`${storePath}${suffix}`, `${snapshot}${suffix}`) } catch { /* 没有就算了 */ }
  }
  const key = await masterKey(userDataDir)
  const { rows } = await readCookies(snapshot)

  const cookies = []
  for (const row of rows) {
    const host = String(row.host || '')
    if (!/(^|\.)doubao\.com$/.test(host) && !/(^|\.)bytedance\.com$/.test(host)) continue
    let value = String(row.value || '')
    if (!value && row.encrypted?.length) {
      for (const candidate of [host, host.replace(/^\./, ''), `.${host.replace(/^\./, '')}`]) {
        try {
          const plain = desktopInternal.decryptValue(key, Buffer.from(row.encrypted), candidate)
          if (plain) { value = plain; break }
        } catch { /* 换下一种 host 写法再试 */ }
      }
    }
    if (!value) continue
    // 解坏了的值是二进制乱码，拼进 Cookie 头会让 fetch 直接报
    // "Header 'Cookie' has invalid value"，只留可打印 ASCII。
    if (/[^\x20-\x7e]/.test(value)) continue
    cookies.push({
      name: String(row.name),
      value,
      domain: host.replace(/^\./, ''),
      path: row.path || '/',
      expires: row.expires || 0,
      secure: Boolean(row.secure),
      httpOnly: Boolean(row.httpOnly),
    })
  }
  return { cookies, via }
}

/** 一组 Cookie 的票据完整度 */
function ticketScore(cookies) {
  let total = 0
  const seen = new Set()
  for (const cookie of cookies) {
    if (seen.has(cookie.name)) continue
    seen.add(cookie.name)
    total += TICKET_SCORE.get(cookie.name) ?? 0
  }
  return total
}

/* --------------------------------------------------------------- 入口 */

/**
 * 读飞书客户端里登着的那个豆包工作账号。
 *
 * @param {object} [options]
 * @param {string} [options.userDataDir] 飞书 User Data 根（不给就按候选位置找）
 * @param {string} [options.profile] 只认某个 profile 子路径（不给就自动挑）
 * @param {boolean} [options.elevate] 允许首次读取时弹一次 UAC 建卷影副本
 * @returns {{profile, cookies, clientInfo, clientVersion, source, storePath, mtimeMs, unreadable, via}}
 */
export async function readFeishuLogin({ userDataDir, profile, elevate = false } = {}) {
  const roots = userDataDir ? [userDataDir] : feishuUserDataDirs()
  const workDir = await mkdtemp(join(tmpdir(), 'doubao-feishu-'))
  const attempts = []
  const candidates = []
  const unreadable = []

  try {
    // 先只定位、按修改时间从新到旧排，再逐个读：
    // 当前账号就是最近被写过的那份；而且每读一个被锁的库都可能弹一次 UAC，
    // 最新那份已经拿到登录票据就没必要再翻旧的。
    const plans = []
    for (const root of roots) {
      if (!existsSync(root)) continue
      for (const store of await findCookieStores(root)) {
        if (profile && profile !== 'auto' && !store.includes(profile)) continue
        let mtimeMs = 0
        try { mtimeMs = (await stat(store)).mtimeMs } catch { /* 取不到时间不碍事 */ }
        plans.push({ root, store, mtimeMs })
      }
    }
    plans.sort((a, b) => b.mtimeMs - a.mtimeMs)

    const hasLogin = (cookies) => cookies.some((cookie) => LOGIN_COOKIES.has(cookie.name) && cookie.value)
    let newestLoginAt = -Infinity
    for (const plan of plans) {
      if (plan.mtimeMs < newestLoginAt) break
      try {
        const { cookies, via } = await cookiesFromDb(plan.store, plan.root, workDir, elevate)
        const score = ticketScore(cookies)
        attempts.push(`${plan.store} → ${cookies.length} 条，得分 ${score}（${via}）`)
        if (cookies.length) candidates.push({ ...plan, cookies, via, score })
        if (hasLogin(cookies)) newestLoginAt = Math.max(newestLoginAt, plan.mtimeMs)
      } catch (error) {
        attempts.push(`${plan.store} → ${error.message}`)
        unreadable.push({ ...plan, error: String(error?.message || error).slice(0, 240) })
      }
    }

    if (!candidates.length) {
      throw new Error(
        '没在飞书里找到豆包工作的登录数据。找过这些位置：\n' +
        (attempts.length ? attempts.map((line) => `  ${line}`).join('\n') : '  （一个飞书数据目录都没找到）') +
        '\n\n确认一下：\n  1. 飞书已安装、已登录，并且打开过里面的「豆包工作」；\n' +
        '  2. 飞书装在别处的话，把它的 User Data 目录填进来。',
      )
    }

    // 飞书是一个用户一个 profile 的布局（aha/users/<hash>）。要的是当前登着的那份：
    // 先看谁带登录票据，再按修改时间从新到旧，时间并列才比分数；
    // 一个带票据的都没有才退回纯按分数挑。
    const signed = candidates.filter((one) => hasLogin(one.cookies))
    const pool = signed.length ? signed : candidates
    pool.sort((a, b) => (b.mtimeMs - a.mtimeMs) || (b.score - a.score))
    const best = pool[0]
    const relative = best.store.slice(best.root.length + 1).replace(/[\\/](Network[\\/])?Cookies$/, '')
    const clientInfo = await identityFromProfile(dirname(best.store))

    return {
      profile: relative || 'auto',
      cookies: best.cookies,
      clientInfo,
      clientVersion: '',
      source: 'feishu',
      storePath: best.store,
      mtimeMs: best.mtimeMs,
      unreadable,
      via: best.via,
    }
  } finally {
    await rm(workDir, { recursive: true, force: true })
  }
}

/** 设备标识：Cookie 里有 x-flow-device-id，web_id / tea_uuid 在 leveldb 里捞 */
async function identityFromProfile(cookiesDir) {
  const profileDir = dirname(dirname(cookiesDir))
  let tokens
  try { tokens = await desktopInternal.findTeaCache(join(profileDir, 'Local Storage', 'leveldb')) } catch { tokens = undefined }
  return {
    deviceId: '',
    webId: tokens?.web_id != null ? String(tokens.web_id) : '',
    teaUuid: tokens?.user_unique_id != null ? String(tokens.user_unique_id) : '',
  }
}

/* ----------------------------------------------------------- 会话与续期 */

/**
 * 飞书来源的会话。
 *
 * 跟「从客户端读一次存进保管库」不一样的地方在于会续期：
 *   - 每隔 FEISHU_TTL（默认 10 分钟）重新读一次飞书的盘（卷影副本）。
 *     飞书开着的时候票据会轮换，重读一遍就续上了。
 *   - 服务端说登录过期时，父类把 readyAt 清零，下一次 ready() 立刻重读。
 *   - 飞书关了 / 卷影失败时，退回保管库里存着的那份凭据，只要没过期就还能用。
 */
const FEISHU_TTL = (() => {
  const raw = Number(process.env.DOUBAO_FEISHU_REFRESH_MS)
  return Number.isFinite(raw) && raw > 0 ? raw : 10 * 60_000
})()

export class FeishuSession extends DesktopSession {
  constructor(binding, options) {
    super(binding, options)
    this.elevateVss = Boolean(options?.elevateVss)
    this.lastReadAt = 0
    this.lastReadVia = ''
    this.lastReadError = ''
    this.lastReadMtime = 0
    this.lastUnreadable = []
  }

  /** 每次都试着读飞书实时盘；读不到再退回保管库 */
  async load() {
    const uid = this.binding.uid || this.uid
    try {
      const live = await readFeishuLogin({
        userDataDir: this.binding.userDataDir || undefined,
        profile: this.binding.profile && this.binding.profile !== 'auto' ? this.binding.profile : undefined,
        // 只有在这次会话还没登录成功（首次导入）时才允许弹 UAC；之后的续期不弹。
        elevate: this.elevateVss && !this.uid,
      })
      this.lastReadAt = Date.now()
      this.lastReadVia = live.via
      this.lastReadError = ''
      this.lastReadMtime = live.mtimeMs || 0
      this.lastUnreadable = live.unreadable || []
      this.profile = live.profile

      // 有比选中的那份更新的 profile 却读不到（多半被占用、又没有管理员权限）：
      // 不能拿别处的旧账号票据顶上，已经登过的就用保管库里的。
      if (uid && (live.unreadable || []).some((one) => one.mtimeMs > (live.mtimeMs || 0))) {
        try {
          const saved = await loadAccount(uid)
          this.lastReadError = '当前飞书 profile 读不到，已用保管库里的凭据'
          return {
            profile: saved.profile || 'vault',
            cookies: saved.cookies,
            clientInfo: saved.clientInfo,
            clientVersion: saved.clientVersion,
            source: 'vault',
          }
        } catch { /* 没存过就继续用 live 的，让认证那步报明确错误 */ }
      }
      return live
    } catch (error) {
      this.lastReadError = String(error?.message || error).slice(0, 400)
      if (!uid) throw error
      const saved = await loadAccount(uid)
      this.lastReadMtime = 0
      this.lastUnreadable = []
      return {
        profile: saved.profile || 'vault',
        cookies: saved.cookies,
        clientInfo: saved.clientInfo,
        clientVersion: saved.clientVersion,
        source: 'vault',
      }
    }
  }

  /** 读到的其实是旧账号、而更新的 profile 读不到时，把登录失败说成人能照做的提示 */
  async initialize(signal) {
    try {
      await super.initialize(signal)
    } catch (error) {
      if (error?.signIn) {
        const newer = this.lastUnreadable
          .filter((one) => one.mtimeMs > this.lastReadMtime)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)[0]
        if (newer) {
          throw new ProviderError(
            '飞书当前这个账号的数据读不到：飞书正在运行，Cookies 被独占，而插件没有权限建卷影副本。' +
            '把飞书完全退出（托盘里也退）后重新点「接入飞书」，或者以管理员身份运行 magpie 再试。',
            401, 'sign_in_expired', { signIn: 'expired' },
          )
        }
      }
      throw error
    }
  }

  /** 比父类长的 TTL：一次卷影副本要 2~3 秒，没必要频繁来 */
  async ready(signal) {
    signal?.throwIfAborted()
    if (this.readyAt && Date.now() - this.readyAt < FEISHU_TTL) return
    this.pending ??= this.initialize(signal).finally(() => { this.pending = undefined })
    await this.pending
    signal?.throwIfAborted()
  }

  /** 诊断用：这份凭据是什么时候、从哪来的 */
  get importState() {
    return {
      at: this.lastReadAt ? new Date(this.lastReadAt).toISOString() : '',
      via: this.lastReadVia,
      ttl: FEISHU_TTL,
      error: this.lastReadError,
    }
  }
}

export const _internal = {
  findCookieStores, readableSnapshot, cookiesFromDb, ticketScore, vssCopy, vssScript, ps1WithBom,
}
