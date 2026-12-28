import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { profileRootFor, envForProfile, ensureProfile, cliLoginDirFor } from '../lib/acp-profile.mjs'
import { importCliAccount } from '../lib/cli-vault.mjs'

/** 改一组环境变量，返回还原函数。 */
function setEnv(patch) {
  const saved = {}
  for (const [k, v] of Object.entries(patch)) {
    saved[k] = process.env[k]
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  return () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

/**
 * 把插件数据根、CLI 凭据库、CLI 登录目录全部指到临时目录，返回 { base, cache, vault, cliLogin, done }。
 * 真实 LOCALAPPDATA / ~/.config 下的目录一概不碰。
 */
async function withTempCache() {
  const base = await mkdtemp(join(tmpdir(), 'acp-profile-'))
  const cache = join(base, 'cache')
  const vault = join(base, 'vault')
  const cliLogin = join(base, 'sys-login')
  await mkdir(cliLogin, { recursive: true })
  const restoreEnv = setEnv({
    DOUBAO_WORK_CACHE: cache,
    DOUBAO_CLI_VAULT_DIR: vault,
    DOUBAO_CLI_LOGIN_DIR: cliLogin,
    DOUBAO_WORK_VAULT: join(base, 'web-vault'),
  })
  return {
    base,
    cache,
    vault,
    cliLogin,
    async done() {
      restoreEnv()
      await rm(base, { recursive: true, force: true })
    },
  }
}

test('profileRootFor：默认落在 <LOCALAPPDATA>\\magpie-doubao-work-auth\\cli-envs\\<cliUid>', async () => {
  // 只算路径，不建目录。先验证不设覆盖时的默认位置。
  const restore = setEnv({ DOUBAO_WORK_CACHE: undefined })
  try {
    if (process.platform === 'win32') {
      const local = process.env.LOCALAPPDATA
      assert.ok(local, 'Windows 测试环境应有 LOCALAPPDATA')
      assert.equal(
        profileRootFor('3499125756670539'),
        join(local, 'magpie-doubao-work-auth', 'cli-envs', '3499125756670539'),
      )
    } else {
      const base = process.env.XDG_CACHE_HOME || join(process.env.HOME || '', '.cache')
      assert.equal(
        profileRootFor('3499125756670539'),
        join(base, 'magpie-doubao-work-auth', 'cli-envs', '3499125756670539'),
      )
    }
  } finally {
    restore()
  }

  const tmp = await withTempCache()
  try {
    assert.equal(profileRootFor('123'), join(tmp.cache, 'cli-envs', '123'))
    assert.equal(existsSync(join(tmp.cache, 'cli-envs')), false, '纯路径计算不该创建任何目录')
  } finally {
    await tmp.done()
  }
})

test('envForProfile：全部指向隔离根内部，Windows 用 AppData、其它平台用 XDG', async () => {
  const tmp = await withTempCache()
  try {
    const root = profileRootFor('uid-a')
    const env = envForProfile('uid-a')
    if (process.platform === 'win32') {
      assert.deepEqual(Object.keys(env).sort(), ['APPDATA', 'HOME', 'LOCALAPPDATA', 'USERPROFILE'])
      assert.deepEqual(env, {
        USERPROFILE: root,
        HOME: root,
        LOCALAPPDATA: join(root, 'AppData', 'Local'),
        APPDATA: join(root, 'AppData', 'Roaming'),
      }, '映射必须与 probe 实测一致：USERPROFILE 指向根，其余三个指进根的 AppData')
    } else {
      // Linux / macOS：CLI 认 $XDG_DATA_HOME/doubao_cli（#56），只改 HOME 不够
      assert.deepEqual(env, {
        HOME: root,
        USERPROFILE: root,
        XDG_DATA_HOME: join(root, '.local', 'share'),
        XDG_CONFIG_HOME: join(root, '.config'),
        XDG_CACHE_HOME: join(root, '.cache'),
      })
    }
    assert.equal(existsSync(root), false, '只算 env 不该创建目录')
  } finally {
    await tmp.done()
  }
})

test('ensureProfile：预建数据目录，可重复调用', async () => {
  const tmp = await withTempCache()
  try {
    const uid = 'uid-b'
    const root = profileRootFor(uid)
    const first = await ensureProfile(uid, { fromVault: false })
    assert.equal(first.root, root)
    assert.deepEqual(first.env, envForProfile(uid))
    assert.equal(first.restored, false, 'fromVault:false 不该去动凭据库')
    const subdirs = process.platform === 'win32'
      ? [join('AppData', 'Local'), join('AppData', 'Roaming')]
      : [join('.local', 'share'), '.config', '.cache']
    for (const sub of subdirs) {
      const info = await stat(join(root, sub))
      assert.ok(info.isDirectory(), `${sub} 必须预先建好：CLI 不会替你建中间层，缺了直接 exit 1`)
    }

    // 再调一次不能清掉已有内容（比如运行中 CLI 写进去的文件）
    const marker = join(root, subdirs[0], 'marker.txt')
    await writeFile(marker, 'keep', 'utf8')
    const second = await ensureProfile(uid, { fromVault: false })
    assert.equal(second.restored, false)
    assert.equal(existsSync(marker), true, '重复 ensure 不该清目录')
  } finally {
    await tmp.done()
  }
})

test('ensureProfile：新登录但库里没有该账号时不报错，目录照建（restored:false）', async () => {
  const tmp = await withTempCache()
  try {
    const uid = 'uid-c'
    // 库里没有这个 uid（或 cli-vault 尚未就位）时，默认 fromVault:true 也要能准备目录。
    const result = await ensureProfile(uid)
    assert.equal(result.root, profileRootFor(uid))
    assert.equal(result.restored, false)
    const firstDir = process.platform === 'win32' ? 'AppData' : '.local'
    assert.ok((await stat(join(result.root, firstDir))).isDirectory())
  } finally {
    await tmp.done()
  }
})

test('ensureProfile：库里有时恢复 <uid>\\ 与 account 指针到隔离根；本地已有数据则不覆盖', async () => {
  const tmp = await withTempCache()
  try {
    const uid = 'uid-e'
    // 在临时「系统 CLI 登录目录」里造一个假账号，导入库；不碰真实 CLI 数据目录。
    const sourceDir = join(tmp.cliLogin, uid)
    await mkdir(join(sourceDir, 'local-tools'), { recursive: true })
    await writeFile(join(sourceDir, 'session'), 'fake-session-bytes', 'utf8')
    await writeFile(join(sourceDir, 'db_storage.json'), '{"k":1}', 'utf8')
    await writeFile(join(sourceDir, 'device'), 'do-not-copy', 'utf8')
    await importCliAccount(uid)

    const result = await ensureProfile(uid)
    assert.equal(result.restored, true, '库里有的账号应被恢复')
    const loginDir = cliLoginDirFor(uid)
    assert.equal(loginDir, cliLoginDirFor(uid))
    assert.ok(loginDir.startsWith(result.root), '登录目录必须在隔离根里面')
    assert.equal(await readFile(join(loginDir, uid, 'session'), 'utf8'), 'fake-session-bytes')
    assert.equal(await readFile(join(loginDir, uid, 'db_storage.json'), 'utf8'), '{"k":1}')
    assert.equal(existsSync(join(loginDir, uid, 'local-tools')), true, '空目录也要恢复')
    assert.equal(existsSync(join(loginDir, uid, 'device')), false, 'device 不入库也不该被恢复')
    const pointer = JSON.parse(await readFile(join(loginDir, 'account'), 'utf8'))
    assert.deepEqual(pointer, { format: 1, user_id: uid }, 'CLI 靠 account 指针认到恢复的账号')

    // 运行中的 CLI 刷新了 session：再次 ensure 不能拿库里的旧备份覆盖本地
    await writeFile(join(loginDir, uid, 'session'), 'refreshed-by-cli', 'utf8')
    const again = await ensureProfile(uid)
    assert.equal(again.restored, false, '本地已有登录数据时不该再恢复')
    assert.equal(await readFile(join(loginDir, uid, 'session'), 'utf8'), 'refreshed-by-cli')
  } finally {
    await tmp.done()
  }
})

test('非法 cliUid 一律拒绝，不拼出越界路径', async () => {
  const tmp = await withTempCache()
  try {
    const bad = ['', ' ', '.', '..', '../evil', 'a/b', 'a\\b', 'x.', ' x', 'x ', 'a:b', 'a*b', 'a\u0000b', 'a.b']
    for (const uid of bad) {
      assert.throws(() => profileRootFor(uid), /cliUid/, `profileRootFor 应拒绝 ${JSON.stringify(uid)}`)
      assert.throws(() => envForProfile(uid), /cliUid/, `envForProfile 应拒绝 ${JSON.stringify(uid)}`)
      await assert.rejects(() => ensureProfile(uid, { fromVault: false }), /cliUid/, `ensureProfile 应拒绝 ${JSON.stringify(uid)}`)
    }
    assert.equal(existsSync(join(tmp.cache, 'cli-envs')), false, '被拒绝的 uid 不该留下任何目录')
    assert.equal(existsSync(join(tmp.base, 'evil')), false)
  } finally {
    await tmp.done()
  }
})

test('cliLoginDirFor：Windows 走 AppData\\Local，其它平台走 .local/share（#56）', async () => {
  const tmp = await withTempCache()
  try {
    const uid = 'uid-d'
    const expected = process.platform === 'win32'
      ? join(profileRootFor(uid), 'AppData', 'Local', 'doubao_cli', 'doubao-cli-pc-login')
      : join(profileRootFor(uid), '.local', 'share', 'doubao_cli', 'doubao-cli-pc-login')
    assert.equal(cliLoginDirFor(uid), expected)
  } finally {
    await tmp.done()
  }
})
