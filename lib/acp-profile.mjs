/**
 * 每个 cliUid 一套隔离数据根（H1 · 环境隔离，probe/PROBE.md 第 0 节实测）。
 *
 * Windows 下决定 CLI 数据根的是 USERPROFILE（<USERPROFILE>\AppData\Local\doubao_cli\），
 * 单独改 LOCALAPPDATA / HOME 无效；HOME、LOCALAPPDATA、APPDATA 一并指进假 profile，
 * 是把遥测 SDK 也关进隔离区，免得它继续写真实用户目录。
 * Linux / macOS 走 XDG（$XDG_DATA_HOME/doubao_cli），所以那边覆盖 XDG_* 而不是 AppData。
 *
 * 另一个实测硬约束：隔离根里的数据目录必须预先建好，CLI 不会替你建中间层，
 * 缺了直接 exit 1「无法创建应用数据目录」。所以 ensureProfile 先建目录，再谈 spawn。
 */
import { existsSync } from 'node:fs'
import { cp, mkdir } from 'node:fs/promises'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { cacheRoot } from './paths.mjs'

/** CLI 在假 profile 里的数据目录名（与真实环境里的 doubao_cli 同构）。 */
const CLI_DATA_DIR = 'doubao_cli'
const CLI_LOGIN_DIR = 'doubao-cli-pc-login'

/**
 * CLI 数据根在隔离 profile 里的位置。
 *
 * Windows 是 %LOCALAPPDATA%\doubao_cli；Linux / macOS 走 XDG，$XDG_DATA_HOME/doubao_cli
 * （不设时 ~/.local/share/doubao_cli）。只按 Windows 布局写死会让 Linux 上的 CLI
 * 根本读不到我们恢复进去的登录态（issue #56）。
 */
export function cliDataRootFor(cliUid, platform = process.platform) {
  const root = profileRootFor(cliUid)
  if (platform === 'win32') return join(root, 'AppData', 'Local', CLI_DATA_DIR)
  return join(root, '.local', 'share', CLI_DATA_DIR)
}

/** cliUid 会直接当目录名拼进路径，来自 auth.key 这种外部输入：非法字符一律拒绝，防目录穿越。 */
function assertCliUid(cliUid) {
  // 规则与 cli-vault 的 assertUid 一致：只允许字母数字下划线连字符，两边认的是同一批 uid，
  // 顺带挡住路径分隔符、..、盘符和 Windows 保留的尾部点。
  if (typeof cliUid !== 'string' || !/^[A-Za-z0-9_-]+$/.test(cliUid)) {
    throw new Error(`cliUid 不合法：${JSON.stringify(String(cliUid).slice(0, 60))}（只能是字母、数字、下划线、连字符组成的单层目录名）`)
  }
  return cliUid
}

/**
 * 隔离数据根：%LOCALAPPDATA%\magpie-doubao-work-auth\cli-envs\<cliUid>\
 *
 * 为什么不另写一份根目录推导：复用 cacheRoot()，跟插件其它缓存同源；
 * 测试用 DOUBAO_WORK_CACHE 指到临时目录，不碰真实用户目录。
 */
export function profileRootFor(cliUid) {
  assertCliUid(cliUid)
  return join(cacheRoot(), 'cli-envs', cliUid)
}

/** 隔离根下 CLI 实际读写的登录目录（<uid>\ 与 account 指针都在这里）。 */
export function cliLoginDirFor(cliUid, platform = process.platform) {
  return join(cliDataRootFor(cliUid, platform), CLI_LOGIN_DIR)
}

/**
 * 给 AcpClient 的 env 覆盖项（照 probe 实测映射原样给）。
 * 返回值里的路径都在隔离根内部，不含任何真实用户目录。
 *
 * Linux / macOS 必须带上 XDG_*：CLI 用 $XDG_DATA_HOME 决定数据根，只改 HOME
 * 会被用户真实设置里的 XDG_DATA_HOME 带出去（issue #56）。
 */
export function envForProfile(cliUid, platform = process.platform) {
  const root = profileRootFor(cliUid)
  if (platform === 'win32') {
    return {
      USERPROFILE: root,
      HOME: root,
      LOCALAPPDATA: join(root, 'AppData', 'Local'),
      APPDATA: join(root, 'AppData', 'Roaming'),
    }
  }
  return {
    HOME: root,
    USERPROFILE: root,
    XDG_DATA_HOME: join(root, '.local', 'share'),
    XDG_CONFIG_HOME: join(root, '.config'),
    XDG_CACHE_HOME: join(root, '.cache'),
  }
}

/**
 * 准备隔离 profile：建目录；隔离根里还没有该账号的登录数据时，再从 cli-vault 恢复一份。
 *
 * 为什么已经存在就不再恢复：运行中的 CLI 会刷新 session/凭据，vault 里那份可能更旧；
 * 每次 getAcpClient 都覆盖会把刚刷新的登录态打回去，反而把账号弄掉线。
 *
 * @returns {Promise<{ root: string, env: Record<string, string>, restored: boolean, seeded: boolean }>}
 */
export async function ensureProfile(cliUid, { fromVault = true, platform = process.platform } = {}) {
  const root = profileRootFor(cliUid)
  const env = envForProfile(cliUid, platform)
  if (platform === 'win32') {
    // 必须先于 spawn：CLI 只认已经存在的 AppData\Local（Roaming 一起建，挡遥测）。
    await mkdir(join(root, 'AppData', 'Local'), { recursive: true })
    await mkdir(join(root, 'AppData', 'Roaming'), { recursive: true })
  } else {
    await mkdir(join(root, '.local', 'share'), { recursive: true })
    await mkdir(join(root, '.config'), { recursive: true })
    await mkdir(join(root, '.cache'), { recursive: true })
  }

  const seeded = platform === 'win32' ? false : await seedDeviceState(cliUid, platform)
  const restored = fromVault ? await restoreFromVault(cliUid, platform) : false
  return { root, env, restored, seeded }
}

/** 设备身份那几样东西的名字（在 CLI 数据根下）。 */
const DEVICE_STATE = ['device', 'keys', 'cloud_config']

/**
 * Linux / macOS 的 CLI 做设备身份校验要数据根下的 `device`、`keys/`、`cloud_config/`，
 * 缺了就是 `auth_unavailable: 无法访问用于保存设备身份的安全存储`（issue #56）。
 *
 * 这三样是「这台机器」的状态而不是某个账号的私货，所以从真实数据根复制进隔离根；
 * 隔离根里已经有的不覆盖——CLI 自己刷新过的那份更新。
 */
async function seedDeviceState(cliUid, platform) {
  const real = realCliDataRoot()
  if (!real) return false
  const target = cliDataRootFor(cliUid, platform)
  let seeded = false
  for (const name of DEVICE_STATE) {
    const from = join(real, name)
    const to = join(target, name)
    if (!existsSync(from) || existsSync(to)) continue
    try {
      await cp(from, to, { recursive: true, force: false, errorOnExist: false })
      seeded = true
    } catch {
      // 复制不过去不算致命：登录态往往仍然可用，别把添加账号这一步卡死。
    }
  }
  return seeded
}

/** 本机真实 CLI 数据根（`doubao_cli` 那一层），拿不到返回 undefined。 */
function realCliDataRoot() {
  if (process.env.DOUBAO_CLI_LOGIN_DIR) return dirname(process.env.DOUBAO_CLI_LOGIN_DIR)
  const home = homedir()
  if (!home) return undefined
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', 'doubao_cli')
  return join(process.env.XDG_DATA_HOME || join(home, '.local', 'share'), 'doubao_cli')
}

/** 从 cli-vault 把 <uid>\ 恢复到隔离根。返回是否真的恢复了（没有库/库里没有/本地已有都算没恢复）。 */
async function restoreFromVault(cliUid, platform = process.platform) {
  const loginDir = cliLoginDirFor(cliUid, platform)
  // 本地已有登录数据：以本地为准，别用旧备份覆盖。
  if (existsSync(join(loginDir, cliUid))) return false

  let vault
  try {
    vault = await import('./cli-vault.mjs')
  } catch (error) {
    // cli-vault 与 acp-profile 同包发布；只有单独拷这个文件出来跑时才可能缺，
    // 此时没有可恢复的来源，按「库里没有」处理，目录照常可用。
    if (error?.code === 'ERR_MODULE_NOT_FOUND' && String(error?.message).includes('cli-vault.mjs')) return false
    throw error
  }
  if (typeof vault.exportCliAccount !== 'function') return false

  // cli-vault 的 toDir 约定是「CLI 登录根」（<toDir>\<uid>\...），不是 profile 根；
  // 它恢复完后会自己原子写 <toDir>\account 指针，这里不用再补。
  try {
    await vault.exportCliAccount(cliUid, { toDir: loginDir })
  } catch (error) {
    // 库里没有这个 uid（比如账号是在隔离根里新登录的）不算失败，目录照常可用。
    // 其它错误（目录不可写、解密失败）照常往上抛，别把真问题吞掉。
    if (error?.code === 'CLI_VAULT_NOT_FOUND') return false
    throw error
  }
  return true
}
