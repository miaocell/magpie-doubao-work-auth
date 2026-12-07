import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { tmpdir } from 'node:os'
import { AcpClient } from '../lib/acp.mjs'
import {
  chatAcp, isAcpModel, acpModelId, rawModelId, lastUserText, workDirOf,
} from '../lib/acp-chat.mjs'

const here = dirname(fileURLToPath(import.meta.url))
// workDirOf 会校验目录存在，测试里必须用真实路径
const WORKDIR = tmpdir()
const fakeExe = process.execPath
const fakeArgs = [join(here, 'fixtures', 'fake-acp-agent.mjs')]

/** 读完整条 SSE，返回解析出来的 payload 数组 */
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

function makeClient(mode = 'normal') {
  if (mode !== 'normal') process.env.FAKE_ACP_MODE = mode
  else delete process.env.FAKE_ACP_MODE
  return new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
}

function makeSessions() {
  const map = new Map()
  return {
    map,
    async get(key) { return map.get(key) },
    async put(key, value) { map.set(key, value) },
  }
}

test('isAcpModel 只认 acp- 前缀', () => {
  assert.equal(isAcpModel('acp-qwen4-max'), true)
  assert.equal(isAcpModel('doubao-auto'), false)
  assert.equal(isAcpModel(undefined), false)
})

test('acpModelId 去 person- 前缀、去日期、点换横杠', () => {
  assert.equal(acpModelId('person-qwen4-max'), 'acp-qwen4-max')
  assert.equal(acpModelId('person-deepseek-v4-1-flash-261017'), 'acp-deepseek-v4-1-flash')
  assert.equal(acpModelId('person-glm-5.4'), 'acp-glm-5-4')
  assert.equal(acpModelId('9'), 'acp-9')
})

test('acpModelId 与 slugify 规则一致：带点和带横杠合并成同一个 id', () => {
  // 这条是防止重蹈 0.5.6 修的「同名模型出现两份」的覆辙
  assert.equal(acpModelId('person-glm-5-4'), acpModelId('person-glm-5.4'))
  assert.equal(acpModelId('person-kimi-k3-1-pro'), acpModelId('person-kimi-k3.1-pro'))
})

test('rawModelId 能从我们的 id 反查回原生 id', () => {
  const available = [
    { modelId: 'person-qwen4-max', name: 'Qwen 4 Max' },
    { modelId: 'person-glm-5.4', name: 'GLM 5.4' },
  ]
  assert.equal(rawModelId('acp-qwen4-max', available), 'person-qwen4-max')
  assert.equal(rawModelId('acp-glm-5-4', available), 'person-glm-5.4')
  assert.equal(rawModelId('acp-不存在', available), undefined)
})

test('lastUserText 从各种 content 形状里取最后一条 user', () => {
  assert.equal(lastUserText([{ role: 'user', content: '你好' }]), '你好')
  assert.equal(lastUserText([
    { role: 'user', content: '第一句' },
    { role: 'assistant', content: '回答' },
    { role: 'user', content: '第二句' },
  ]), '第二句', '要取最后一条 user')
  assert.equal(lastUserText([
    { role: 'user', content: [{ type: 'text', text: '分块' }, { type: 'text', text: '文本' }] },
  ]), '分块文本')
  assert.equal(lastUserText([{ role: 'assistant', content: '没有 user' }]), '')
})

test('workDirOf 解 percent-encoded 的路径（magpie 就是这么传的）', () => {
  // magpie 的 internal/gateway/workdir.go：
  //   h.Set(provider.WorkDirHeader, url.PathEscape(dir))
  // 而 host.js 不解码，原样塞进插件的 Headers。
  // 不解码的话 existsSync 永远失败，会静默退回进程自己的工作目录，
  // 模型读的就不是用户的项目——这条 bug 就是这么来的。
  const dir = tmpdir()
  // 手工模拟 url.PathEscape 对 Windows 路径的结果
  const encoded = dir.replace(/:/g, '%3A').replace(/\\/g, '%5C')
  assert.notEqual(encoded, dir, '前提：测试路径里确实有需要编码的字符')

  const req = new Request('https://x/y', { headers: { 'x-magpie-work-dir': encoded } })
  assert.equal(workDirOf(req, '/fallback'), dir, '应该解码回原路径')
})

test('workDirOf 对没有编码的路径也能用（不是所有客户端都编码）', () => {
  const dir = tmpdir()
  const req = new Request('https://x/y', { headers: { 'x-magpie-work-dir': dir } })
  assert.equal(workDirOf(req, '/fallback'), dir)
})

test('workDirOf 的编码值解不开时退回兜底，不抛', () => {
  // 非法 percent 序列：decodeURIComponent 会抛 URIError
  const req = new Request('https://x/y', { headers: { 'x-magpie-work-dir': '%E0%A4%A' } })
  assert.equal(workDirOf(req, '/fallback'), '/fallback')
})

test('workDirOf 目录不存在时退回兜底', () => {
  const realDir = tmpdir()
  const withHeader = new Request('https://x/y', { headers: { 'x-magpie-work-dir': realDir } })
  assert.equal(workDirOf(withHeader, '/fallback'), realDir)

  // 不存在的目录要退回兜底：CLI 的 session/new 会校验存在性，
  // magpie 传的项目目录可能刚被删掉。（header 值不能放非 ASCII，用纯英文路径）
  const missing = new Request('https://x/y', { headers: { 'x-magpie-work-dir': 'E:\\no-such-dir-zzz-test' } })
  assert.equal(workDirOf(missing, '/fallback'), '/fallback')

  const without = new Request('https://x/y')
  assert.equal(workDirOf(without, '/fallback'), '/fallback')
})

test('chatAcp 把 ACP 的文本流翻成 OpenAI SSE', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  try {
    const response = await chatAcp(
      { client, sessions, keyOf: (cwd, model) => `${cwd}|${model}` },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
        body: JSON.stringify({
          model: 'acp-qwen4-max',
          messages: [{ role: 'user', content: '你好' }],
        }),
      }),
    )
    assert.equal(response.status, 200)
    assert.match(response.headers.get('content-type'), /text\/event-stream/)

    const events = await drain(response)
    const texts = events
      .filter((e) => e !== '[DONE]')
      .map((e) => e?.choices?.[0]?.delta?.content ?? '')
      .join('')
    assert.equal(texts, '你好', '分块应该拼成完整回复')
    assert.ok(events.includes('[DONE]'), '结尾要有 DONE')

    const finish = events.find((e) => e?.choices?.[0]?.finish_reason)
    assert.equal(finish?.choices?.[0]?.finish_reason, 'stop')

    const usage = events.find((e) => e?.usage)
    assert.ok(usage?.usage?.total_tokens > 0, '要给 usage')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('chatAcp 第一次跑完把 sessionId 记进 sessions', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  try {
    const req = () => new Request('https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
      body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
    })
    await drain(await chatAcp({ client, sessions, keyOf: (c, m) => `${c}|${m}` }, req()))
    assert.equal(sessions.map.get(`${WORKDIR}|acp-x`)?.acpSessionId, 'fake-session-1')

    // 第二轮：应该走 loadSession，不再新建
    const events = await drain(await chatAcp({ client, sessions, keyOf: (c, m) => `${c}|${m}` }, req()))
    assert.ok(events.includes('[DONE]'))
    assert.equal(sessions.map.get(`${WORKDIR}|acp-x`)?.acpSessionId, 'fake-session-1', 'sessionId 不变')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('chatAcp 遇到空消息给 400', async () => {
  const client = makeClient()
  try {
    const response = await chatAcp(
      { client, sessions: makeSessions() },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '   ' }] }),
      }),
    )
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.error.code, 'invalid_request')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('chatAcp 未登录时返回 401 且说明怎么修', async () => {
  const client = makeClient('login')
  try {
    const response = await chatAcp(
      { client, sessions: makeSessions(), keyOf: () => 'k' },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
      }),
    )
    assert.equal(response.status, 401)
    const body = await response.json()
    assert.equal(body.error.code, 'acp_login_required')
    assert.match(body.error.message, /doubao login/)
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('chatAcp 的请求体不是 JSON 时给 400', async () => {
  const client = makeClient()
  try {
    const response = await chatAcp(
      { client, sessions: makeSessions() },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not json',
      }),
    )
    assert.equal(response.status, 400)
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})
