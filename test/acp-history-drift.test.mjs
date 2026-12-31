import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { AcpClient } from '../lib/acp.mjs'
import { chatAcp, textFingerprint, historyProbe } from '../lib/acp-chat.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fakeExe = process.execPath
const fakeArgs = [join(here, 'fixtures', 'fake-acp-agent.mjs')]
const WORKDIR = tmpdir()

async function drain(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
  }
  return buffer
}

function makeSessions() {
  const map = new Map()
  return {
    map,
    async get(k) { return map.get(k) },
    async put(k, v) { map.set(k, v) },
  }
}

/** 带显式会话头的请求：这时键不再随首句变，历史变了也得能看出来。 */
function askWithHeader(client, sessions, messages, header = 'conv-1') {
  return chatAcp({ client, sessions }, new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-magpie-work-dir': WORKDIR, 'x-magpie-session': header },
    body: JSON.stringify({ model: 'acp-x', messages }),
  }))
}

test('historyProbe：只有带 assistant 才算带历史，指纹按剥完标签的正文算', () => {
  const onlyOne = historyProbe([{ role: 'user', content: '<system-reminder>x</system-reminder>\n第一问' }])
  assert.equal(onlyOne.carriesHistory, false)
  assert.ok(onlyOne.prints.has(textFingerprint('第一问')))

  const withHistory = historyProbe([
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '答' },
    { role: 'user', content: '<user_query>第二问</user_query>' },
  ])
  assert.equal(withHistory.carriesHistory, true)
  assert.ok(withHistory.prints.has(textFingerprint('第二问')), '<user_query> 里那段才算')
})

test('历史全被换掉（压缩/新开）之后不再接旧会话，另开一条并打日志', async () => {
  const client = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
  const sessions = makeSessions()
  let warned = ''
  const originalWarn = console.warn
  console.warn = (line) => { warned += String(line) }
  const ask = async (messages) => {
    const res = await askWithHeader(client, sessions, messages)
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
    assert.equal(second, first, '历史还认得上一轮的话，就该复用')

    // 客户端把历史整段换成了摘要：之前发过的两句话都不在了 → 不能硬接
    const third = await ask([
      { role: 'user', content: '（压缩摘要）用户问了两个问题。' },
      { role: 'assistant', content: '好的' },
      { role: 'user', content: '继续' },
    ])
    assert.notEqual(third, first, '历史对不上就不能硬接旧会话')
    assert.match(warned, /找不到之前发过的话/)
  } finally {
    console.warn = originalWarn
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('只改最后一句（重新生成）不丢上下文：更早发过的话还在，照旧复用', async () => {
  const client = new AcpClient({ exe: fakeExe, args: fakeArgs, idleMs: 0 })
  const sessions = makeSessions()
  const ask = async (messages) => {
    const res = await askWithHeader(client, sessions, messages)
    await drain(res)
    return res.headers.get('x-doubao-session')
  }
  try {
    const first = await ask([{ role: 'user', content: '第一问' }])
    await ask([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '答一' },
      { role: 'user', content: '第二问' },
    ])
    const regenerated = await ask([
      { role: 'user', content: '第一问' },
      { role: 'assistant', content: '答一（重写）' },
      { role: 'user', content: '第二问（改）' },
    ])
    assert.equal(regenerated, first, '前面发过的话仍在，别把上下文整段丢掉')
  } finally {
    client.stop()
    delete process.env.FAKE_ACP_MODE
  }
})

test('会话表里记住的「发过的话」会落盘并在下次读回', async () => {
  const { createAcpSessionStore } = await import('../lib/acp-session-store.mjs')
  const { mkdtemp, rm } = await import('node:fs/promises')
  const dir = await mkdtemp(join(tmpdir(), 'acp-sent-'))
  const file = join(dir, 's.json')
  try {
    const store = createAcpSessionStore(file)
    await store.put('k', { acpSessionId: 's1', cwd: '/a', sent: ['aa', 'bb'] })
    const again = createAcpSessionStore(file)
    const entry = await again.get('k')
    assert.deepEqual(entry.sent, ['aa', 'bb'])
    assert.equal(entry.acpSessionId, 's1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
