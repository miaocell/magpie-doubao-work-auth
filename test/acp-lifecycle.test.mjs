import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { AcpClient } from '../lib/acp.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fakeExe = process.execPath
const fakeArgs = [join(here, 'fixtures', 'fake-acp-agent.mjs')]

function makeClient(mode) {
  if (mode) process.env.FAKE_ACP_MODE = mode
  else delete process.env.FAKE_ACP_MODE
  return new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
}

test('initialize 失败时收掉子进程，不留孤儿', async () => {
  // 之前失败后 this.child 还留着，下次 ensureStarted 会再 spawn 一个，
  // 旧的那个 724MB 的进程继续在后台跑。
  const client = makeClient('initfail')
  try {
    await assert.rejects(() => client.ensureStarted(), (error) => {
      assert.equal(error.code, 'acp_error')
      return true
    })
    assert.equal(client.child, null, '初始化失败后不该留着进程引用')
    assert.equal(client.initialized, false)

    // 再试一次也不该叠出第二个进程
    await assert.rejects(() => client.ensureStarted())
    assert.equal(client.child, null)
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('stop() 立刻 reject 挂着的请求，不让调用方等到超时', async () => {
  const client = makeClient('slow')
  try {
    await client.ensureStarted()
    await client.newSession(process.cwd())
    // 这个请求假 agent 永远不回
    const pending = client.request('session/prompt', { sessionId: 'fake-session-1', prompt: [] }, 60_000)
    const started = Date.now()
    // 等一小会儿确保请求真的发出去了
    await new Promise((r) => setTimeout(r, 100))
    client.stop()
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'acp_unavailable')
      assert.match(error.message, /已停止/)
      return true
    })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 3000, `应该立刻 reject，实际等了 ${elapsed}ms`)
    assert.equal(client.pending.size, 0, 'pending 表要清空')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('进程被外部杀掉时，挂着的请求也会 reject', async () => {
  const client = makeClient('slow')
  try {
    await client.ensureStarted()
    await client.newSession(process.cwd())
    const pending = client.request('session/prompt', { sessionId: 'fake-session-1', prompt: [] }, 60_000)
    await new Promise((r) => setTimeout(r, 100))
    // 模拟外部 taskkill：直接杀子进程，不走 stop()
    client.child.kill()
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'acp_exit')
      return true
    })
    assert.equal(client.pending.size, 0)
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('超长输出会断开而不是把内存撑爆', async () => {
  const client = makeClient('huge')
  try {
    await client.ensureStarted()
    await client.newSession(process.cwd())
    const pending = client.request('session/prompt', { sessionId: 'fake-session-1', prompt: [] }, 60_000)
    await assert.rejects(pending, (error) => {
      assert.equal(error.code, 'acp_protocol_error')
      return true
    })
    assert.equal(client.buffer, '', '缓冲要清空')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})
