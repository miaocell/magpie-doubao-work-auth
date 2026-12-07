import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { AcpClient } from '../lib/acp.mjs'
import { chatAcp, isRuntimeGone } from '../lib/acp-chat.mjs'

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

function makeSessions() {
  const map = new Map()
  return { map, async get(k) { return map.get(k) }, async put(k, v) { map.set(k, v) } }
}

function makeRequest(text = '你好') {
  return new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: text }] }),
  })
}

test('isRuntimeGone 认得实测的那句话，不误判普通错误', () => {
  // 今天实测抓到的原文
  const real = Object.assign(
    new Error('豆包 CLI 进程退出了（code 3）：auth_unavailable: 运行时与共享服务断开连接，任务已停止。请重试'),
    { code: 'acp_exit' },
  )
  assert.equal(isRuntimeGone(real), true)

  // 单独一条 auth_unavailable
  assert.equal(isRuntimeGone(Object.assign(new Error('auth_unavailable'), { code: 'acp_error' })), true)

  // 这些不是
  assert.equal(isRuntimeGone(Object.assign(new Error('豆包 CLI 拒绝了参数'), { code: 'acp_invalid_params' })), false)
  assert.equal(isRuntimeGone(Object.assign(new Error('超时了'), { code: 'acp_timeout' })), false)
  assert.equal(isRuntimeGone(null), false)
})

test('运行时断开时自动重启并重试，用户看到的是正常回复', async () => {
  const counter = join(mkdtempSync(join(tmpdir(), 'gone-')), 'count.txt')
  process.env.FAKE_ACP_MODE = 'gone'
  process.env.FAKE_GONE_COUNTER = counter
  const client = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
  try {
    const response = await chatAcp(
      { client, sessions: makeSessions(), keyOf: () => 'k', idleMs: 5000 },
      makeRequest(),
    )
    const events = await drain(response)
    const errorFrame = events.find((e) => e?.error)
    const text = events
      .filter((e) => e !== '[DONE]')
      .map((e) => e?.choices?.[0]?.delta?.content ?? '')
      .join('')
    assert.equal(errorFrame, undefined, '重试成功后不该有错误帧')
    assert.equal(text, '你好', '应该拿到正常回复')
    assert.ok(events.includes('[DONE]'))
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
    delete process.env.FAKE_GONE_COUNTER
    rmSync(dirname(counter), { recursive: true, force: true })
  }
})

test('重试仍然失败时，把错误如实报出来（不会无限重试）', async () => {
  const counter = join(mkdtempSync(join(tmpdir(), 'gone2-')), 'count.txt')
  process.env.FAKE_ACP_MODE = 'gone'
  process.env.FAKE_GONE_COUNTER = counter
  const client = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
  try {
    // 准备阶段就让它一直失败：把计数器预置成「已经失败很多次」不行，
    // 因为每次新进程都会 +1。改成让 prepareSession 直接撞上运行时错误：
    // 这里换一种方式——手动让 newSession 抛。
    const originalNew = client.newSession.bind(client)
    let calls = 0
    client.newSession = async (...args) => {
      calls += 1
      if (calls <= 2) {
        throw Object.assign(
          new Error('auth_unavailable: 运行时与共享服务断开连接'),
          { code: 'acp_exit', status: 502 },
        )
      }
      return originalNew(...args)
    }
    const response = await chatAcp(
      { client, sessions: makeSessions(), keyOf: () => 'k', idleMs: 5000 },
      makeRequest(),
    )
    assert.equal(response.status, 502, '准备阶段两次都失败就该返回错误')
    const body = await response.json()
    assert.match(body.error.message, /auth_unavailable|共享服务/)
    assert.equal(calls, 2, '只重试一次，不能死循环')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
    delete process.env.FAKE_GONE_COUNTER
    rmSync(dirname(counter), { recursive: true, force: true })
  }
})

test('重试成功后，新 sessionId 会覆盖旧的', async () => {
  const counter = join(mkdtempSync(join(tmpdir(), 'gone3-')), 'count.txt')
  process.env.FAKE_ACP_MODE = 'gone'
  process.env.FAKE_GONE_COUNTER = counter
  const client = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
  const sessions = makeSessions()
  try {
    // 预置一个已经不存在的旧会话，模拟「load 失败 → 新建」的路径
    await sessions.put('k', { acpSessionId: 'stale-session' })
    const response = await chatAcp(
      { client, sessions, keyOf: () => 'k', idleMs: 5000 },
      makeRequest(),
    )
    await drain(response)
    assert.equal(sessions.map.get('k')?.acpSessionId, 'fake-session-1', '应该记下新的 sessionId')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
    delete process.env.FAKE_GONE_COUNTER
    rmSync(dirname(counter), { recursive: true, force: true })
  }
})
