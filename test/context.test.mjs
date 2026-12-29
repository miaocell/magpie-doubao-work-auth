import { test } from 'node:test'
import assert from 'node:assert/strict'
import { conversationKey } from '../lib/context.mjs'
import { prepareRequest, upstreamBody } from '../lib/protocol.mjs'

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

test('历史里 system-reminder 的内容变了不影响会话键（#46）', () => {
  const withReminder = (text) => {
    const msgs = history()
    msgs[1] = { role: 'user', content: `问题 0\n<system-reminder>\n${text}\n</system-reminder>` }
    return prepareRequest({ model: 'x', messages: msgs })
  }
  const a = conversationKey(withReminder('今天是 12 月 21 日 10:00').conversation, selected)
  const b = conversationKey(withReminder('今天是 12 月 21 日 10:05，打开了文件 foo.js').conversation, selected)
  assert.equal(a.key, b.key, 'system-reminder 变了不该换会话键（否则每轮都在豆包里新开一个会话）')
})

test('真正的对话内容变了还是会换会话键（剥 reminder 不等于不哈希内容）', () => {
  const msgs = history()
  const changed = [...msgs]
  changed[2] = { role: 'assistant', content: '另一个回答' }
  const a = prepareRequest({ model: 'x', messages: msgs })
  const b = prepareRequest({ model: 'x', messages: changed })
  assert.notEqual(conversationKey(a.conversation, selected).key, conversationKey(b.conversation, selected).key)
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

test('存会话的键 == 下一轮查询的键（跨阶段，这是复用能不能命中的关键）', () => {
  // 这条是回归测试：之前的实现用 slice(0, -1) 算前缀，只在查询时对。
  // 存的时候手里是「本轮消息 + 本轮回复」，切掉末尾 assistant 得到的前缀里
  // 还含本轮的 user；而下一轮查询时前缀往前推了一格，算出来是另一个键，
  // 于是永远不命中。上面那些测试都在同一阶段比较，测不出这个。
  const sel = { key: 'k', modeId: 3, agentMode: 2 }

  // 本轮：一条 user
  const turn1 = [{ role: 'user', content: '问一' }]
  // 本轮结束，手里是 user + assistant（这是「存」的时刻）
  const turn1Done = [...turn1, { role: 'assistant', content: '答一' }]
  // 下一轮：多了新的一条 user（这是「查」的时刻）
  const turn2 = [...turn1Done, { role: 'user', content: '问二' }]

  const storeKey = conversationKey(turn1Done, sel).key
  const queryKey = conversationKey(turn2, sel).key
  assert.equal(storeKey, queryKey, '存的键必须等于下一轮查询的键，否则永远不命中')

  // 再来一轮，确认不是偶然对上
  const turn2Done = [...turn2, { role: 'assistant', content: '答二' }]
  const turn3 = [...turn2Done, { role: 'user', content: '问三' }]
  assert.equal(
    conversationKey(turn2Done, sel).key,
    conversationKey(turn3, sel).key,
    '第二轮同样要成立',
  )

  // 而且不同轮次的键必须不同，否则会把新会话错接到旧会话上
  assert.notEqual(storeKey, conversationKey(turn2Done, sel).key, '不同轮次的键不能相同')
})

test('首轮（只有一条 user）算作冷启动，键为 empty', () => {
  const sel = { key: 'k', modeId: 3, agentMode: 2 }
  assert.equal(conversationKey([{ role: 'user', content: '第一个问题' }], sel).key, 'empty')
})

test('工具调用轮次不影响键对齐', () => {
  // 一轮里有工具调用时，assistant 之后会跟 tool 消息。它们都算「本轮新增」，
  // 不该进前缀——否则同一轮的不同阶段会算出不同的键。
  const sel = { key: 'k', modeId: 3, agentMode: 2 }
  const turn1 = [{ role: 'user', content: '查天气' }]
  const withTool = [
    ...turn1,
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'w', arguments: '{}' } }] },
    { role: 'tool', content: '晴' },
  ]
  const turn2 = [...withTool, { role: 'user', content: '那明天呢' }]
  assert.equal(
    conversationKey(withTool, sel).key,
    conversationKey(turn2, sel).key,
    '工具轮次也要对齐',
  )
})
