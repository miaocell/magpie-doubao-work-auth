import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { AcpClient } from '../lib/acp.mjs'
import { chatAcp, DEFAULT_IDLE_MS, DEFAULT_HARD_MS } from '../lib/acp-chat.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const WORKDIR = tmpdir()
const fakeExe = process.execPath
const fakeArgs = [join(here, 'fixtures', 'fake-acp-agent.mjs')]

async function drain(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const events = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) {
      const line = part.split('\n').find((l) => l.startsWith('data: '))
      if (!line) continue
      const payload = line.slice(6)
      if (payload === '[DONE]') { events.push('[DONE]'); continue }
      try { events.push(JSON.parse(payload)) } catch { /* 忽略 */ }
    }
  }
  return events
}

function makeClient(mode) {
  if (mode) process.env.FAKE_ACP_MODE = mode
  else delete process.env.FAKE_ACP_MODE
  return new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
}

function makeSessions() {
  const map = new Map()
  return { map, async get(k) { return map.get(k) }, async put(k, v) { map.set(k, v) } }
}

function makeRequest(model = 'acp-x', text = '你好') {
  return new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: text }] }),
  })
}

test('默认超时值：空闲 90 秒、硬上限 10 分钟', () => {
  // 实测 p90 首字 11.4 秒、整体 p90 12.7 秒、历史极值 38 秒，
  // 空闲阈值取 90 秒留足余量；硬上限只防无限挂。
  assert.equal(DEFAULT_IDLE_MS, 90_000)
  assert.equal(DEFAULT_HARD_MS, 10 * 60 * 1000)
  assert.ok(DEFAULT_IDLE_MS > 38_000, '空闲阈值要覆盖实测的历史极值')
})

test('一直有输出时，即使总时长超过空闲阈值也不切断', async () => {
  // 假 agent 每 300ms 推一个字，共 8 个 = 2.4 秒；空闲阈值设 1 秒。
  // 如果实现成「固定总时长」就会被切，实现成「空闲超时」就该正常跑完。
  const client = makeClient('dribble')
  try {
    const response = await chatAcp(
      { client, sessions: makeSessions(), keyOf: () => 'k', idleMs: 1000 },
      makeRequest(),
    )
    const events = await drain(response)
    const text = events
      .filter((e) => e !== '[DONE]')
      .map((e) => e?.choices?.[0]?.delta?.content ?? '')
      .join('')
    assert.equal(text, '一二三四五六七八', '八个字都要收到')
    assert.ok(!events.some((e) => e?.error), `不该出现错误帧：${JSON.stringify(events.find((e) => e?.error))}`)
    assert.ok(events.includes('[DONE]'))
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('静默超过空闲阈值时中断，并给出可读的原因', async () => {
  const client = makeClient('slow')
  try {
    const response = await chatAcp(
      { client, sessions: makeSessions(), keyOf: () => 'k', idleMs: 600 },
      makeRequest(),
    )
    const started = Date.now()
    const events = await drain(response)
    const elapsed = Date.now() - started
    const error = events.find((e) => e?.error)
    assert.ok(error, '应该有一个 error 帧')
    assert.equal(error.error.code, 'acp_idle_timeout')
    assert.match(error.error.message, /秒没有任何输出/)
    assert.ok(elapsed < 5000, `不该等太久，实际 ${elapsed}ms`)
    assert.ok(events.includes('[DONE]'), '错误之后也要收尾')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('中断时会通知 CLI 取消，不让它在后台白跑', async () => {
  const client = makeClient('slow')
  const cancelled = []
  try {
    const originalCancel = client.cancel.bind(client)
    client.cancel = (sid) => { cancelled.push(sid); return originalCancel(sid) }
    const response = await chatAcp(
      { client, sessions: makeSessions(), keyOf: () => 'k', idleMs: 500 },
      makeRequest(),
    )
    await drain(response)
    assert.equal(cancelled.length, 1, '应该发了 session/cancel')
    assert.equal(cancelled[0], 'fake-session-1')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})
