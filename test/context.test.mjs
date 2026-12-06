import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { conversationKey, nextConversationKey } from '../lib/context.mjs'
import { prepareRequest, upstreamBody } from '../lib/protocol.mjs'
import { chat, buildUsage } from '../lib/chat.mjs'
import { BASE } from '../lib/session.mjs'

const selected = { key: 'doubao-qwen4-max', modeId: 3, agentMode: 2, level: 4, extraParams: {} }

function history(turns = 3) {
  const msgs = [{ role: 'system', content: '你是助手。' }]
  for (let i = 0; i < turns; i++) {
    msgs.push({ role: 'user', content: `问题 ${i}` })
    msgs.push({ role: 'assistant', content: `回答 ${i}` })
  }
  msgs.push({ role: 'user', content: '最后一个问题' })
  return msgs
}

test('同一段历史得到同一个会话键', () => {
  const a = prepareRequest({ model: 'x', messages: history() })
  const b = prepareRequest({ model: 'x', messages: history() })
  assert.equal(
    conversationKey(a.conversation, selected).key,
    conversationKey(b.conversation, selected).key,
  )
})

test('只改最后一条不影响会话键——那是这一轮要问的，不是历史', () => {
  const base = history()
  const a = prepareRequest({ model: 'x', messages: base })
  const b = prepareRequest({
    model: 'x',
    messages: [...base.slice(0, -1), { role: 'user', content: '换一个问题' }],
  })
  assert.equal(
    conversationKey(a.conversation, selected).key,
    conversationKey(b.conversation, selected).key,
    '前缀没变就该复用同一个会话',
  )
})

test('改历史中段会换会话键', () => {
  const base = history()
  const edited = [...base]
  edited[2] = { role: 'user', content: '被编辑过的问题' }
  const a = prepareRequest({ model: 'x', messages: base })
  const b = prepareRequest({ model: 'x', messages: edited })
  assert.notEqual(
    conversationKey(a.conversation, selected).key,
    conversationKey(b.conversation, selected).key,
    '历史被改了就不能复用旧会话，否则模型看到的是错乱的上下文',
  )
})

test('换模型会换会话键——不同模型的上下文不通用', () => {
  const p = prepareRequest({ model: 'x', messages: history() })
  const a = conversationKey(p.conversation, selected).key
  const b = conversationKey(p.conversation, { ...selected, key: 'glm-5-4' }).key
  assert.notEqual(a, b)
})

test('首轮（没有历史）的键固定为 empty', () => {
  const p = prepareRequest({ model: 'x', messages: [{ role: 'user', content: '你好' }] })
  assert.equal(conversationKey(p.conversation, selected).key, 'empty')
})

test('复用会话时只发这一轮的新内容', () => {
  const p = prepareRequest({ model: 'x', messages: history(10) })

  // 完整 prompt 有全部历史
  const full = upstreamBody({ bot: '1' }, p, selected, [], undefined)
  const fullText = full.messages[0].content_block[0].content.text_block.text

  // 复用模式只发 delta
  const reuse = upstreamBody({ bot: '1' }, p, selected, [], { conversationId: '123', messageIndex: 40 })
  const reuseText = reuse.messages[0].content_block[0].content.text_block.text

  assert.ok(
    reuseText.length < fullText.length / 3,
    `复用文本应显著小于完整文本（实际 ${reuseText.length} vs ${fullText.length}）`,
  )
  assert.match(reuseText, /最后一个问题/, '这一轮的新内容要在')
  assert.doesNotMatch(reuseText, /回答 8/, '早期历史不该再发')
})

test('复用会话带上 conversation_id 且不新建会话', () => {
  const p = prepareRequest({ model: 'x', messages: history() })

  const reuse = upstreamBody({ bot: '1' }, p, selected, [], { conversationId: '98765', messageIndex: 12 })
  assert.equal(reuse.client_meta.conversation_id, '98765')
  assert.equal(reuse.option.need_create_conversation, false)
  assert.equal(reuse.client_meta.last_message_index, 12, '序号要接着上次')

  const fresh = upstreamBody({ bot: '1' }, p, selected, [], undefined)
  assert.equal(fresh.client_meta.conversation_id, '')
  assert.equal(fresh.option.need_create_conversation, true)
  assert.equal(fresh.client_meta.last_message_index, 0)
})

test('复用时分段文本仍带指令头', () => {
  const p = prepareRequest({
    model: 'x',
    messages: history(),
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
  })
  const reuse = upstreamBody({ bot: '1' }, p, selected, [], { conversationId: '1', messageIndex: 2 })
  const text = reuse.messages[0].content_block[0].content.text_block.text
  // 工具约定必须在每次调用时都给，服务端不替我们记这些
  assert.match(text, /工具/, '复用模式也要带工具说明')
})

test('复用会话时不重复发送大段 system instructions，避免上下文按轮暴涨', () => {
  const bigSystem = '系统约束规则。'.repeat(5000)
  const p = prepareRequest({
    model: 'x',
    messages: [
      { role: 'system', content: bigSystem },
      { role: 'user', content: '第一轮问题' },
      { role: 'assistant', content: '第一轮回答' },
      { role: 'user', content: '第二轮短问' },
    ],
  })
  const reuse = upstreamBody({ bot: '1' }, p, selected, [], { conversationId: '1', messageIndex: 2 })
  const text = reuse.messages[0].content_block[0].content.text_block.text
  assert.ok(text.length < 2000, `复用增量不应重发大段 system prompt（实际 ${text.length} 字符）`)
  assert.match(text, /第二轮短问/)
  assert.doesNotMatch(text, /系统约束规则。系统约束规则。/)
})

test('并行工具调用返回多条 tool 结果时，前缀键仍命中且 delta 包含全部 tool 结果', () => {
  const turn1 = prepareRequest({ model: 'x', messages: [{ role: 'user', content: '查两个文件' }] })
  const assistantMsg = {
    role: 'assistant',
    content: '',
    tool_calls: [
      { id: 'c1', type: 'function', function: { name: 'read', arguments: '{"p":"a"}' } },
      { id: 'c2', type: 'function', function: { name: 'read', arguments: '{"p":"b"}' } },
    ],
  }
  const savedKey = nextConversationKey([...turn1.conversation, assistantMsg], selected).key

  const turn2 = prepareRequest({
    model: 'x',
    messages: [
      { role: 'user', content: '查两个文件' },
      { ...assistantMsg, content: null },
      { role: 'tool', tool_call_id: 'c1', content: '文件A内容' },
      { role: 'tool', tool_call_id: 'c2', content: '文件B内容' },
    ],
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object' } } }],
  })
  assert.equal(conversationKey(turn2.conversation, selected).key, savedKey, '多条连续 tool 结果应命中上一轮保存的键')
  const reuse = upstreamBody({ bot: '1' }, turn2, selected, [], { conversationId: '1', messageIndex: 2 })
  const text = reuse.messages[0].content_block[0].content.text_block.text
  assert.match(text, /文件A内容/, 'delta 应包含第一条 tool 结果')
  assert.match(text, /文件B内容/, 'delta 应包含第二条 tool 结果')
})

test('末尾追加多条 user 或 tool+user 提醒（如 dsh 的 system-reminder）时，前缀键仍命中且整批进 delta', () => {
  const turn1 = prepareRequest({
    model: 'x',
    messages: [
      { role: 'user', content: '第一问' },
      { role: 'user', content: '<system-reminder>t1</system-reminder>' },
    ],
  })
  assert.equal(conversationKey(turn1.conversation, selected).key, 'empty', '首轮无 assistant 时应为 empty')

  const a1 = { role: 'assistant', content: '第一答' }
  const savedKey = nextConversationKey([...turn1.conversation, a1], selected).key

  // 场景 1：新轮次追加 2 条 user（正文 + <system-reminder>）
  const turn2 = prepareRequest({
    model: 'x',
    messages: [
      ...turn1.conversation,
      a1,
      { role: 'user', content: '第二问' },
      { role: 'user', content: '<system-reminder>t2</system-reminder>' },
    ],
  })
  assert.equal(conversationKey(turn2.conversation, selected).key, savedKey)
  const body2 = upstreamBody({ bot: '1' }, turn2, selected, [], { conversationId: '1', messageIndex: 2 })
  const text2 = body2.messages[0].content_block[0].content.text_block.text
  assert.match(text2, /第二问/)
  assert.match(text2, /<system-reminder>t2<\/system-reminder>/)

  // 场景 2：tool 结果后追加 user <system-reminder>
  const turn3 = prepareRequest({
    model: 'x',
    messages: [
      ...turn1.conversation,
      a1,
      { role: 'tool', tool_call_id: 'c1', content: '工具输出' },
      { role: 'user', content: '<system-reminder>t3</system-reminder>' },
    ],
  })
  assert.equal(conversationKey(turn3.conversation, selected).key, savedKey)
  const body3 = upstreamBody({ bot: '1' }, turn3, selected, [], { conversationId: '1', messageIndex: 2 })
  const text3 = body3.messages[0].content_block[0].content.text_block.text
  assert.match(text3, /工具输出/)
  assert.match(text3, /<system-reminder>t3<\/system-reminder>/)
})

test('长对话触发 prompt 压缩时，复用会话的 cached_tokens 按实际发送文本扣减而不失真', () => {
  // 模拟真实长会话：prepared.prompt 被压到 15467 字符，本轮新工具输出 ~13000 ASCII 字符（~3250 token），
  // 豆包实报总输入 37343 token。按旧公式 (15467-13000)/15467 只会报 16%，真实命中应 > 85%。
  const prepared = { prompt: 'x'.repeat(15467) }
  const reported = { system_prompt: 4790, messages: 32553, skills: 0, tools: 0 }
  const reusedUsage = buildUsage(prepared, 'ok', reported, { reused: true, sentText: 'a'.repeat(13000) })
  const ratio = reusedUsage.prompt_tokens_details.cached_tokens / reusedUsage.prompt_tokens
  assert.ok(ratio > 0.85 && ratio < 0.95, `压缩场景复用命中率应准确反映真实增量，实际 ${(ratio * 100).toFixed(1)}%`)

  // 新建会话即便触发压缩，也必须如实报 0
  const freshUsage = buildUsage(prepared, 'ok', reported, { reused: false, sentText: 'a'.repeat(13000) })
  assert.equal(freshUsage.prompt_tokens_details.cached_tokens, 0)
})

test('nextConversationKey 与下一轮 conversationKey 完全一致（含首轮和工具调用）', () => {
  const turn1 = prepareRequest({ model: 'x', messages: [{ role: 'user', content: '你好' }] })
  const next1 = nextConversationKey([...turn1.conversation, { role: 'assistant', content: '你好！' }], selected)
  const turn2 = prepareRequest({
    model: 'x',
    messages: [
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好！' },
      { role: 'user', content: '继续' },
    ],
  })
  assert.equal(next1.key, conversationKey(turn2.conversation, selected).key)

  // 工具调用轮次：assistant 带 tool_calls，下一轮末尾是 tool 消息
  const tcMsg = {
    role: 'assistant',
    content: '',
    tool_calls: [{ id: 'c1', type: 'function', function: { name: 'ls', arguments: '{}' } }],
  }
  const nextTc = nextConversationKey([...turn1.conversation, tcMsg], selected)
  const turnTc = prepareRequest({
    model: 'x',
    messages: [
      { role: 'user', content: '你好' },
      { ...tcMsg, content: null },
      { role: 'tool', tool_call_id: 'c1', content: 'ok' },
    ],
  })
  assert.equal(nextTc.key, conversationKey(turnTc.conversation, selected).key)
})

test('端到端多轮对话：连续三轮复用同一会话且返回 cached_tokens > 0，不提前删除会话', async () => {
  const cacheDir = await mkdtemp(join(tmpdir(), 'ctx-e2e-'))
  const prevCache = process.env.DOUBAO_WORK_CACHE
  process.env.DOUBAO_WORK_CACHE = cacheDir
  try {
    const sent = []
    const deletes = []
    let replyIndex = 0
    const replies = ['第一轮回答内容', '第二轮回答内容', '第三轮回答内容']

    const sseFor = (localId, convId, text) => {
      const events = [
        `event: SSE_ACK\ndata: ${JSON.stringify({ ack_client_meta: { local_conversation_id: localId, conversation_id: convId } })}\n\n`,
        `event: STREAM_CHUNK\ndata: ${JSON.stringify({
          message_id: `m-${replyIndex}`,
          patch_op: [
            { patch_object: 1, patch_type: 2, patch_value: { content_block: [{ block_id: 'b1', block_type: 10000, content: { text_block: { text } } }] } },
            { patch_object: 50, patch_value: { ext: { context_window_usage: JSON.stringify({ system_prompt: 4000, messages: 1000 }) } } },
          ],
        })}\n\n`,
        `event: SSE_REPLY_END\ndata: ${JSON.stringify({ end_type: 3 })}\n\n`,
      ].join('')
      return new Response(events, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }

    const fakeSession = {
      uid: 'u-e2e',
      profile: 'p-e2e',
      bot: '999',
      async ready() {},
      async models() {
        return new Map([['doubao-seed', {
          id: 'doubao-seed',
          name: 'Doubao Seed',
          key: 'doubao-seed',
          modeId: 3,
          agentMode: 2,
          itemId: 0,
          levels: { medium: 4 },
          defaultEffort: 'medium',
          extraParams: {},
        }]])
      },
      async exclusive(fn) { return fn() },
      async request(path, body) {
        if (path.includes('batch_del_user_conv')) {
          deletes.push(body)
          const id = body?.uplink_body?.batch_delete_user_conversation_uplink_body?.conversation_id?.[0]
          return Response.json({
            status_code: 0,
            downlink_body: { batch_delete_user_conversation_downlink_body: { result: { [id]: true } } },
          })
        }
        if (path === '/chat/completion') {
          sent.push(body)
          const text = replies[replyIndex++]
          // 模拟服务端：首次建会话返回新 id，复用时返回原 id 且 local_conversation_id 仍为首轮旧值
          const convId = body.client_meta.conversation_id || '90001'
          const ackLocalId = body.option.need_create_conversation ? body.client_meta.local_conversation_id : sent[0].client_meta.local_conversation_id
          return sseFor(ackLocalId, convId, text)
        }
        return Response.json({ status_code: 0, downlink_body: {} })
      },
    }

    const call = async (messages) => {
      const res = await chat(fakeSession, `${BASE}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'doubao-seed', stream: false, messages }),
      })
      assert.equal(res.status, 200)
      return res.json()
    }

    const u1 = { role: 'user', content: '这是第一轮的较长背景问题，包含很多上下文信息用于测试复用。' }
    const r1 = await call([u1])
    assert.equal(sent[0].option.need_create_conversation, true)
    assert.equal(sent[0].client_meta.conversation_id, '')
    assert.equal(sent[0].client_meta.last_message_index, 0)
    assert.equal(r1.usage.prompt_tokens_details.cached_tokens, 0)
    assert.equal(deletes.length, 0, '成功轮次不应立即删除服务端会话')

    const u2 = { role: 'user', content: '第二问' }
    const r2 = await call([u1, { role: 'assistant', content: r1.choices[0].message.content }, u2])
    assert.equal(sent[1].option.need_create_conversation, false, '第二轮应复用会话')
    assert.equal(sent[1].client_meta.conversation_id, '90001')
    assert.equal(sent[1].client_meta.last_message_index, 2)
    assert.ok(r2.usage.prompt_tokens_details.cached_tokens > 0, '第二轮应报告 cached_tokens > 0')
    assert.equal(deletes.length, 0)

    const u3 = { role: 'user', content: '第三问' }
    const r3 = await call([
      u1,
      { role: 'assistant', content: r1.choices[0].message.content },
      u2,
      { role: 'assistant', content: r2.choices[0].message.content },
      u3,
    ])
    assert.equal(sent[2].option.need_create_conversation, false, '第三轮应继续复用同一会话')
    assert.equal(sent[2].client_meta.conversation_id, '90001')
    assert.equal(sent[2].client_meta.last_message_index, 4)
    assert.ok(r3.usage.prompt_tokens_details.cached_tokens > 0, '第三轮应报告 cached_tokens > 0')
    assert.equal(deletes.length, 0)
  } finally {
    if (prevCache === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = prevCache
    await rm(cacheDir, { recursive: true, force: true })
  }
})
