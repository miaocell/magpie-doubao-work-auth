/**
 * Linux 上的三条报告（#55 入口被过滤、#56 隔离路径是 Windows 布局、#57 收不掉进程树）。
 * 这台机器跑不了 Linux，所以把「按平台做决定」的部分抽成纯函数来测：
 * 路径、环境变量、spawn 选项、整组回收的调用都能在 Windows 上验证。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AcpClient, spawnOptionsFor } from '../lib/acp.mjs'
import { loginMethodAllowed } from '../lib/login-methods.mjs'
import { cliDataRootFor, cliLoginDirFor, ensureProfile, envForProfile, profileRootFor } from '../lib/acp-profile.mjs'

test('#55 Linux 保留「从本机 CLI 账号添加」，其它平台专有的入口照旧隐藏', () => {
  const cookie = { keyless: false }
  const browser = { keyless: true }
  const cli = { keyless: true, cli: true }
  const desktop = { keyless: true, desktop: true }

  // Linux：粘贴 Cookie + CLI 账号；浏览器（CDP 没验过）和客户端（DPAPI）都不留
  assert.equal(loginMethodAllowed(cookie, 'linux'), true)
  assert.equal(loginMethodAllowed(cli, 'linux'), true, 'CLI 入口跨平台，不能被 keyless 连坐')
  assert.equal(loginMethodAllowed(browser, 'linux'), false)
  assert.equal(loginMethodAllowed(desktop, 'linux'), false)

  // macOS：浏览器能用，客户端不能
  assert.equal(loginMethodAllowed(browser, 'darwin'), true)
  assert.equal(loginMethodAllowed(cli, 'darwin'), true)
  assert.equal(loginMethodAllowed(desktop, 'darwin'), false)

  // Windows：全都留着
  for (const method of [cookie, browser, cli, desktop]) {
    assert.equal(loginMethodAllowed(method, 'win32'), true)
  }
})

test('#56 Linux 隔离根按 XDG 布局，Windows 保持 AppData', () => {
  const root = profileRootFor('u-linux')
  assert.equal(
    cliDataRootFor('u-linux', 'linux'),
    join(root, '.local', 'share', 'doubao_cli'),
    'Linux 下 CLI 只认 $XDG_DATA_HOME/doubao_cli',
  )
  assert.equal(
    cliLoginDirFor('u-linux', 'linux'),
    join(root, '.local', 'share', 'doubao_cli', 'doubao-cli-pc-login'),
  )
  const env = envForProfile('u-linux', 'linux')
  assert.equal(env.HOME, root)
  assert.equal(env.XDG_DATA_HOME, join(root, '.local', 'share'), '不覆盖 XDG_DATA_HOME 就会被用户真实设置带出去')
  assert.equal(env.LOCALAPPDATA, undefined, 'Linux 不该再注入 Windows 变量')

  // Windows 那条布局不能被动到
  assert.equal(
    cliLoginDirFor('u-win', 'win32'),
    join(profileRootFor('u-win'), 'AppData', 'Local', 'doubao_cli', 'doubao-cli-pc-login'),
  )
  assert.equal(envForProfile('u-win', 'win32').XDG_DATA_HOME, undefined)
})

test('#56 ensureProfile 在 Linux 下建的是 .local/share、.config、.cache', async () => {
  const cache = await mkdtemp(join(tmpdir(), 'acp-linux-profile-'))
  const prev = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = cache
  try {
    const { root, env } = await ensureProfile('u-linux', { fromVault: false, platform: 'linux' })
    assert.equal(root, profileRootFor('u-linux'))
    assert.ok(existsSync(join(root, '.local', 'share')), '数据根必须先建好，CLI 不会替我们建中间层')
    assert.ok(existsSync(join(root, '.config')))
    assert.ok(existsSync(join(root, '.cache')))
    assert.equal(existsSync(join(root, 'AppData')), false, 'Linux 下不该再留 Windows 布局')
    assert.equal(env.XDG_CONFIG_HOME, join(root, '.config'))
  } finally {
    if (prev === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = prev
    await rm(cache, { recursive: true, force: true })
  }
})

test('#57 POSIX 起进程要成组，Windows 不开 detached', () => {
  const linux = spawnOptionsFor({ HOME: '/tmp/x' }, 'linux')
  assert.equal(linux.detached, true, '不成组长就没法 kill(-pid) 收整棵树')
  assert.equal(linux.env.HOME, '/tmp/x')
  // 合并是在父环境上做的：随便挑一个父进程变量，必须原样还在（PATH 在 Windows 上叫 Path，挑键名不挑 PATH）
  const parentKey = Object.keys(process.env)[0]
  assert.equal(linux.env[parentKey], process.env[parentKey], 'env 是在父环境上合并的，不能整个替换')

  const darwin = spawnOptionsFor(undefined, 'darwin')
  assert.equal(darwin.detached, true)
  assert.equal(darwin.env, undefined, '没覆盖项就不传 env')

  const win = spawnOptionsFor({ USERPROFILE: 'C:\\p' }, 'win32')
  assert.equal(win.detached, false, 'Windows 走 taskkill /T，detached 反而会让子进程脱离控制台')
})

test('#57 POSIX 的 stopTree 收整组：先 TERM 再 KILL', async () => {
  const client = new AcpClient({ exe: process.execPath, args: [], idleMs: 0 })
  const calls = []
  const originalKill = process.kill
  process.kill = (pid, signal) => {
    calls.push([pid, signal])
    return true
  }
  let childKilled = false
  client.groupLeader = true
  client.child = {
    pid: 4242,
    exitCode: 0, // 已有退出码：不再等 exit 事件
    signalCode: null,
    kill() { childKilled = true },
    once() {},
  }
  try {
    await client.stopTree('linux')
  } finally {
    process.kill = originalKill
  }
  assert.ok(calls.some(([pid, signal]) => pid === -4242 && signal === 'SIGTERM'), `应先 TERM 整组：${JSON.stringify(calls)}`)
  assert.ok(calls.some(([pid, signal]) => pid === -4242 && signal === 'SIGKILL'), `赖着不走就 KILL 整组：${JSON.stringify(calls)}`)
  assert.equal(childKilled, true, '主进程照旧要 kill')
  assert.equal(client.child, null)
})

test('#57 不是组长时不动别人的进程组', async () => {
  const client = new AcpClient({ exe: process.execPath, args: [], idleMs: 0 })
  const calls = []
  const originalKill = process.kill
  process.kill = (pid, signal) => {
    calls.push([pid, signal])
    return true
  }
  client.groupLeader = false
  client.child = { pid: 5151, exitCode: 0, signalCode: null, kill() {}, once() {} }
  try {
    await client.stopTree('linux')
  } finally {
    process.kill = originalKill
  }
  assert.deepEqual(calls, [], 'kill(-pid) 打的是别人的组，宁可不收')
})
