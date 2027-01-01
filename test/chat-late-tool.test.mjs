import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sseResponse } from '../lib/chat.mjs'

const META = { id: 'chatcmpl-test', created: 1, model: 'test' }
const PREPARED = {
  tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object', properties: { path: { type: 'string' } } } } }],
  prompt: 'p',
  structured: false,
  toolChoice: 'auto',
  parallel: true,
}

async function drain(response) {
  const reader = response.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  const events = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    const parts = buf.split('\n\n')
    buf = parts.pop() ?? ''
    for (const p of parts) {
      const line = p.split('\n').find((l) => l.startsWith('data: '))
      if (!line) continue
      const payload = line.slice(6)
      if (payload === '[DONE]') { events.push('[DONE]'); continue }
      try { events.push(JSON.parse(payload)) } catch { /* ignore */ }
    }
  }
  return events
}

async function* deltas(pieces) {
  for (const p of pieces) yield p
}

const envelope = '{"content":"信封里的重复说明","tool_calls":[{"name":"read_file","arguments":{"path":"a"}}]}'

function contentOf(events) {
  return events
    .filter((e) => e?.choices?.[0]?.delta?.content)
    .map((e) => e.choices[0].delta.content)
    .join('')
}

test('正文后追加的工具信封 JSON（同一块）要解析为 tool_calls', async () => {
  const stream = sseResponse(
    deltas([{ content: `我先读一下文件。\n\n${envelope}` }]),
    META, PREPARED, new AbortController(),
  )
  const events = await drain(stream)
  const calls = events.find((e) => e?.choices?.[0]?.delta?.tool_calls)
  assert.ok(calls, '应产出 tool_calls')
  assert.equal(calls.choices[0].delta.tool_calls[0].function.name, 'read_file')
  assert.ok(events.some((e) => e?.choices?.[0]?.finish_reason === 'tool_calls'))
  const content = contentOf(events)
  assert.match(content, /我先读一下文件/)
  assert.ok(!content.includes('"tool_calls"'), '正文不能泄露工具 JSON 原文')
  assert.ok(!content.includes('信封里的重复说明'), '有 tool_calls 时不再重复信封里的 content')
})

test('正文后追加的工具信封 JSON 跨块到达（半个信封开头被挂起）也要解析', async () => {
  const stream = sseResponse(
    deltas([
      { content: '我先读一下文件。\n\n{"con' },
      { content: `tent":"","tool_calls":[{"name":"read_file","arguments":{"path":"a"}}]}` },
    ]),
    META, PREPARED, new AbortController(),
  )
  const events = await drain(stream)
  const calls = events.find((e) => e?.choices?.[0]?.delta?.tool_calls)
  assert.ok(calls, '应产出 tool_calls')
  assert.equal(calls.choices[0].delta.tool_calls[0].function.name, 'read_file')
  assert.ok(events.some((e) => e?.choices?.[0]?.finish_reason === 'tool_calls'))
  const content = contentOf(events)
  assert.equal(content, '我先读一下文件。\n\n')
})

test('行首普通 JSON 举例不会被误当成工具信封', async () => {
  const text = '格式说明：\n{"a": 1}\n结束。'
  const stream = sseResponse(
    deltas([{ content: text }]),
    META, PREPARED, new AbortController(),
  )
  const events = await drain(stream)
  assert.ok(!events.some((e) => e?.choices?.[0]?.delta?.tool_calls))
  assert.equal(contentOf(events), text)
  assert.ok(events.some((e) => e?.choices?.[0]?.finish_reason === 'stop'))
})

test('行尾挂起的 `{` 在流结束时原样发出，不丢字', async () => {
  const text = '普通正文\n{'
  const stream = sseResponse(deltas([{ content: text }]), META, PREPARED, new AbortController())
  const events = await drain(stream)
  assert.equal(contentOf(events), text)
  assert.ok(events.some((e) => e?.choices?.[0]?.finish_reason === 'stop'))
})

test('代码围栏里的工具信封示例只是正文，不触发真实调用', async () => {
  const text = `格式示例：\n\`\`\`json\n${envelope}\n\`\`\`\n照这个格式输出。`
  const stream = sseResponse(deltas([{ content: text }]), META, PREPARED, new AbortController())
  const events = await drain(stream)
  assert.ok(!events.some((e) => e?.choices?.[0]?.delta?.tool_calls), '围栏示例不该变成 tool_calls')
  assert.equal(contentOf(events), text)
})

test('块边界落在行中时，块首的 JSON 也不能当行首信封', async () => {
  const first = '正文里提到格式 '
  const stream = sseResponse(
    deltas([{ content: first }, { content: envelope }]),
    META, PREPARED, new AbortController(),
  )
  const events = await drain(stream)
  assert.ok(!events.some((e) => e?.choices?.[0]?.delta?.tool_calls))
  assert.equal(contentOf(events), first + envelope)
})

test('围栏在跨块的反引号处打开时同样不误判，围栏关闭后的真实信封仍解析', async () => {
  const prose = `示例：\n\`\`\`json\n{"a": 1}\n\`\`\`\n\n`
  const stream = sseResponse(
    deltas([
      { content: '示例：\n``' },
      { content: '`json\n{"a": 1}\n```\n\n' },
      { content: `先读文件。\n\n${envelope}` },
    ]),
    META, PREPARED, new AbortController(),
  )
  const events = await drain(stream)
  const calls = events.find((e) => e?.choices?.[0]?.delta?.tool_calls)
  assert.ok(calls, '围栏外的真实信封仍应解析')
  assert.equal(calls.choices[0].delta.tool_calls[0].function.name, 'read_file')
  assert.equal(contentOf(events), `${prose}先读文件。\n\n`)
})
