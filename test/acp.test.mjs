import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { AcpClient, translateAcpError, allowPermission, denyPermission, cliAvailable } from '../lib/acp.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fakeExe = process.execPath
const fakeArgs = [join(here, 'fixtures', 'fake-acp-agent.mjs')]

/** 造一个跑假 agent 的客户端 */
function client(env = {}, extra = {}) {
  const previous = {}
  for (const [k, v] of Object.entries(env)) {
    previous[k] = process.env[k]
    process.env[k] = v
  }
  const c = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0, ...extra })
  c._restoreEnv = () => {
    for (const [k, v] of Object.entries(previous)) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
  return c
}

test('initialize 握手：拿到 agentInfo 和 capabilities', async () => {
  const c = client()
  try {
    await c.ensureStarted()
    assert.equal(c.agentInfo?.name, 'fake-doubao')
    assert.equal(c.capabilities.loadSession, true, '应该声明支持 loadSession')
  } finally {
    c.stop()
    c._restoreEnv()
  }
})

test('session/new 返回 sessionId', async () => {
  const c = client()
  try {
    const res = await c.newSession('/tmp')
    assert.equal(res.sessionId, 'fake-session-1')
  } finally {
    c.stop()
    c._restoreEnv()
  }
})

test('prompt 的文本通过 onUpdate 流式回来', async () => {
  const c = client()
  try {
    const chunks = []
    c.onUpdate((params) => {
      const u = params?.update
      if (u?.sessionUpdate === 'agent_message_chunk') chunks.push(u.content?.text ?? '')
    })
    await c.newSession('/tmp')
    const result = await c.prompt('fake-session-1', '你好')
    assert.equal(result.stopReason, 'end_turn')
    assert.deepEqual(chunks, ['你', '好'], '应该分两块流式推过来')
  } finally {
    c.stop()
    c._restoreEnv()
  }
})

test('未登录时 session/new 报 acp_login_required 且提示怎么修', async () => {
  const c = client({ FAKE_ACP_MODE: 'login' })
  try {
    await assert.rejects(
      () => c.newSession('/tmp'),
      (error) => {
        assert.equal(error.code, 'acp_login_required')
        assert.equal(error.status, 401)
        assert.match(error.message, /doubao login/, '要告诉用户怎么修')
        return true
      },
    )
  } finally {
    c.stop()
    c._restoreEnv()
  }
})

test('request_permission：批准后工具执行、拒绝后不执行', async () => {
  // 批准
  const approved = client({}, {
    requestHandler: async (method) => {
      if (method === 'session/request_permission') return allowPermission('allow_once')
      return undefined
    },
  })
  try {
    const chunks = []
    approved.onUpdate((p) => {
      const u = p?.update
      if (u?.sessionUpdate === 'agent_message_chunk') chunks.push(u.content?.text ?? '')
    })
    await approved.newSession('/tmp')
    await approved.prompt('fake-session-1', '帮我写个文件')
    assert.equal(chunks.join(''), 'WRITE_OK', '批准后应该拿到成功文本')
  } finally {
    approved.stop()
    approved._restoreEnv()
  }

  // 拒绝
  const rejected = client({}, {
    requestHandler: async (method) => {
      if (method === 'session/request_permission') return denyPermission()
      return undefined
    },
  })
  try {
    const chunks = []
    rejected.onUpdate((p) => {
      const u = p?.update
      if (u?.sessionUpdate === 'agent_message_chunk') chunks.push(u.content?.text ?? '')
    })
    await rejected.newSession('/tmp')
    await rejected.prompt('fake-session-1', '帮我写个文件')
    assert.equal(chunks.join(''), 'WRITE_DENIED', '拒绝后应该拿到拒绝文本')
  } finally {
    rejected.stop()
    rejected._restoreEnv()
  }
})

test('没实现 requestHandler 时，授权请求被当成不支持而不是挂住', async () => {
  const c = client() // 不给 requestHandler
  try {
    const chunks = []
    c.onUpdate((p) => {
      const u = p?.update
      if (u?.sessionUpdate === 'agent_message_chunk') chunks.push(u.content?.text ?? '')
    })
    await c.newSession('/tmp')
    // 假 agent 收到 -32601 后会把 approved 当成 false
    await c.prompt('fake-session-1', '帮我写个文件')
    assert.equal(chunks.join(''), 'WRITE_DENIED', '没有 handler 等于拒绝，不能永远等')
  } finally {
    c.stop()
    c._restoreEnv()
  }
})

test('prompt 超时时报 acp_timeout，不无限等', async () => {
  const c = client({ FAKE_ACP_MODE: 'slow' })
  try {
    await c.newSession('/tmp')
    await assert.rejects(
      () => c.prompt('fake-session-1', '你好', 800),
      (error) => {
        assert.equal(error.code, 'acp_timeout')
        assert.equal(error.status, 504)
        return true
      },
    )
  } finally {
    c.stop()
    c._restoreEnv()
  }
})

test('进程崩溃时，挂着的请求全部 reject 而不是永远 pending', async () => {
  const c = client({ FAKE_ACP_MODE: 'crash' })
  try {
    await c.ensureStarted()
    // 等它真的退出
    await new Promise((r) => setTimeout(r, 300))
    // 此时进程已死，再发请求应该立刻失败
    await assert.rejects(
      () => c.request('session/new', { cwd: '/tmp' }),
      (error) => {
        assert.ok(['acp_exit', 'acp_unavailable'].includes(error.code), `意外错误码 ${error.code}`)
        return true
      },
    )
  } finally {
    c.stop()
    c._restoreEnv()
  }
})

test('stop() 之后再用会重新起进程', async () => {
  const c = client()
  try {
    await c.ensureStarted()
    assert.ok(c.child, '第一个进程应该在')
    c.stop()
    await new Promise((r) => setTimeout(r, 300))
    await c.ensureStarted()
    assert.ok(c.child, '应该重新起了一个进程')
    const res = await c.newSession('/tmp')
    assert.equal(res.sessionId, 'fake-session-1')
  } finally {
    c.stop()
    c._restoreEnv()
  }
})

test('错误翻译：认得出登录、参数、其它', () => {
  const login = translateAcpError({ code: -32000, message: 'Authentication required: Run doubao login' })
  assert.equal(login.code, 'acp_login_required')

  const params = translateAcpError({ code: -32602, message: 'Invalid params: x' })
  assert.equal(params.code, 'acp_invalid_params')
  assert.equal(params.status, 400)

  const other = translateAcpError({ code: -1, message: 'boom' })
  assert.equal(other.code, 'acp_error')
  assert.match(other.message, /boom/)
})

test('cliAvailable() 是个布尔值，不会抛', () => {
  const value = cliAvailable()
  assert.equal(typeof value, 'boolean')
})
