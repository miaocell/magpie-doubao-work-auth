import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { AcpClient } from '../lib/acp.mjs'
import {
  chatAcp,
  acpSessionKey,
  firstUserHash,
  isSessionBusy,
  formatToolProgress,
} from '../lib/acp-chat.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fakeExe = process.execPath
const fakeArgs = [join(here, 'fixtures', 'fake-acp-agent.mjs')]
const WORKDIR = tmpdir()

async function drain(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let out = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    out += decoder.decode(value, { stream: true })
  }
  return out
}

test('缺会话头时按第一条用户消息分桶：同一段对话每轮同键，不同对话不同键', () => {
  const req = new Request('https://example.com', { method: 'POST' })
  const firstTurn = [{ role: 'user', content: '<system-reminder>a</system-reminder>\nTask A' }]
  const secondTurn = [
    { role: 'user', content: '<system-reminder>b</system-reminder>\nTask A' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'follow up' },
  ]
  const thirdTurn = [
    { role: 'user', content: '<system-reminder>c</system-reminder>\nTask A' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'another follow up' },
    { role: 'assistant', content: 'ok2' },
    { role: 'user', content: '再问一句' },
  ]
  const otherConversation = [
    { role: 'user', content: 'Task B' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: '接着 B' },
  ]

  // 第一轮也要按对话分：退回「目录 + 模型」会让所有对话的第一轮撞进同一条会话（真机验出来的）
  const t1 = acpSessionKey(req, '/dir', 'acp-x', undefined, firstTurn)
  assert.match(t1, /^s:/)
  assert.notEqual(t1, '/dir|acp-x')

  // 同一段对话的第二、第三轮：第一条消息没变，键必须一样（提醒内容每轮都在变，剥掉之后仍一样）
  const t2 = acpSessionKey(req, '/dir', 'acp-x', undefined, secondTurn)
  const t3 = acpSessionKey(req, '/dir', 'acp-x', undefined, thirdTurn)
  assert.equal(t2, t1, '第二轮要接回第一轮那条会话')
  assert.equal(t3, t1, '第三轮同理')

  // 另一段对话：第一条消息不同 → 不同键
  assert.notEqual(acpSessionKey(req, '/dir', 'acp-x', undefined, otherConversation), t1)

  // 同样第一句话，换工作目录也不能共用同一条会话（否则会拿旧目录的会话干活，工作目录漂移）
  assert.notEqual(acpSessionKey(req, '/other-dir', 'acp-x', undefined, secondTurn), t1)

  // 没有 user 文本时才退回「目录 + 模型」
  assert.equal(acpSessionKey(req, '/dir', 'acp-x', undefined, [{ role: 'system', content: 'x' }]), '/dir|acp-x')

  // DOUBAO_ACP_SESSION_KEY=legacy 整体退回老行为
  assert.equal(acpSessionKey(req, '/dir', 'acp-x', undefined, secondTurn, { legacy: true }), '/dir|acp-x')

  // 显式会话头永远优先，不参与哈希；但同样带工作目录
  const withHead = new Request('https://example.com', { method: 'POST', headers: { 'x-magpie-session': 'conv-1' } })
  assert.equal(acpSessionKey(withHead, '/dir', 'acp-x', undefined, secondTurn), 'session:conv-1|/dir|acp-x')
  assert.notEqual(
    acpSessionKey(withHead, '/other-dir', 'acp-x', undefined, secondTurn),
    'session:conv-1|/dir|acp-x',
    '同一个会话头换了工作目录也必须换键',
  )

  // 子代理单独分桶，不会跟主对话混
  const subAgent = new Request('https://example.com', { method: 'POST', headers: { 'x-magpie-subagent': 'sub-1' } })
  assert.notEqual(acpSessionKey(subAgent, '/dir', 'acp-x', undefined, secondTurn), t1)
})

test('isSessionBusy 识别 -32901 与 session is busy', () => {
  assert.equal(isSessionBusy(new Error('豆包 CLI 报错：The session is busy.（-32901）')), true)
  assert.equal(isSessionBusy(new Error('other error')), false)
})

test('busyFork：串行链内原子占位，同 key 并发只 fork 1 次且不撞 -32901', async () => {
  const map = new Map()
  const sessions = { async get(k) { return map.get(k) }, async put(k, v) { map.set(k, v) } }
  const client = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
  const origPrompt = client.prompt.bind(client)
  const origNew = client.newSession.bind(client)
  let created = 0
  let busyHits = 0
  const active = new Set()
  client.newSession = async (...args) => {
    created += 1
    return origNew(...args)
  }
  client.prompt = async (sid, text, timeoutMs) => {
    if (active.has(sid)) {
      busyHits += 1
      throw Object.assign(new Error('豆包 CLI 报错：The session is busy.（-32901）'), { status: 502, code: 'acp_error' })
    }
    active.add(sid)
    try {
      await new Promise((r) => setTimeout(r, 80))
      return await origPrompt(sid, text, timeoutMs)
    } finally {
      active.delete(sid)
    }
  }

  try {
    const deps = { client, sessions, busyFork: true, keyOf: (cwd, model) => `${cwd}|${model}`, idleMs: 5000 }
    const makeReq = (t) => new Request('https://example.com', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
      body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: t }] }),
    })
    const [r1, r2] = await Promise.all([chatAcp(deps, makeReq('one')), chatAcp(deps, makeReq('two'))])
    const [b1, b2] = await Promise.all([drain(r1), drain(r2)])
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
    assert.equal(busyHits, 0, '串行链内原子占位后，两个并发请求不应再撞上同一条会话')
    assert.equal(created, 2, '只应建原会话 1 个 + fork 1 个')
    assert.notEqual(r1.headers.get('x-doubao-session'), r2.headers.get('x-doubao-session'))
    assert.ok(!b1.includes('acp_error') && !b2.includes('acp_error'))
  } finally {
    client.stop()
  }
})

test('busyFork：applySessionOptions 阶段报 -32901 也会 fork 重试', async () => {
  let seq = 0
  let setCount = 0
  const fakeClient = {
    ensureStarted: async () => {},
    newSession: async () => ({ sessionId: `s-${++seq}` }),
    loadSession: async () => ({}),
    modelsForSession: () => [],
    setSessionConfigOption: async (sid) => {
      setCount += 1
      if (sid === 's-1') {
        throw Object.assign(new Error('豆包 CLI 报错：The session is busy.（-32901）'), { status: 502, code: 'acp_error' })
      }
    },
    onUpdate: () => () => {},
    onActivity: () => () => {},
    prompt: async () => ({ stopReason: 'end_turn' }),
    stop: () => {},
  }
  const sessions = { async get() {}, async put() {} }
  const req = new Request('https://example.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'low' }),
  })
  const res = await chatAcp({ client: fakeClient, sessions, busyFork: true }, req)
  await drain(res)
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('x-doubao-session'), 's-2')
  assert.equal(setCount, 2)
})

test('formatToolProgress 过滤占位标题并输出中文标签', () => {
  assert.equal(formatToolProgress({ sessionUpdate: 'tool_call', title: '继续处理任务中', kind: 'read', status: 'in_progress' }), '')
  assert.equal(formatToolProgress({ sessionUpdate: 'tool_call_update', title: '列出当前目录文件', kind: 'read', status: 'in_progress' }), '[读文件] 列出当前目录文件\n')
  assert.equal(formatToolProgress({ sessionUpdate: 'tool_call_update', title: '运行测试', kind: 'execute', status: 'in_progress' }), '[执行命令] 运行测试\n')
  assert.equal(formatToolProgress({ sessionUpdate: 'tool_call_update', title: '查配置', kind: 'search', status: 'in_progress' }), '[搜索] 查配置\n')
  assert.equal(formatToolProgress({ sessionUpdate: 'tool_call_update', title: '列出当前目录文件', kind: 'read', status: 'completed' }), '')
  assert.equal(formatToolProgress({ sessionUpdate: 'tool_call_update', title: '读文件', kind: 'read', status: 'failed' }), '[读文件 · 失败] 读文件\n')
})

test('toolProgress 推送工具进度到 reasoning_content 且按 toolCallId 去重', async () => {
  let listener
  const fakeClient = {
    ensureStarted: async () => {},
    newSession: async () => ({ sessionId: 's1' }),
    modelsForSession: () => [],
    onUpdate: (fn) => { listener = fn; return () => {} },
    onActivity: () => () => {},
    prompt: async () => {
      listener({ sessionId: 's1', update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: '继续处理任务中', status: 'in_progress' } })
      listener({ sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', kind: 'read', title: '读取配置', status: 'in_progress' } })
      listener({ sessionId: 's1', update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', kind: 'read', title: '读取配置', status: 'in_progress' } })
      listener({ sessionId: 's1', update: { sessionUpdate: 'agent_message_chunk', content: { text: '完成' } } })
      return { stopReason: 'end_turn' }
    },
    stop: () => {},
  }
  const sessions = { async get() {}, async put() {} }
  const req = new Request('https://example.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: 'hi' }] }),
  })
  const sse = await drain(await chatAcp({ client: fakeClient, sessions, toolProgress: true }, req))
  const matches = sse.match(/\[读文件\] 读取配置\\n/g) ?? []
  assert.equal(matches.length, 1, '同一 toolCallId 的相同进度应去重为 1 次')
  assert.ok(!sse.includes('继续处理任务中'), '应跳过占位标题')
  assert.ok(sse.includes('"reasoning_content":"[读文件] 读取配置\\n"'))
  assert.ok(sse.includes('"content":"完成"'))
})

test('DOUBAO_ACP_DEFAULT_EFFORT 仅在请求未显式指定时生效', async () => {
  const seen = []
  const fakeClient = {
    ensureStarted: async () => {},
    newSession: async () => ({ sessionId: 's1' }),
    modelsForSession: () => [],
    setSessionConfigOption: async (_s, k, v) => { seen.push([k, v]) },
    onUpdate: () => () => {},
    onActivity: () => () => {},
    prompt: async () => ({ stopReason: 'end_turn' }),
    stop: () => {},
  }
  const sessions = { async get() {}, async put() {} }
  const make = (extra = {}) => new Request('https://example.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: 'hi' }], ...extra }),
  })
  const prev = process.env.DOUBAO_ACP_DEFAULT_EFFORT
  process.env.DOUBAO_ACP_DEFAULT_EFFORT = 'low'
  try {
    await drain(await chatAcp({ client: fakeClient, sessions }, make()))
    await drain(await chatAcp({ client: fakeClient, sessions }, make({ reasoning_effort: 'high' })))
  } finally {
    if (prev === undefined) delete process.env.DOUBAO_ACP_DEFAULT_EFFORT
    else process.env.DOUBAO_ACP_DEFAULT_EFFORT = prev
  }
  assert.deepEqual(seen, [['effort', 'low'], ['effort', 'high']])
})

test('busyFork：fork 出来的会话写回登记表，下一轮不会变成没人认的孤儿会话', async () => {
  let seq = 0
  const map = new Map()
  const sessions = { async get(k) { return map.get(k) }, async put(k, v) { map.set(k, v) } }
  const fakeClient = {
    ensureStarted: async () => {},
    newSession: async () => ({ sessionId: `s-${++seq}` }),
    loadSession: async () => ({}),
    modelsForSession: () => [],
    setSessionConfigOption: async (sid) => {
      if (sid === 's-1') {
        throw Object.assign(new Error('豆包 CLI 报错：The session is busy.（-32901）'), { status: 502, code: 'acp_error' })
      }
    },
    onUpdate: () => () => {},
    onActivity: () => () => {},
    prompt: async () => ({ stopReason: 'end_turn' }),
    stop: () => {},
  }
  const req = new Request('https://example.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'low' }),
  })
  const res = await chatAcp({ client: fakeClient, sessions, busyFork: true, keyOf: () => 'k' }, req)
  await drain(res)
  assert.equal(res.headers.get('x-doubao-session'), 's-2')
  assert.equal(map.get('k')?.acpSessionId, 's-2', 'fork 出来的会话要写回登记表，否则没人复用也没人回收')
})
