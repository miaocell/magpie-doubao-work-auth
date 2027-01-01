import { test } from 'node:test'
import assert from 'node:assert/strict'
import { prepareRequest, upstreamBody, decodeReply } from '../lib/protocol.mjs'
import { normalizeQuota } from '../lib/quota.mjs'

test('普通对话：历史与系统指令编进提示词', () => {
  const prepared = prepareRequest({
    model: 'auto',
    messages: [
      { role: 'system', content: '你是一个严谨的助手。' },
      { role: 'user', content: '你好' },
      { role: 'assistant', content: '你好，有什么可以帮你？' },
      { role: 'user', content: '继续' },
    ],
  })
  assert.equal(prepared.request.model, 'auto')
  assert.equal(prepared.tools, undefined)
  assert.ok(prepared.prompt.includes('你是一个严谨的助手。'))
  assert.ok(prepared.prompt.includes('"role":"user"'))
})

test('多段 content 数组被拼成文本', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: [{ type: 'text', text: '前' }, { type: 'text', text: '后' }] }],
  })
  assert.ok(prepared.prompt.includes('前后'))
})

test('带工具时提示词里带上协议与工具定义', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: '读文件' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
    tool_choice: 'auto',
  })
  assert.ok(prepared.tools)
  assert.ok(prepared.prompt.includes('工具传输协议'))
  assert.ok(prepared.prompt.includes('read_file'))
})

test('tool_choice=none 时不带工具', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{ type: 'function', function: { name: 'x' } }],
    tool_choice: 'none',
  })
  assert.equal(prepared.tools, undefined)
})

test('上游请求体带齐桌面端需要的字段', () => {
  const session = { bot: '123456' }
  const prepared = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })
  const selected = {
    itemId: 11, key: 'deepseek-v4-1-flash', modeId: 'mode_office', agentMode: 7,
    extraParams: { provider_id: 'deepseek' }, level: 5,
  }
  const body = upstreamBody(session, prepared, selected)
  assert.equal(body.client_meta.bot_id, '123456')
  assert.match(body.client_meta.local_conversation_id, /^local_[a-f0-9]{32}$/)
  assert.equal(body.option.model_config.model_item_key, 'deepseek-v4-1-flash')
  assert.equal(body.option.aggregate_params.provider_id, 'deepseek')
  assert.equal(body.option.conversation_init_ext.reasoning_effort, '5')
  assert.equal(body.messages[0].content_block[0].content.text_block.text, prepared.prompt)
  assert.equal('memory_profile_key' in body.option.model_config, false, '默认档不带切档 key')
})

test('1M 模型在 model_config 里带 memory_profile_key', () => {
  const session = { bot: '123456' }
  const prepared = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }] })
  const selected = {
    itemId: 11, key: 'deepseek-v4-1-flash', modeId: 'mode_office', agentMode: 7,
    extraParams: { provider_id: 'deepseek', memory_profile: '300k_230', total_window_size: '300000' },
    memoryProfileKey: '1m', level: 5,
  }
  const body = upstreamBody(session, prepared, selected)
  assert.equal(body.option.model_config.memory_profile_key, '1m')
  // extra_params 保持服务端形状，与网页版切档时的请求一致
  assert.equal(body.option.model_config.model_extra_params.total_window_size, '300000')
})

test('解析工具回复', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 'read_file', parameters: { type: 'object' } } }],
  })
  const message = decodeReply('{"content":"","tool_calls":[{"name":"read_file","arguments":{"path":"a"}}]}', prepared)
  assert.equal(message.tool_calls.length, 1)
  assert.equal(message.tool_calls[0].function.name, 'read_file')
  assert.equal(JSON.parse(message.tool_calls[0].function.arguments).path, 'a')
})

test('不需要工具时直接返回正文', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 't' } }],
    tool_choice: 'auto',
  })
  const message = decodeReply('就是一段普通回答', prepared)
  assert.equal(message.content, '就是一段普通回答')
  assert.equal(message.tool_calls, undefined)
})

test('工具回复被截断时不作废整轮：能救回的调用照常交出', () => {
  // 模型中途停下，外层 JSON 没闭合（issue #4）。前面完整的调用仍然可用
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [
      { type: 'function', function: { name: 'shell', parameters: { type: 'object' } } },
      { type: 'function', function: { name: 'submit', parameters: { type: 'object' } } },
    ],
    tool_choice: 'auto',
  })
  const message = decodeReply('{"content":"ok","tool_calls":[{"name":"shell","arguments":{"command":"ls"}},{"name":"submit","arguments":{"r":"没写完', prepared)
  assert.equal(message.tool_calls.length, 1)
  assert.equal(message.tool_calls[0].function.name, 'shell')
  assert.equal(message.content, 'ok')
})

test('工具回复截断且救不回调用时，当普通回复返回而不是 502', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 'submit', parameters: { type: 'object' } } }],
    tool_choice: 'auto',
  })
  const message = decodeReply('{"content":"我要提交报告","tool_calls":[{"name":"submit","arguments":{"report":"第一段很长…综合判断抓', prepared)
  // 半截 JSON 不要原样丢给客户端，只还内容
  assert.equal(message.content, '我要提交报告')
  assert.equal(message.tool_calls, undefined)
})

test('required 下截断仍报错，因为客户端要的是确定的调用', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 'submit', parameters: { type: 'object' } } }],
    tool_choice: 'required',
  })
  assert.throws(
    () => decodeReply('{"content":"","tool_calls":[{"name":"submit","arguments":{"r":"没写完', prepared),
    (error) => error.code === 'invalid_tool_response',
  )
})

test('tool_choice=required 但没返回调用时报错', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [{ type: 'function', function: { name: 't' } }],
    tool_choice: 'required',
  })
  assert.throws(() => decodeReply('普通回答', prepared), /工具调用/)
})

test('未声明或缺失 name 的工具调用被丢弃，不中断整轮（issue #27）', () => {
  // 工具调用靠 prompt 模拟，多轮之后模型偶尔会吐出 name 缺失或拼错的调用。
  // 那是模型跑偏而不是协议错误——丢掉坏的、保留好的，比让用户整轮失败好。
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    tools: [
      { type: 'function', function: { name: 't' } },
      { type: 'function', function: { name: 'u' } },
    ],
  })

  // 一好一坏：坏的那个丢掉，好的照常返回
  const mixed = decodeReply(
    '{"content":"","tool_calls":[{"name":"t","arguments":{"a":1}},{"name":"evil","arguments":{}}]}',
    prepared,
  )
  assert.equal(mixed.tool_calls.length, 1)
  assert.equal(mixed.tool_calls[0].function.name, 't')

  // name 缺失：整条丢掉，退回正文
  const missing = decodeReply('{"content":"我不确定该调什么","tool_calls":[{"arguments":{}}]}', prepared)
  assert.equal(missing.tool_calls, undefined, 'name 缺失时不该产出 tool_calls')
  assert.equal(missing.content, '我不确定该调什么')

  // name 是 null 也一样
  const nullName = decodeReply('{"content":"","tool_calls":[{"name":null,"arguments":{}}]}', prepared)
  assert.equal(nullName.tool_calls, undefined)
})

test('json_object 校验', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: 'x' }],
    response_format: { type: 'json_object' },
  })
  assert.deepEqual(decodeReply('{"a":1}', prepared).content, '{"a":1}')
  assert.throws(() => decodeReply('不是json', prepared), /合法 JSON/)
  assert.throws(() => decodeReply('[1,2]', prepared), /JSON 对象/)
})

test('额度：多额度池与到期字段', () => {
  const overview = { current_subscription: { display: { short_name: 'Pro' }, end_time: 1799999999 } }
  const summary = {
    window_limit_section: {
      usage_exhausted: false,
      window_limit_groups: [{
        feature_group_name: '豆包工作',
        window_limits: [{ used_percent: 42, used_amount: 420, total_amount: 1000, end_time: 1800000000 }],
      }],
    },
    incentive_quota_section: {
      usage_exhausted: true,
      window_limit_groups: [{
        feature_group_name: '新人赠送',
        window_limits: [{ used_percent: 100, used_amount: 50, total_amount: 50, end_time: 1801000000 }],
      }],
    },
  }
  const quota = normalizeQuota(overview, summary, '小明')
  assert.equal(quota.plan, 'Pro')
  assert.equal(quota.windows.length, 2)
  const [sub, gift] = quota.windows
  assert.equal(sub.amount, 420)
  assert.equal(sub.limit, 1000)
  assert.equal(sub.unit, '积分')
  assert.ok(sub.resetsAt)
  assert.equal(gift.aside, true, '另一池还有余量时，耗尽的池应标记 aside')
  assert.ok(gift.runsOutAt)
  assert.equal(gift.runsOut, 0)
})

test('额度接口什么都没给时不编造数值', () => {
  const quota = normalizeQuota({}, {}, 'u')
  assert.deepEqual(quota.windows, [])
  assert.equal(quota.plan, '豆包工作')
})

test('30 天赠送订阅要在套餐名上标出来', () => {
  // 以前完全不读 is_membership_gift，有赠送的用户看着像没订阅。
  const overview = {
    is_membership_gift: true,
    current_subscription: { display: { short_name: '免费体验' }, end_time: 1797219471986 },
  }
  assert.equal(normalizeQuota(overview, {}, 'u').plan, '免费体验（赠送）')
  const plain = { is_membership_gift: false, current_subscription: { display: { short_name: '免费体验' } } }
  assert.equal(normalizeQuota(plain, {}, 'u').plan, '免费体验')
})

test('有总量时显示「已用 / 上限」，不被 used_percent 抢走', () => {
  // 赠送套餐恒返回 used_percent: 0 且同时给 total/used，旧代码只看百分比，
  // 界面上只剩「近 7 天 0」，看不到 500 的上限。
  const summary = {
    window_limit_section: {
      window_limit_groups: [{
        feature_group_name: '个人订阅',
        window_limits: [{ total_amount: '500', used_amount: '0', used_percent: 0, end_time: 0 }],
      }],
    },
  }
  const [w] = normalizeQuota({}, summary, 'u').windows
  assert.equal(w.amount, 0)
  assert.equal(w.limit, 500)
  assert.match(w.display, /0 \/ 500/)
})

test('活动赠送卡做成额度窗口', () => {
  // 免费体验账号的额度常常只存在于 marketing/card/list 里，不读就显示「暂无额度」。
  const cards = {
    data: {
      cards: [{
        card_key: 'quota_reset_card',
        source_display_text: '活动赠送',
        expire_time: new Date(Date.now() + 86400_000).toISOString(),
        track_params: { card_balance: 1, valid_days: 30 },
        usable_on_current_device: true,
      }],
    },
  }
  const [w] = normalizeQuota({}, {}, 'u', null, cards).windows
  assert.match(w.name, /活动赠送/)
  assert.equal(w.amount, 1)
  assert.match(w.display, /剩 1 次/)
  assert.ok(w.runsOutAt)
})

test('签到状态做成额度窗口：未签时提示去客户端', () => {
  const quota = normalizeQuota({}, {}, 'u', { found: true, claimed: false, points: 200, streak: 2 })
  const signin = quota.windows.find((w) => w.name.startsWith('每日签到'))
  assert.ok(signin, '额度卡片应含签到窗口')
  assert.match(signin.name, /今日未签/)
  assert.match(signin.name, /可领 200 额度/)
  assert.equal(signin.usedNote, '请去豆包电脑版签')
  assert.equal(signin.streak, 2)
  assert.equal(signin.credit, 200)
})

test('已签到时显示连续天数', () => {
  const quota = normalizeQuota({}, {}, 'u', { found: true, claimed: true, points: 200, streak: 7 })
  const signin = quota.windows.find((w) => w.name.startsWith('每日签到'))
  assert.match(signin.name, /今日已签/)
  assert.match(signin.name, /连续 7 天/)
  assert.equal(signin.usedNote, '已领取')
})

test('没有签到活动时不显示签到窗口', () => {
  assert.deepEqual(normalizeQuota({}, {}, 'u', { found: false }).windows, [])
  assert.deepEqual(normalizeQuota({}, {}, 'u', undefined).windows, [])
})

test('签到字段缺失时窗口仍可用，不出现 undefined', () => {
  const quota = normalizeQuota({}, {}, 'u', { found: true, claimed: false })
  const signin = quota.windows[0]
  assert.equal(signin.name, '每日签到（今日未签）')
  assert.equal(signin.credit, undefined)
  assert.equal(signin.streak, undefined)
})

test('推理档位传数字时归一化成名字，不静默丢弃', () => {
  // 少数客户端按 3/4/5… 传档位，直接丢掉会让用户以为档位设置没生效
  const numeric = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 3 })
  assert.equal(numeric.request.reasoning_effort, 'low')

  const high = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 5 })
  assert.equal(high.request.reasoning_effort, 'high')

  // 名字照常透传
  const named = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'max' })
  assert.equal(named.request.reasoning_effort, 'max')

  // 认不出的值当作没给，交给模型的默认档位
  const unknown = prepareRequest({ model: 'm', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 99 })
  assert.equal(unknown.request.reasoning_effort, undefined)
})

test('赠送额度用满但 usage_exhausted 仍为 false 时，也要标 aside（issue #20）', () => {
  // 实测有的账号活动赠送额度已经 1600/1600（已用 100%），
  // 但服务端返回 usage_exhausted: false。只看标志会让 magpie 拿满格的
  // 赠送池当总体进度，界面显示「几乎用尽」，而订阅额度其实还剩八成。
  const summary = {
    window_limit_section: {
      usage_exhausted: false,
      window_limit_groups: [{
        feature_group_name: '订阅额度',
        window_limits: [{ used_amount: 293, total_amount: 2142, used_percent: 13 }],
      }],
    },
    incentive_quota_section: {
      usage_exhausted: false, // 服务端没置 true
      window_limit_groups: [{
        feature_group_name: '活动赠送额度',
        window_limits: [{ used_amount: 1600, total_amount: 1600, used_percent: 100 }],
      }],
    },
  }
  const quota = normalizeQuota({}, summary, 'u')
  const gift = quota.windows.find((w) => w.name.includes('活动赠送'))
  const sub = quota.windows.find((w) => w.name.includes('订阅额度'))
  assert.equal(gift.aside, true, '用满的赠送池应标 aside，不参与总体判断')
  assert.equal(sub.aside, false, '还有余量的订阅池不该标 aside')
})

test('两个池都满时不标 aside（账号确实没额度了）', () => {
  const summary = {
    window_limit_section: {
      usage_exhausted: true,
      window_limit_groups: [{ feature_group_name: '订阅额度', window_limits: [{ used_amount: 100, total_amount: 100, used_percent: 100 }] }],
    },
    incentive_quota_section: {
      usage_exhausted: true,
      window_limit_groups: [{ feature_group_name: '活动赠送额度', window_limits: [{ used_amount: 50, total_amount: 50, used_percent: 100 }] }],
    },
  }
  const quota = normalizeQuota({}, summary, 'u')
  for (const w of quota.windows) assert.equal(w.aside, false, `${w.name} 不该标 aside`)
})

test('签到窗口只报状态，不代签：已签说已签，未签让用户自己去', () => {
  // 需求：能查今天签没签就够了。已签就如实说「今天已签到」，
  // 没签就提示用户去客户端自己签——插件不替他发那个请求。
  const done = normalizeQuota({}, {}, 'u', { found: true, claimed: true, points: 200, streak: 3 })
  const a = done.windows.find((w) => w.name.startsWith('每日签到'))
  assert.match(a.name, /今日已签/)
  assert.equal(a.usedNote, '已领取', '已签时说已领取，不要说“请去”')

  const todo = normalizeQuota({}, {}, 'u', { found: true, claimed: false, points: 200 })
  const b = todo.windows.find((w) => w.name.startsWith('每日签到'))
  assert.match(b.name, /今日未签/)
  assert.equal(b.usedNote, '请去豆包电脑版签', '未签时让用户自己去签')
  assert.doesNotMatch(b.usedNote, /已领/, '不能谎报已领')
})

test('只发图片不配文字时，补一句默认指令（text_block 不能为空）', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{
      role: 'user',
      content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }],
    }],
  })
  assert.equal(prepared.prompt, '', '原始 prompt 确实是空的')
  assert.equal(prepared.images.length, 1, '图片收集到了')

  const body = upstreamBody(
    { bot: '1' },
    prepared,
    { key: 'k', modeId: 3, agentMode: 2, level: 5, extraParams: {} },
    [],
    undefined,
  )
  const textBlock = body.messages[0].content_block.find((b) => b.block_type === 10000)
  const text = textBlock?.content?.text_block?.text
  assert.ok(text && text.length > 0, 'text_block 不能为空，要补默认指令')
  assert.match(text, /图片/, '补的内容应该跟图片有关')
})

test('有文字时不补默认指令', () => {
  const prepared = prepareRequest({
    model: 'm',
    messages: [{
      role: 'user',
      content: [
        { type: 'text', text: '这个按钮怎么改' },
        { type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } },
      ],
    }],
  })
  const body = upstreamBody(
    { bot: '1' }, prepared,
    { key: 'k', modeId: 3, agentMode: 2, level: 5, extraParams: {} },
    [], undefined,
  )
  const text = body.messages[0].content_block.find((b) => b.block_type === 10000)?.content?.text_block?.text
  assert.equal(text, '这个按钮怎么改', '有文字时不该被替换')
})

// ── 长对话压缩档与复用会话 delta 对齐（#51）────────────────────────────────

import { buildUsage } from '../lib/chat.mjs'

function longRequest() {
  const bigSys = 'S'.repeat(90_000)
  const bigTools = Array.from({ length: 35 }, (_, i) => ({
    type: 'function',
    function: {
      name: `tool_${i}`,
      description: 'D'.repeat(1000),
      parameters: { type: 'object', properties: { a: { type: 'string', description: 'P'.repeat(500) } } },
    },
  }))
  const bigHist = Array.from({ length: 20 }, (_, i) => ({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: 'H'.repeat(15000),
  }))
  return {
    model: 'x',
    messages: [{ role: 'system', content: bigSys }, ...bigHist, { role: 'user', content: 'continue' }],
    tools: bigTools,
  }
}

test('压缩后的复用 delta 不比 prompt 大，也不再重发完整的 instructions（#51）', () => {
  const prepared = prepareRequest(longRequest())
  assert.ok(prepared.promptTruncated, '这组输入应当触发压缩')
  assert.ok(
    prepared.delta.length < prepared.prompt.length,
    `delta ${prepared.delta.length} 应小于 prompt ${prepared.prompt.length}`,
  )
  assert.ok(!prepared.delta.includes('S'.repeat(4001)), 'instructions 应按压缩档裁到 4000 字符以内')
})

test('cacheDetail 用压缩后的同一口径算命中：复用轮次不该恒报 cached_tokens 0（#51）', () => {
  const prepared = prepareRequest(longRequest())
  const usage = buildUsage(prepared, 'ok', { system_prompt: 10000, messages: 130000, skills: 0, tools: 3154 }, prepared.delta.length)
  assert.ok(usage.prompt_tokens_details?.cached_tokens > 0, `应算出缓存命中：${JSON.stringify(usage.prompt_tokens_details)}`)
})

test('复用会话的 delta 也带上工具名，避免模型沿用带前缀或拼错的工具名', () => {
  const tools = [
    { type: 'function', function: { name: 'exec_command', description: '运行命令', parameters: { type: 'object', properties: { cmd: { type: 'string' } }, required: ['cmd'] } } },
    { type: 'function', function: { name: 'collaboration.spawn', description: 'x'.repeat(5000), parameters: { type: 'object', properties: { a: { type: 'string' } } } } },
  ]
  const prepared = prepareRequest({
    model: 'm',
    messages: [{ role: 'user', content: '列目录' }],
    tools,
    tool_choice: 'auto',
  })
  assert.ok(prepared.delta.includes('exec_command'), 'delta 里要有核心工具')
  assert.ok(prepared.delta.includes('collaboration.spawn'), '所有工具名都要留在 delta 里')
  assert.ok(prepared.delta.length < 4000, `delta 工具区应受预算约束，实际 ${prepared.delta.length}`)
})

test('声明的工具名带 functions. 前缀时也能匹配归一化后的调用', async () => {
  const { decodeReply } = await import('../lib/protocol.mjs')
  const prepared = {
    tools: [{ type: 'function', function: { name: 'functions.exec_command' } }],
    toolChoice: 'auto', parallel: true, structured: false,
  }
  const msg = decodeReply('{"content":"ok","tool_calls":[{"name":"exec_command","arguments":{"cmd":"ls"}}]}', prepared)
  assert.equal(msg.tool_calls[0].function.name, 'exec_command')
})
