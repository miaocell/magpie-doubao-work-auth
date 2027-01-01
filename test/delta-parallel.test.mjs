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
