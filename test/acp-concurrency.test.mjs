import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { AcpClient } from '../lib/acp.mjs'
import { chatAcp } from '../lib/acp-chat.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fakeExe = process.execPath
const fakeArgs = [join(here, 'fixtures', 'fake-acp-agent.mjs')]
const WORKDIR = tmpdir()

async function drain(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
  }
  return buffer
}

function makeSessions() {
  const map = new Map()
  return { map, async get(k) { return map.get(k) }, async put(k, v) { map.set(k, v) } }
}

function makeRequest(text) {
  return new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: text }] }),
  })
}

test('并发请求同一个 key 只建一个会话', async () => {
  delete process.env.FAKE_ACP_MODE
  const client = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })

  let created = 0
  const originalNew = client.newSession.bind(client)
  client.newSession = async (...args) => {
    created += 1
    // 拖一点时间，让两个请求真的重叠上
    await new Promise((r) => setTimeout(r, 60))
    return originalNew(...args)
  }

  const sessions = makeSessions()
  const deps = { client, sessions, keyOf: (cwd, model) => `${cwd}|${model}`, idleMs: 5000 }

  try {
    const [r1, r2] = await Promise.all([
      chatAcp(deps, makeRequest('第一个')),
      chatAcp(deps, makeRequest('第二个')),
    ])
    await Promise.all([drain(r1), drain(r2)])

    assert.equal(created, 1, `并发时只该建一次会话，实际建了 ${created} 次`)
    assert.equal(sessions.map.get(`${WORKDIR}|acp-x`)?.acpSessionId, 'fake-session-1')
    assert.equal(r1.status, 200)
    assert.equal(r2.status, 200)
  } finally {
    client.stop()
  }
})

test('前一个准备失败时，后一个还能正常建会话', async () => {
  delete process.env.FAKE_ACP_MODE
  const client = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })

  let attempts = 0
  const originalNew = client.newSession.bind(client)
  client.newSession = async (...args) => {
    attempts += 1
    if (attempts === 1) {
      // 第一次失败但**不是**运行时断开，所以不重试，直接抛
      throw Object.assign(new Error('假的失败'), { code: 'acp_error', status: 502 })
    }
    return originalNew(...args)
  }

  const sessions = makeSessions()
  const deps = { client, sessions, keyOf: (cwd, model) => `${cwd}|${model}`, idleMs: 5000 }

  try {
    const first = await chatAcp(deps, makeRequest('会失败'))
    assert.equal(first.status, 502, '第一个应该失败')

    const second = await chatAcp(deps, makeRequest('会成功'))
    assert.equal(second.status, 200, '锁不该把失败传染给下一个')
    await drain(second)
    assert.ok(sessions.map.get(`${WORKDIR}|acp-x`), '第二个建好了会话')
  } finally {
    client.stop()
  }
})
