import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepareRequest, upstreamBody } from '../lib/protocol.mjs'

const selected = { key: 'model-key', modeId: 3, agentMode: 1, level: 4, extraParams: {} }

const tools = [
  { type: 'function', function: { name: 'Bash', parameters: { type: 'object', properties: { command: { type: 'string' } } } } },
  { type: 'function', function: { name: 'Read', parameters: { type: 'object', properties: { file_path: { type: 'string' } } } } },
]

function parallelToolRequest() {
  return {
    model: 'x',
    tools,
    messages: [
      { role: 'system', content: '你是 Claude Code。' },
      { role: 'user', content: '查看项目' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 'call_bash', type: 'function', function: { name: 'Bash', arguments: '{"command":"git status"}' } },
          { id: 'call_handoff', type: 'function', function: { name: 'Read', arguments: '{"file_path":"HANDOFF.md"}' } },
          { id: 'call_readme', type: 'function', function: { name: 'Read', arguments: '{"file_path":"README.md"}' } },
        ],
      },
      { role: 'tool', tool_call_id: 'call_bash', content: 'BASH_OUTPUT_MARKER: ## main...origin/main' },
      { role: 'tool', tool_call_id: 'call_handoff', content: 'HANDOFF_OUTPUT_MARKER: handoff content' },
      { role: 'tool', tool_call_id: 'call_readme', content: 'README_OUTPUT_MARKER: readme content' },
    ],
  }
}

test('复用 delta 带上并行工具调用的全部 tool 结果和 tool_call_id', () => {
  const prepared = prepareRequest(parallelToolRequest())
  for (const marker of ['BASH_OUTPUT_MARKER', 'HANDOFF_OUTPUT_MARKER', 'README_OUTPUT_MARKER']) {
    assert.ok(prepared.delta.includes(marker), `delta 应包含 ${marker}`)
  }
  for (const id of ['call_bash', 'call_handoff', 'call_readme']) {
    assert.ok(prepared.delta.includes(`"tool_call_id":"${id}"`), `delta 应保留 ${id}`)
  }
  assert.ok(!prepared.delta.includes('查看项目'), '已由服务端持有的历史不需要重发')
  assert.ok(prepared.delta.includes('"name":"Bash"'), 'delta 应带上工具定义，避免后续轮模型忘记工具')
  assert.ok(prepared.delta.includes('"tool_choice":"auto"'), 'delta 应带上 tool_choice')
  assert.ok(prepared.delta.includes('"parallel_tool_calls":true'), 'delta 应带上 parallel_tool_calls')
})

test('复用请求体里的 text_block 同样包含全部并行工具结果', () => {
  const prepared = prepareRequest(parallelToolRequest())
  const body = upstreamBody({ bot: '1' }, prepared, selected, [], { conversationId: '123', messageIndex: 4 })
  const text = body.messages[0].content_block[0].content.text_block.text
  for (const marker of ['BASH_OUTPUT_MARKER', 'HANDOFF_OUTPUT_MARKER', 'README_OUTPUT_MARKER']) {
    assert.ok(text.includes(marker), `text_block 应包含 ${marker}`)
  }
  assert.equal(body.client_meta.conversation_id, '123')
  assert.equal(body.option.need_create_conversation, false)
})

test('普通单条新消息的复用 delta 不重发早期历史', () => {
  const prepared = prepareRequest({
    model: 'x',
    messages: [
      { role: 'user', content: '问题 1' },
      { role: 'assistant', content: '回答 1' },
      { role: 'user', content: '最后一个问题' },
    ],
  })
  assert.match(prepared.delta, /最后一个问题/)
  assert.doesNotMatch(prepared.delta, /回答 1/)
})

test('delta 里的工具目录覆盖全部工具，但只带名称/首行描述/参数名，不带完整 schema', () => {
  const many = Array.from({ length: 45 }, (_, i) => ({
    type: 'function',
    function: {
      name: `tool_${i}`,
      description: `工具 ${i} 的第一行描述\n第二行很长的说明`.repeat(3),
      parameters: { type: 'object', properties: { [`arg_${i}`]: { type: 'string' }, other: { type: 'number' } } },
    },
  }))
  const prepared = prepareRequest({
    model: 'x',
    tools: many,
    messages: [
      { role: 'user', content: '开始' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c0', type: 'function', function: { name: 'tool_0', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c0', content: 'OK' },
    ],
  })
  assert.ok(prepared.delta.includes('"name":"tool_44"'), '不能因为工具多就裁掉后面的工具')
  assert.ok(prepared.delta.includes('"description":"工具 44 的第一行描述"'), '描述只留首行并截短')
  assert.ok(prepared.delta.includes('"parameters":["arg_44","other"]'), '只带参数名提醒')
  assert.ok(!prepared.delta.includes('第二行很长的说明'), '不带完整描述')
  assert.ok(prepared.delta.length < prepared.prompt.length, 'delta 应明显小于首轮完整 prompt')
})

test('多轮对话中只发送最后一条 assistant 之后的新消息，不重复更早的工具结果', () => {
  const prepared = prepareRequest({
    model: 'x',
    tools,
    messages: [
      { role: 'user', content: '开始' },
      { role: 'assistant', content: null, tool_calls: [{ id: 'c1', type: 'function', function: { name: 'Bash', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'OLD_TOOL_RESULT' },
      { role: 'assistant', content: '第一轮完成' },
      { role: 'user', content: '继续' },
    ],
  })
  assert.ok(!prepared.delta.includes('OLD_TOOL_RESULT'), '更早的工具结果已在服务端历史里')
  assert.ok(prepared.delta.includes('继续'))
})

test('本轮新消息超长时保留多条并行工具结果（每条截断），而不是退回只发最后一条', () => {
  const big = 'x'.repeat(120_000)
  const prepared = prepareRequest({
    model: 'x',
    tools,
    messages: [
      { role: 'user', content: '开始' },
      { role: 'assistant', content: null, tool_calls: [
        { id: 'c1', type: 'function', function: { name: 'Bash', arguments: '{}' } },
        { id: 'c2', type: 'function', function: { name: 'Read', arguments: '{}' } },
        { id: 'c3', type: 'function', function: { name: 'Read', arguments: '{}' } },
      ] },
      { role: 'tool', tool_call_id: 'c1', content: `ONE_${big}` },
      { role: 'tool', tool_call_id: 'c2', content: `TWO_${big}` },
      { role: 'tool', tool_call_id: 'c3', content: `THREE_${big}` },
    ],
  })
  assert.ok(prepared.delta.length <= 240_000, `delta 应被压缩到 24 万字符内，实际 ${prepared.delta.length}`)
  for (const marker of ['ONE_', 'TWO_', 'THREE_']) {
    assert.ok(prepared.delta.includes(marker), `压缩后仍应保留 ${marker}`)
  }
})
