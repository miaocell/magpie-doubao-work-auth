import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { mkdtemp, rm } from 'node:fs/promises'
import { AcpClient } from '../lib/acp.mjs'
import { ensureProfile, profileRootFor } from '../lib/acp-profile.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fakeExe = process.execPath
const fakeArgs = [join(here, 'fixtures', 'fake-env-agent.mjs')]

/** 改一组环境变量，返回还原函数。测试结束必须调用，别把脏环境留给后面的用例。 */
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

/** Windows 的 env 键不分大小写，比较前统一成大写，免得 Path / PATH 这种假差异。 */
function normalized(source) {
  const out = {}
  for (const [k, v] of Object.entries(source)) out[k.toUpperCase()] = v
  return out
}

test('构造：env / dataRoot 默认 null，idleMs 默认值没变', () => {
  const plain = new AcpClient({ exe: 'x' })
  assert.equal(plain.env, null)
  assert.equal(plain.dataRoot, null)
  assert.equal(plain.idleMs, 5 * 60 * 1000, 'idleMs 默认值不该被这次改造动到')

  const injected = new AcpClient({ exe: 'x', env: { USERPROFILE: 'P' }, dataRoot: 'P' })
  assert.deepEqual(injected.env, { USERPROFILE: 'P' })
  assert.equal(injected.dataRoot, 'P')
})

test('注入 env：子进程看到覆盖值，父进程环境不被改动', async () => {
  const restoreEnv = setEnv({
    FAKE_PARENT_ONLY: 'from-parent',
    FAKE_SHADOW: 'parent-value',
    FAKE_CHILD_ONLY: undefined,
  })
  const parentProfile = process.env.USERPROFILE
  const injected = {
    USERPROFILE: 'P',
    HOME: 'P',
    LOCALAPPDATA: join('P', 'AppData', 'Local'),
    APPDATA: join('P', 'AppData', 'Roaming'),
    FAKE_SHADOW: 'child-value',
    FAKE_CHILD_ONLY: 'only-in-child',
  }
  const c = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0, env: injected, dataRoot: 'P' })
  try {
    await c.ensureStarted()
    const seen = c.agentInfo.env
    assert.equal(seen.USERPROFILE, 'P')
    assert.equal(seen.HOME, 'P')
    assert.equal(seen.LOCALAPPDATA, injected.LOCALAPPDATA)
    assert.equal(seen.APPDATA, injected.APPDATA)
    assert.equal(seen.FAKE_SHADOW, 'child-value', '同名键要被注入值覆盖')
    assert.equal(seen.FAKE_CHILD_ONLY, 'only-in-child')
    assert.equal(seen.FAKE_PARENT_ONLY, 'from-parent', '没覆盖的父环境键要保留：是合并不是替换')
    assert.equal(process.env.FAKE_SHADOW, 'parent-value', '注入不能改父进程自己的环境')
    assert.equal(process.env.FAKE_CHILD_ONLY, undefined)
    assert.equal(process.env.USERPROFILE, parentProfile, '父进程的 USERPROFILE 也不能被改')
  } finally {
    c.stop()
    restoreEnv()
  }
})

test('不传 env：子进程原样继承父进程环境（回归）', async () => {
  const restoreEnv = setEnv({ FAKE_PARENT_ONLY: 'regression-value', FAKE_CHILD_ONLY: undefined })
  const c = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
  try {
    const before = normalized(process.env)
    await c.ensureStarted()
    assert.deepEqual(normalized(c.agentInfo.env), before, '不传 env 时子进程环境应与父进程逐键一致')
  } finally {
    c.stop()
    restoreEnv()
  }
})

test('restart()：旧进程退出、挂着请求被拒、openSessions 清空、新进程沿用注入 env', async () => {
  const injected = { USERPROFILE: 'P-restart', HOME: 'P-restart' }
  const c = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0, env: injected, dataRoot: 'P-restart' })
  try {
    await c.ensureStarted()
    const firstPid = c.agentInfo.pid
    const firstChild = c.child
    await c.newSession(process.cwd())
    assert.ok(c.openSessions.has('fake-env-session-1'), '新会话应记在 openSessions')

    const pending = c.request('test/hang', {}, 60_000)
    const pendingRejected = assert.rejects(pending, (error) => {
      assert.equal(error.code, 'acp_unavailable')
      assert.match(error.message, /已停止/)
      return true
    })
    await new Promise((r) => setTimeout(r, 100))

    await c.restart()
    await pendingRejected

    assert.notEqual(c.child, firstChild, '应该换了一个子进程')
    assert.notEqual(c.agentInfo.pid, firstPid, '新进程的 pid 必须不同')
    assert.equal(c.initialized, true)
    assert.equal(c.openSessions.size, 0, '旧进程打开的会话不能留到新进程')
    assert.equal(c.pending.size, 0)
    assert.ok(firstChild.exitCode !== null || firstChild.signalCode !== null, '旧进程应该已经退出')
    assert.equal(c.agentInfo.env.USERPROFILE, 'P-restart', '重启要沿用同一份 env 注入')
    assert.equal(c.dataRoot, 'P-restart', 'dataRoot 标识不因重启丢失')

    const res = await c.newSession(process.cwd())
    assert.equal(res.sessionId, 'fake-env-session-1')
    assert.ok(c.openSessions.has('fake-env-session-1'), '新进程里可以重新建会话')
  } finally {
    c.stop()
  }
})

test('restart() 在从未启动时等价于直接启动', async () => {
  const c = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0, env: { USERPROFILE: 'P-cold' } })
  try {
    await c.restart()
    assert.equal(c.initialized, true)
    assert.ok(c.child, '应起了新进程')
    assert.equal(c.agentInfo.env.USERPROFILE, 'P-cold')
  } finally {
    c.stop()
  }
})

test('与 acp-profile 对接：子进程看到四个指向隔离根的变量', async () => {
  const cache = await mkdtemp(join(tmpdir(), 'acp-env-profile-'))
  const restoreEnv = setEnv({ DOUBAO_WORK_CACHE: cache })
  const uid = '9000000000000001'
  let c
  try {
    const { env, root } = await ensureProfile(uid, { fromVault: false })
    assert.equal(root, profileRootFor(uid))
    c = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0, env, dataRoot: root })
    await c.ensureStarted()
    const seen = c.agentInfo.env
    if (process.platform === 'win32') {
      assert.equal(seen.USERPROFILE, root)
      assert.equal(seen.LOCALAPPDATA, join(root, 'AppData', 'Local'))
      assert.equal(seen.APPDATA, join(root, 'AppData', 'Roaming'))
    } else {
      // Linux / macOS 走 XDG（#56）：CLI 认 $XDG_DATA_HOME/doubao_cli
      assert.equal(seen.XDG_DATA_HOME, join(root, '.local', 'share'))
      assert.equal(seen.XDG_CONFIG_HOME, join(root, '.config'))
      assert.equal(seen.XDG_CACHE_HOME, join(root, '.cache'))
    }
    assert.equal(seen.HOME, root)
    assert.notEqual(seen.HOME, process.env.HOME, '不能还是父进程的真实 HOME')
  } finally {
    c?.stop()
    restoreEnv()
    await rm(cache, { recursive: true, force: true })
  }
})
