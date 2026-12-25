import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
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

test('firstUserHash 与 acpSessionKey 在缺会话头时按首条 user 消息分桶并保持向后兼容', () => {
  const req = new Request('https://example.com', { method: 'POST' })
  const msgsA = [{ role: 'user', content: '<system-reminder>a</system-reminder>\nTask A' }]
  const msgsA2 = [
    { role: 'user', content: '<system-reminder>b</system-reminder>\nTask A' },
    { role: 'assistant', content: 'ok' },
    { role: 'user', content: 'follow up' },
  ]
  const msgsB = [{ role: 'user', content: 'Task B' }]

  assert.equal(firstUserHash(msgsA), firstUserHash(msgsA2))
  assert.notEqual(firstUserHash(msgsA), firstUserHash(msgsB))
  assert.equal(acpSessionKey(req, '/dir', 'acp-x'), '/dir|acp-x')
  assert.equal(
    acpSessionKey(req, '/dir', 'acp-x', undefined, msgsA),
    acpSessionKey(req, '/dir', 'acp-x', undefined, msgsA2),
  )
  assert.notEqual(
    acpSessionKey(req, '/dir', 'acp-x', undefined, msgsA),
    acpSessionKey(req, '/dir', 'acp-x', undefined, msgsB),
  )
})

test('isSessionBusy 识别 -32901 与 session is busy', () => {
  assert.equal(isSessionBusy(new Error('豆包 CLI 报错：The session is busy.（-32901）')), true)
  assert.equal(isSessionBusy(new Error('other error')), false)
})

test('busyFork：同 key 并发冲突时自动 fork 新会话且不报错', async () => {
  const map = new Map()
  const sessions = { async get(k) { return map.get(k) }, async put(k, v) { map.set(k, v) } }
  const client = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
  const origPrompt = client.prompt.bind(client)
  const active = new Set()
  client.prompt = async (sid, text, timeoutMs) => {
    if (active.has(sid)) {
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
    assert.notEqual(r1.headers.get('x-doubao-session'), r2.headers.get('x-doubao-session'))
    assert.ok(!b1.includes('acp_error') && !b2.includes('acp_error'))
  } finally {
    client.stop()
  }
})

test('formatToolProgress 过滤占位标题并格式化进行中/失败事件', () => {
  assert.equal(formatToolProgress({ sessionUpdate: 'tool_call', title: '继续处理任务中', kind: 'read', status: 'in_progress' }), '')
  assert.equal(formatToolProgress({ sessionUpdate: 'tool_call_update', title: '列出当前目录文件', kind: 'read', status: 'in_progress' }), '[read] 列出当前目录文件\n')
  assert.equal(formatToolProgress({ sessionUpdate: 'tool_call_update', title: '列出当前目录文件', kind: 'read', status: 'completed' }), '')
  assert.equal(formatToolProgress({ sessionUpdate: 'tool_call_update', title: '读文件', kind: 'read', status: 'failed' }), '[read:failed] 读文件\n')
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
  const matches = sse.match(/\[read\] 读取配置\\n/g) ?? []
  assert.equal(matches.length, 1, '同一 toolCallId 的相同进度应去重为 1 次')
  assert.ok(!sse.includes('继续处理任务中'), '应跳过占位标题')
  assert.ok(sse.includes('"reasoning_content":"[read] 读取配置\\n"'))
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
