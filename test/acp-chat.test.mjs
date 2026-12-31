import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { mkdtempSync, mkdirSync, readFileSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { AcpClient } from '../lib/acp.mjs'
import {
  chatAcp, isAcpModel, acpModelId, rawModelId, lastUserText, workDirOf,
  stripReminders, acpSessionKey, workDirInMessages, sessionControlOf, normalizeEffort,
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

test('lastUserText 跳过只有 system-reminder 的 user 消息（#29）', () => {
  // DSH 会一串 user 消息里塞 reminder，真正用户打的字在它们前面
  const reminder = '<system-reminder>\nThe following information describes your current session:\n</system-reminder>'
  assert.equal(lastUserText([
    { role: 'user', content: '帮我看下这个 bug' },
    { role: 'user', content: reminder },
    { role: 'user', content: '<system-reminder>Time sampled…</system-reminder>' },
  ]), '帮我看下这个 bug', '该落到那条有字的 user 消息')

  // 同一条消息里既有 reminder 又有正文：只留正文
  assert.equal(lastUserText([
    { role: 'user', content: `${reminder}\n\n实际的问题` },
  ]), '实际的问题')
})

test('lastUserText 里全是 reminder 时返回空（交给上层报错，不是把 reminder 发过去）', () => {
  assert.equal(lastUserText([
    { role: 'user', content: '<system-reminder>only</system-reminder>' },
  ]), '')
  assert.equal(stripReminders('<system-reminder>x</system-reminder>  yo '), 'yo')
})

test('acpSessionKey：有 x-magpie-session 就按会话分，没有才按目录+模型', () => {
  const req = (sid) => new Request('https://x/y', { headers: sid ? { 'x-magpie-session': sid } : {} })
  const a = acpSessionKey(req('sess-1'), '/dir', 'acp-glm-5-4')
  const b = acpSessionKey(req('sess-2'), '/dir', 'acp-glm-5-4')
  assert.notEqual(a, b, '不同会话必须不同键（不然切换对话会串上下文）')
  assert.equal(a, acpSessionKey(req('sess-1'), '/dir', 'acp-glm-5-4'), '同会话同模型要同键')
  assert.equal(acpSessionKey(req(''), '/dir', 'acp-glm-5-4'), '/dir|acp-glm-5-4', '没会话头时退回目录+模型')
})

test('workDirInMessages：DSH 的 Current working directory 引号串能认出路径', () => {
  const dir = tmpdir()
  const line = `The following information describes your current session:\n\nCurrent working directory: ${JSON.stringify(dir)}.`
  assert.equal(workDirInMessages([
    { role: 'user', content: `<system-reminder>\n${line}\n</system-reminder>` },
  ]), dir)
  // 不存在的目录不收（CLI 的 session/new 会校验存在性）
  assert.equal(workDirInMessages([
    { role: 'user', content: 'Current working directory: "E:\\\\no-such-dir-zzz-test".' },
  ]), '')
  // 没有这句话就不给
  assert.equal(workDirInMessages([{ role: 'user', content: '你好' }]), '')
})

test('workDirOf 解 percent-encoded 的路径（magpie 就是这么传的）', () => {
  // magpie 的 internal/gateway/workdir.go：
  //   h.Set(provider.WorkDirHeader, url.PathEscape(dir))
  // 而 host.js 不解码，原样塞进插件的 Headers。
  // 不解码的话 existsSync 永远失败，会静默退回进程自己的工作目录，
  // 模型读的就不是用户的项目——这条 bug 就是这么来的。
  const dir = tmpdir()
  // 手工模拟 url.PathEscape 对路径的结果。Windows 上靠盘符和反斜杠，
  // Linux / macOS 上 tmpdir() 没有需要编码的字符，就拼一个带空格的子目录。
  const target = process.platform === 'win32' ? dir : join(dir, 'doubao work dir')
  if (process.platform !== 'win32') mkdirSync(target, { recursive: true })
  const encoded = target.replace(/:/g, '%3A').replace(/\\/g, '%5C').replace(/ /g, '%20')
  assert.notEqual(encoded, target, '前提：测试路径里确实有需要编码的字符')

  const req = new Request('https://x/y', { headers: { 'x-magpie-work-dir': encoded } })
  assert.equal(workDirOf(req, '/fallback'), target, '应该解码回原路径')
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

test('第二轮不再新建会话：同一进程里已打开的会话不能重复 load（#40）', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  let created = 0
  const originalNew = client.newSession.bind(client)
  client.newSession = async (...args) => {
    created += 1
    return originalNew(...args)
  }
  const req = () => new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
  })
  try {
    await drain(await chatAcp({ client, sessions, keyOf: (c, m) => `${c}|${m}` }, req()))
    const events = await drain(await chatAcp({ client, sessions, keyOf: (c, m) => `${c}|${m}` }, req()))
    assert.ok(events.includes('[DONE]'))
    assert.equal(created, 1, `两轮只该建一次会话，实际建了 ${created} 次（真实 CLI 会回 busy → 新建 → 上下文丢失）`)
    assert.equal(sessions.map.get(`${WORKDIR}|acp-x`)?.acpSessionId, 'fake-session-1')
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

test('sessionControlOf 解析 x-magpie-session 的三种控制写法，其余当调用方会话标识', () => {
  const req = (sid) => new Request('https://x/y', { headers: sid ? { 'x-magpie-session': sid } : {} })
  assert.deepEqual(sessionControlOf(req('')), { kind: 'auto', caller: '' })
  assert.deepEqual(sessionControlOf(req('zcode-A')), { kind: 'auto', caller: 'zcode-A' })
  assert.deepEqual(sessionControlOf(req('new')), { kind: 'new', caller: '' })
  assert.deepEqual(sessionControlOf(req('acp:list')), { kind: 'list', caller: '' })
  assert.deepEqual(sessionControlOf(req('acp:fake-session-old')), { kind: 'load', caller: '', sessionId: 'fake-session-old' })
  // acp: 后面不像 id 的当普通调用方标识
  assert.deepEqual(sessionControlOf(req('acp:a b')), { kind: 'auto', caller: '' })
})

test('normalizeEffort：名字和 OpenAI 数字档位都认，auto/空不指定', () => {
  assert.equal(normalizeEffort('high'), 'high')
  assert.equal(normalizeEffort('HIGH'), 'high')
  assert.equal(normalizeEffort('xhigh'), 'xhigh')
  assert.equal(normalizeEffort(4), 'medium')
  assert.equal(normalizeEffort('6'), 'xhigh')
  assert.equal(normalizeEffort('auto'), undefined)
  assert.equal(normalizeEffort(''), undefined)
  assert.equal(normalizeEffort(undefined), undefined)
  assert.equal(normalizeEffort('turbo'), undefined)
})

test('请求的 acp 模型会被切换到 CLI 会话上（不再永远跑默认 DeepSeek）', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  try {
    const response = await chatAcp(
      { client, sessions, keyOf: (cwd, model) => `${cwd}|${model}` },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
        body: JSON.stringify({
          model: 'acp-kimi-k3-1-pro',
          messages: [{ role: 'user', content: '你好' }],
        }),
      }),
    )
    assert.equal(response.status, 200)
    await drain(response)
    assert.ok(client.modelsForSession('fake-session-1').some((m) => m.modelId === 'person-kimi-k3-1-pro'), '会话应记住了可选模型')
    assert.equal(sessions.map.get(`${WORKDIR}|acp-kimi-k3-1-pro`)?.acpSessionId, 'fake-session-1')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('思考强度会通过 session/set_config_option 设到会话上', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  try {
    const response = await chatAcp(
      { client, sessions, keyOf: () => 'k' },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR, 'x-magpie-effort': 'max' },
        body: JSON.stringify({
          model: 'acp-kimi-k3-1-pro',
          messages: [{ role: 'user', content: '你好' }],
        }),
      }),
    )
    assert.equal(response.status, 200)
    const events = await drain(response)
    assert.ok(!events.some((e) => e?.error), `不该有错误帧：${JSON.stringify(events.find((e) => e?.error))}`)
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('不存在的模型名会明确报错，而不是悄悄跑默认模型', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  try {
    const response = await chatAcp(
      { client, sessions, keyOf: () => 'k' },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
        body: JSON.stringify({ model: 'acp-no-such-model', messages: [{ role: 'user', content: '你好' }] }),
      }),
    )
    assert.equal(response.status, 400)
    const body = await response.json()
    assert.equal(body.error.code, 'acp_unknown_model')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('agent_thought_chunk 会作为 reasoning_content 透传，正文不掺思考', async () => {
  const client = makeClient('thought')
  const sessions = makeSessions()
  try {
    const response = await chatAcp(
      { client, sessions, keyOf: () => 'k' },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
        body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
      }),
    )
    const events = await drain(response)
    const reasoning = events
      .filter((e) => e !== '[DONE]')
      .map((e) => e?.choices?.[0]?.delta?.reasoning_content ?? '')
      .join('')
    const content = events
      .filter((e) => e !== '[DONE]')
      .map((e) => e?.choices?.[0]?.delta?.content ?? '')
      .join('')
    assert.equal(reasoning, '想一下', '思考内容应走 reasoning_content')
    assert.equal(content, '你好', '正文里不该掺思考')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('同一主会话复用同一豆包会话；不同主会话各自一个', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  const req = (sid) => new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR, 'x-magpie-session': sid },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
  })
  try {
    await drain(await chatAcp({ client, sessions, keyOf: (c, m, ctl) => `${c}|${m}|${ctl.caller}` }, req('zcode-A')))
    await drain(await chatAcp({ client, sessions, keyOf: (c, m, ctl) => `${c}|${m}|${ctl.caller}` }, req('zcode-B')))
    await drain(await chatAcp({ client, sessions, keyOf: (c, m, ctl) => `${c}|${m}|${ctl.caller}` }, req('zcode-A')))
    assert.equal(sessions.map.get(`${WORKDIR}|acp-x|zcode-A`)?.acpSessionId, 'fake-session-1')
    assert.equal(sessions.map.get(`${WORKDIR}|acp-x|zcode-B`)?.acpSessionId, 'fake-session-2')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('x-magpie-session=new 强制新建并回传新会话 id', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  const req = (sid) => new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR, 'x-magpie-session': sid },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
  })
  try {
    const r1 = await chatAcp({ client, sessions, keyOf: () => 'k' }, req('zcode-A'))
    await drain(r1)
    assert.equal(r1.headers.get('x-doubao-session'), 'fake-session-1')
    const r2 = await chatAcp({ client, sessions, keyOf: () => 'k' }, req('new'))
    await drain(r2)
    assert.equal(r2.headers.get('x-doubao-session'), 'fake-session-2', 'new 应建一个新会话')
    assert.equal(sessions.map.get('k')?.acpSessionId, 'fake-session-2', '键下记录应切到新会话')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('x-magpie-session=acp:<id> 切到已有会话；不存在时报 404', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  const req = (sid) => new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR, 'x-magpie-session': sid },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
  })
  try {
    const r1 = await chatAcp({ client, sessions, keyOf: () => 'k' }, req('acp:fake-session-old'))
    await drain(r1)
    assert.equal(r1.headers.get('x-doubao-session'), 'fake-session-old')
    assert.equal(sessions.map.get('k')?.acpSessionId, 'fake-session-old')

    const bad = await chatAcp({ client, sessions, keyOf: () => 'k' }, req('acp:no-such-session'))
    assert.equal(bad.status, 404)
    const body = await bad.json()
    assert.equal(body.error.code, 'acp_session_not_found')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('x-magpie-session=acp:list 列出当前工作目录的会话', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  const req = new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR, 'x-magpie-session': 'acp:list' },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
  })
  try {
    const r = await chatAcp({ client, sessions, keyOf: () => 'k' }, req)
    assert.equal(r.status, 200)
    const events = await drain(r)
    const first = events.find((e) => e?.doubao_sessions)
    assert.ok(Array.isArray(first?.doubao_sessions), '应返回 doubao_sessions 列表')
    const text = events.filter((e) => e !== '[DONE]').map((e) => e?.choices?.[0]?.delta?.content ?? '').join('')
    assert.ok(text.includes('fake-session'), '文本内容应列出会话')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('Cursor 风格 <user_query>：只发这一句，标签和上下文不带过去（#52）', () => {
  const raw = '<system-reminder data-role="additional-data">\n<current_time>\nWednesday, December 23, 2026 at 17:56:26 GMT+8\n</current_time>\n</system-reminder>\n<user_query>我在深圳，明天是什么天气</user_query>'
  assert.equal(lastUserText([{ role: 'user', content: raw }]), '我在深圳，明天是什么天气')
  // 一份消息里裹了多段提问时，取最后那段（这次问的）
  assert.equal(
    lastUserText([{ role: 'user', content: '<user_query>第一次问的</user_query>\n<user_query>这次问的</user_query>' }]),
    '这次问的',
  )
  // 没有 user_query 标签的消息不受影响
  assert.equal(lastUserText([{ role: 'user', content: '普通的问题' }]), '普通的问题')
})

test('子代理（x-magpie-subagent）用单独一条 ACP 会话，不跟主对话混在一起', () => {
  const req = (sid, sub) => new Request('https://x/y', {
    headers: {
      ...(sid ? { 'x-magpie-session': sid } : {}),
      ...(sub ? { 'x-magpie-subagent': sub } : {}),
    },
  })
  const main = acpSessionKey(req('sess-1'), '/dir', 'acp-x')
  const subA = acpSessionKey(req('sess-1', 'sub-a'), '/dir', 'acp-x')
  assert.notEqual(main, subA, '主对话和子代理不能共用一条 ACP 会话')
  assert.equal(subA, acpSessionKey(req('sess-1', 'sub-a'), '/dir', 'acp-x'))
  assert.notEqual(subA, acpSessionKey(req('sess-1', 'sub-b'), '/dir', 'acp-x'))
  // 没有 x-magpie-session、只有 subagent 头时也要分开
  assert.notEqual(acpSessionKey(req('', 'sub-a'), '/dir', 'acp-x'), '/dir|acp-x')
})

test('记住的会话 load 失败退回新建时打日志（不再静默丢上下文）', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => { warns.push(args.join(' ')) }
  try {
    await sessions.put('k', { acpSessionId: 'gone-session-zzz' })
    const response = await chatAcp(
      { client, sessions, keyOf: () => 'k' },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
        body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
      }),
    )
    assert.equal(response.status, 200)
    await drain(response)
  } finally {
    console.warn = origWarn
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
  assert.ok(warns.some((line) => line.includes('gone-session-zzz') && line.includes('改开新会话')), `应有退回新建的日志：${JSON.stringify(warns)}`)
  assert.equal(sessions.map.get('k')?.acpSessionId, 'fake-session-1', '键下应改成新建的会话')
})

test('同一 x-magpie-session 换工作目录：各用各的豆包会话，不复用旧目录的会话（cwd 漂移）', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'acp-cwd-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'acp-cwd-b-'))
  const client = makeClient()
  const sessions = makeSessions()
  const req = (dir) => new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': dir, 'x-magpie-session': 'sess-1' },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
  })
  try {
    const r1 = await chatAcp({ client, sessions }, req(dirA))
    await drain(r1)
    const r2 = await chatAcp({ client, sessions }, req(dirB))
    await drain(r2)
    assert.equal(r1.headers.get('x-doubao-session'), 'fake-session-1')
    assert.equal(r2.headers.get('x-doubao-session'), 'fake-session-2', '换目录必须新建会话，不能拿 A 目录的会话在 B 目录用')

    const keyA = acpSessionKey(req(dirA), dirA, 'acp-x')
    const keyB = acpSessionKey(req(dirB), dirB, 'acp-x')
    assert.notEqual(keyA, keyB)
    assert.equal(sessions.map.get(keyA)?.acpSessionId, 'fake-session-1')
    assert.equal(sessions.map.get(keyB)?.acpSessionId, 'fake-session-2')
    assert.equal(sessions.map.get(keyA)?.cwd, dirA, '键下应记下会话的工作目录')
    assert.equal(sessions.map.get(keyB)?.cwd, dirB)

    // 回到 A：仍然接回 A 自己的那条会话
    const r3 = await chatAcp({ client, sessions }, req(dirA))
    await drain(r3)
    assert.equal(r3.headers.get('x-doubao-session'), 'fake-session-1')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('x-magpie-session=acp:<id> 在别的目录切已有会话：拒绝复用，报 409 acp_session_cwd_mismatch', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'acp-cwd-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'acp-cwd-b-'))
  const client = makeClient()
  const sessions = makeSessions()
  const req = (dir, sid) => new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': dir, 'x-magpie-session': sid },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
  })
  try {
    const r1 = await chatAcp({ client, sessions }, req(dirA, 'zcode-A'))
    await drain(r1)
    const sessionId = r1.headers.get('x-doubao-session')
    assert.equal(sessionId, 'fake-session-1')

    const bad = await chatAcp({ client, sessions }, req(dirB, `acp:${sessionId}`))
    assert.equal(bad.status, 409)
    const body = await bad.json()
    assert.equal(body.error.code, 'acp_session_cwd_mismatch')

    // 同目录下切回这条会话是正常允许的
    const ok = await chatAcp({ client, sessions }, req(dirA, `acp:${sessionId}`))
    await drain(ok)
    assert.equal(ok.status, 200)
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('记住的会话的工作目录与本次不一致：不 load，直接新建并打日志', async () => {
  const dirA = mkdtempSync(join(tmpdir(), 'acp-cwd-a-'))
  const dirB = mkdtempSync(join(tmpdir(), 'acp-cwd-b-'))
  const client = makeClient()
  const sessions = makeSessions()
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => { warns.push(args.join(' ')) }
  let loaded = 0
  const origLoad = client.loadSession.bind(client)
  client.loadSession = async (...args) => { loaded += 1; return origLoad(...args) }
  try {
    // fake-session-old 在假 CLI 那边没有目录限制，如果不做本地校验就会被直接复用
    await sessions.put('k', { acpSessionId: 'fake-session-old', cwd: dirA })
    const response = await chatAcp(
      { client, sessions, keyOf: () => 'k' },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-work-dir': dirB },
        body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
      }),
    )
    assert.equal(response.status, 200)
    await drain(response)
    assert.equal(loaded, 0, '目录不一致的旧会话不该走 loadSession')
    assert.equal(sessions.map.get('k')?.acpSessionId, 'fake-session-1')
    assert.equal(sessions.map.get('k')?.cwd, dirB)
    assert.ok(warns.some((line) => line.includes('fake-session-old') && line.includes('不复用')), `应有不复用旧会话的日志：${JSON.stringify(warns)}`)
  } finally {
    console.warn = origWarn
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('请求里既没有工作目录头也没有目录线索：退回进程目录并打日志', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  const warns = []
  const origWarn = console.warn
  console.warn = (...args) => { warns.push(args.join(' ')) }
  try {
    const response = await chatAcp(
      { client, sessions, keyOf: () => 'k' },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
      }),
    )
    assert.equal(response.status, 200)
    await drain(response)
  } finally {
    console.warn = origWarn
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
  assert.ok(warns.some((line) => line.includes('退回进程目录')), `应有退回进程目录的日志：${JSON.stringify(warns)}`)
})

test('DOUBAO_ACP_RAW_DUMP：设了才把原文落盘，认不出的包装能一眼看出标签名（#52）', () => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-raw-'))
  const file = join(dir, 'raw.txt')
  try {
    // 没设环境变量时不留任何痕迹
    assert.equal(lastUserText([{ role: 'user', content: '普通的问题' }]), '普通的问题')
    assert.equal(existsSync(file), false, '没设 DOUBAO_ACP_RAW_DUMP 时不该写文件')

    process.env.DOUBAO_ACP_RAW_DUMP = file
    // 客户端换了包装：提问挪进了 <user_request>，我们只认 <user_query>，整段会被原样发过去
    const raw = '<context>\n<current_time>2026-12-28</current_time>\n</context>\n<user_request>明天天气</user_request>'
    assert.equal(lastUserText([{ role: 'user', content: raw }]), raw)

    const saved = readFileSync(file, 'utf8')
    assert.ok(saved.includes('tags: context, current_time, user_request'), `应列出原文里的标签名：${saved}`)
    assert.ok(saved.includes('明天天气'), '原文要落盘')
    assert.ok(saved.includes('sent:'), '实际发出去的文本也要落盘')
  } finally {
    delete process.env.DOUBAO_ACP_RAW_DUMP
    rmSync(dir, { recursive: true, force: true })
  }
})

test('会话键按第一条用户消息分：三轮同一条 ACP 会话，另一段对话另开（#52）', async () => {
  const client = makeClient()
  const sessions = makeSessions()
  // 模拟 index.mjs 里的 keyOf
  const keyOf = (cwd, model, control, messages) => acpSessionKey(new Request('https://example.com'), cwd, model, control, messages)
  const ask = async (messages) => {
    const res = await chatAcp({ client, sessions, keyOf }, new Request('https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
      body: JSON.stringify({ model: 'acp-x', messages }),
    }))
    await drain(res)
    return res.headers.get('x-doubao-session')
  }
  try {
    const first = await ask([{ role: 'user', content: '第一问' }])
    const second = await ask([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '答一' },
      { role: 'user', content: '第二问' },
    ])
    const third = await ask([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '答一' },
      { role: 'user', content: '第二问' },
      { role: 'assistant', content: '答二' },
      { role: 'user', content: '第三问' },
    ])
    assert.equal(second, first, '同一段对话第二轮必须接回第一轮那条会话，否则历史全丢')
    assert.equal(third, first, '第三轮的前缀又是新的，还得靠种子接回来')

    const other = await ask([
      { role: 'user', content: '另一段对话' },
      { role: 'assistant', content: '答' },
      { role: 'user', content: '接着问' },
    ])
    assert.notEqual(other, first, '另一段对话不能接到上面那条会话上（#52 串话）')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('硬超时先发 session/cancel，错误里带最后一条工具进度（#62）', async () => {
  let seq = 0
  const map = new Map()
  const sessions = { async get(k) { return map.get(k) }, async put(k, v) { map.set(k, v) } }
  const cancelled = []
  const listeners = new Set()
  const fakeClient = {
    ensureStarted: async () => {},
    newSession: async () => ({ sessionId: `s-${++seq}` }),
    loadSession: async () => ({}),
    modelsForSession: () => [],
    setSessionConfigOption: async () => {},
    onUpdate: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    onActivity: () => () => {},
    prompt: async (sid) => {
      for (const fn of listeners) {
        fn({ sessionId: sid, update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', title: '读取 acp-test.txt', status: 'in_progress' } })
      }
      const { ProviderError } = await import('../lib/errors.mjs')
      throw new ProviderError('豆包 CLI 在 1 秒内没有完成 session/prompt。', 504, 'acp_timeout')
    },
    cancel: (sid) => { cancelled.push(sid) },
    stop: () => {},
  }
  const res = await chatAcp({ client: fakeClient, sessions, toolProgress: true, keyOf: () => 'k' }, new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
    body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '读个文件' }] }),
  }))
  const events = await drain(res)
  assert.deepEqual(cancelled, ['s-1'], '超时后要给 CLI 发 session/cancel，不然它还在后台接着跑')
  const frame = events.find((e) => e && e.error)
  assert.ok(frame, `流里该有一个 error 帧：${JSON.stringify(events).slice(0, 400)}`)
  assert.equal(frame.error.code, 'acp_timeout')
  assert.match(frame.error.message, /最后一条工具进度/, `超时报错里要带上最后一条工具进度：${frame.error.message}`)
  assert.match(frame.error.message, /读取 acp-test\.txt/)
})

test('DOUBAO_ACP_HARD_MS 覆盖总时长上限（0 = 不限时）', async () => {
  const seen = []
  const map = new Map()
  const sessions = { async get(k) { return map.get(k) }, async put(k, v) { map.set(k, v) } }
  const fakeClient = {
    ensureStarted: async () => {},
    newSession: async () => ({ sessionId: 's-1' }),
    loadSession: async () => ({}),
    modelsForSession: () => [],
    setSessionConfigOption: async () => {},
    onUpdate: () => () => {},
    onActivity: () => () => {},
    prompt: async (_sid, _text, hardMs) => { seen.push(hardMs); return { stopReason: 'end_turn' } },
    stop: () => {},
  }
  const ask = async () => {
    const res = await chatAcp({ client: fakeClient, sessions, keyOf: () => 'k' }, new Request('https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
      body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '你好' }] }),
    }))
    await drain(res)
  }
  const prev = process.env.DOUBAO_ACP_HARD_MS
  try {
    delete process.env.DOUBAO_ACP_HARD_MS
    await ask()
    process.env.DOUBAO_ACP_HARD_MS = '1800000'
    await ask()
    process.env.DOUBAO_ACP_HARD_MS = '0'
    await ask()
  } finally {
    if (prev === undefined) delete process.env.DOUBAO_ACP_HARD_MS
    else process.env.DOUBAO_ACP_HARD_MS = prev
  }
  assert.deepEqual(seen, [10 * 60 * 1000, 1_800_000, 0], '默认 10 分钟；环境变量按毫秒覆盖；0 表示不限时')
})

test('ACP 静默期间按周期推心跳 reasoning_content，正文不掺水', async () => {
  const listeners = new Set()
  const fakeClient = {
    ensureStarted: async () => {},
    newSession: async () => ({ sessionId: 's-heart' }),
    loadSession: async () => ({}),
    modelsForSession: () => [],
    setSessionConfigOption: async () => {},
    onUpdate: (fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    onActivity: () => () => {},
    prompt: async (sid) => {
      await new Promise((resolve) => setTimeout(resolve, 140))
      for (const fn of listeners) {
        fn({ sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { text: '完成' } } })
      }
      await new Promise((resolve) => setTimeout(resolve, 30))
      return { stopReason: 'end_turn' }
    },
    stop: () => {},
  }
  const sessions = { async get() { return undefined }, async put() {} }
  const res = await chatAcp(
    { client: fakeClient, sessions, keyOf: () => 'k', heartbeatMs: 30, idleMs: 5000, hardMs: 5000 },
    new Request('https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
      body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '干点活' }] }),
    }),
  )
  assert.equal(res.status, 200)
  const events = await drain(res)
  const heartbeatLines = events
    .filter((e) => e && typeof e === 'object')
    .map((e) => e.choices?.[0]?.delta?.reasoning_content ?? '')
    .filter((text) => text.includes('仍在执行'))
  assert.ok(heartbeatLines.length >= 2, `静默 140ms 应至少推 2 次心跳：${JSON.stringify(heartbeatLines)}`)
  assert.match(heartbeatLines[0], /^\[豆包 CLI 仍在执行…已等待 \d+s\]/)
  const content = events
    .filter((e) => e && typeof e === 'object')
    .map((e) => e.choices?.[0]?.delta?.content ?? '')
    .join('')
  assert.equal(content, '完成', '心跳只能进 reasoning_content，不能污染正文')
})

test('DOUBAO_ACP_HEARTBEAT_MS=0 可关闭心跳', async () => {
  const fakeClient = {
    ensureStarted: async () => {},
    newSession: async () => ({ sessionId: 's-hb-off' }),
    loadSession: async () => ({}),
    modelsForSession: () => [],
    setSessionConfigOption: async () => {},
    onUpdate: () => () => {},
    onActivity: () => () => {},
    prompt: async () => {
      await new Promise((resolve) => setTimeout(resolve, 80))
      return { stopReason: 'end_turn' }
    },
    stop: () => {},
  }
  const sessions = { async get() { return undefined }, async put() {} }
  const prev = process.env.DOUBAO_ACP_HEARTBEAT_MS
  try {
    process.env.DOUBAO_ACP_HEARTBEAT_MS = '0'
    const res = await chatAcp(
      { client: fakeClient, sessions, keyOf: () => 'k', idleMs: 5000, hardMs: 5000 },
      new Request('https://www.doubao.com/v1/chat/completions', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
        body: JSON.stringify({ model: 'acp-x', messages: [{ role: 'user', content: '干点活' }] }),
      }),
    )
    const events = await drain(res)
    assert.equal(events.some((e) => e?.choices?.[0]?.delta?.reasoning_content?.includes('仍在执行')), false)
  } finally {
    if (prev === undefined) delete process.env.DOUBAO_ACP_HEARTBEAT_MS
    else process.env.DOUBAO_ACP_HEARTBEAT_MS = prev
  }
})

test('ACP 彻底走不通时用 doubao -p 兜底把这一轮做完（默认关，开了才走）', async () => {
  const fakePrint = join(here, 'fixtures', 'fake-cli-print.mjs')
  const sessions = makeSessions()
  let created = 0
  const brokenClient = {
    ensureStarted: async () => {},
    exe: process.execPath,
    newSession: async () => { created += 1; throw Object.assign(new Error('握手失败'), { status: 502, code: 'acp_error' }) },
    loadSession: async () => { throw Object.assign(new Error('握手失败'), { status: 502, code: 'acp_error' }) },
    modelsForSession: () => [],
    setSessionModel: async () => {},
    setSessionConfigOption: async () => {},
    setSessionMode: async () => {},
    onUpdate: () => () => {},
    onActivity: () => () => {},
    prompt: async () => { throw Object.assign(new Error('握手失败'), { status: 502, code: 'acp_error' }) },
    stop: () => {},
  }
  const ask = async (deps) => {
    const res = await chatAcp({ client: brokenClient, sessions, ...deps }, new Request('https://www.doubao.com/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR },
      body: JSON.stringify({ model: 'acp-x', messages: [
        { role: 'user', content: '第一问' },
        { role: 'assistant', content: '答一' },
        { role: 'user', content: '第二问' },
      ] }),
    }))
    return { status: res.status, body: await drain(res) }
  }

  // 没开兜底：照旧报错
  const off = await ask({ printFallback: false })
  assert.notEqual(off.status, 200, '默认不该偷偷换通道重跑')

  // 开了兜底：正文由 -p 那条通道给出
  const on = await ask({ printFallback: true, printExe: process.execPath, printArgs: [fakePrint] })
  assert.equal(on.status, 200)
  const pieces = on.body.filter((e) => e && e.choices?.[0]?.delta?.content).map((e) => e.choices[0].delta.content)
  const text = pieces.join('')
  assert.ok(text.includes('收到：用户：第一问'), `兜底通道的输出应作为正文发出去：${text}`)
  assert.ok(on.body.includes('[DONE]'))
  assert.equal(created, 2, '每次请求都会先试一次 ACP 新建')
})
