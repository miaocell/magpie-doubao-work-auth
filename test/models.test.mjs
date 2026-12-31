import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseModels, fallbackModels, selectModel, magpieModels, readRate, markFellBack, _internal } from '../lib/models.mjs'

/** 造一份和网页 SSR 同形的 modeSelectData */
function menu(models, { modeId = '3', agentMode = 1, defMode = 'office' } = {}) {
  return {
    data: {
      modeSelectData: {
        menuConfV2: {
          mode_list: {
            item_list: [
              {
                mode_id: '1',
                agent_mode: 2,
                default_conversation_mode: 'chat',
                model_list: { item_list: [
                  { item_id: 0, model_item_key: '0', name: '快速', conversation_mode_list: ['chat'] },
                ] },
              },
              {
                mode_id: modeId,
                agent_mode: agentMode,
                default_conversation_mode: defMode,
                model_list: { item_list: models },
              },
            ],
          },
        },
      },
    },
  }
}

const model = (key, name, extra = {}) => ({
  item_id: extra.itemId ?? 10001,
  model_item_key: key,
  name,
  agent_mode: extra.agentMode ?? 1,
  conversation_mode_list: extra.modes ?? ['office', 'creation'],
  model_extra_params: { total_window_size: String(extra.context ?? 300000), memory_profile: '300k_230' },
  // 在线菜单下发的上下文档位；不传就是没有这个字段（多数账号的 SSR 是这样）。
  // 两种写法都支持：lengthKeys 给 key 列表，context1m 给布尔（PR #35 的测试用）。
  ...(extra.lengthKeys || extra.context1m !== undefined ? {
    context_length_config: {
      default_key: '256k',
      option_list: (extra.lengthKeys ?? (extra.context1m ? ['256k', '300k', '1m'] : ['256k', '300k']))
        .map((key) => ({ key, name: key.toUpperCase() })),
    },
  } : {}),
  reasoning_effort_config: {
    default_level: extra.defaultLevel ?? 5,
    option_list: (extra.levels ?? [3, 4, 5]).map((level) => ({ level, name: String(level) })),
  },
  ...(extra.needUpgrade ? { subscribe_config: { need_upgrade: true } } : {}),
})

test('解析 office 模式的多模型菜单', () => {
  const catalog = parseModels(menu([
    model('9', '自动', { levels: [3, 8, 5], defaultLevel: 8, context: 256000 }),
    model('person-deepseek-v4-1-flash-261017', 'DeepSeek V4.1 Flash'),
    model('person-kimi-k3-1-pro-261111', 'Kimi K3.1 Pro'),
    model('person-glm-5-3-261111', 'GLM 5.3', { levels: [3, 5, 7] }),
    model('5', '豆包 2.1 Pro', { needUpgrade: true }),
  ]))
  assert.ok(catalog)
  assert.equal(catalog.size, 4, '需升级的应被跳过')
  assert.ok(catalog.has('auto'))
  assert.ok(catalog.has('deepseek-v4-1-flash'))
  assert.ok(catalog.has('kimi-k3-1-pro'))
  assert.ok(catalog.has('glm-5-3'))
  assert.ok(!catalog.has('pro'), 'need_upgrade 的模型不应出现')

  const glm = catalog.get('glm-5-3')
  assert.equal(glm.key, 'person-glm-5-3-261111')
  assert.deepEqual(glm.levels, { low: 3, high: 5, max: 7 })
  assert.equal(glm.context, 1000000)
  assert.equal(glm.modeId, '3')
  assert.equal(glm.agentMode, 1)
  // DeepSeek 已开放 1M 档：上游菜单仍给 300000，插件按 1M 声明并带切档 key。
  const deepseek = catalog.get('deepseek-v4-1-flash')
  assert.equal(deepseek.context, 1000000)
  assert.equal(deepseek.memoryProfileKey, '1m')
  assert.equal(deepseek.extraParams.total_window_size, '300000')
})

test('离线兜底：已知支持 1M 的模型都扩到 1M，未支持的不动', () => {
  const catalog = parseModels(menu([
    model('person-glm-5-4', 'GLM 5.4'),
    model('person-kimi-k3-1-pro-261111', 'Kimi K3.1 Pro'),
    model('person-kimi-k3-261111', 'Kimi K3'),
    model('person-mimo-v2-6-flash', 'MiMo V2.6 Flash'),
    model('person-qwen4-max', 'Qwen 4 Max'),
    model('person-mimo-v2-6-pro', 'MiMo V2.6 Pro'),
    model('person-qwen3-8-max', 'Qwen 3.8 Max'),
  ]))
  for (const id of ['glm-5-4', 'kimi-k3-1-pro', 'kimi-k3', 'mimo-v2-6-flash', 'qwen4-max']) {
    assert.equal(catalog.get(id).context, 1000000, `${id} 应到 1M`)
    assert.equal(catalog.get(id).memoryProfileKey, '1m', `${id} 应带切档 key`)
  }
  for (const id of ['mimo-v2-6-pro', 'qwen3-8-max']) {
    assert.equal(catalog.get(id).context, 300000, `${id} 保持 300K`)
    assert.equal(catalog.get(id).memoryProfileKey, undefined, `${id} 不应带切档 key`)
  }
})

test('在线 context_length_config 优先于已知模型表', () => {
  // 在线明确给了 1m：即使模型不在已知表里也扩到 1M
  const added = parseModels(menu([model('person-new-model-261201', 'New Model', { context1m: true })]))
  assert.equal(added.get('new-model').context, 1000000)
  assert.equal(added.get('new-model').memoryProfileKey, '1m')

  // 在线明确没给 1m：即使模型名在已知表里也不切 1M
  const removed = parseModels(menu([model('person-glm-5-4', 'GLM 5.4', { context1m: false })]))
  assert.equal(removed.get('glm-5-4').context, 300000)
  assert.equal(removed.get('glm-5-4').memoryProfileKey, undefined)
})

test('1M 上下文：已知模型声明扩到 1M，并带切档 key', () => {
  const catalog = parseModels(menu([
    model('person-deepseek-v4-1-flash-261017', 'DeepSeek V4.1 Flash'),
    model('person-deepseek-v4-pro-ga-260813', 'DeepSeek V4 Pro'),
    model('person-glm-5-3-261111', 'GLM 5.3'),
    model('seed-lite-7b', '豆包 2.1 Lite'),
  ]))
  const flash = catalog.get('deepseek-v4-1-flash')
  assert.equal(flash.context, 1000000)
  assert.equal(flash.memoryProfileKey, '1m')
  // extra_params 保持服务端下发的形状，切档只靠 model_config.memory_profile_key
  assert.equal(flash.extraParams.total_window_size, '300000')
  assert.equal(flash.extraParams.memory_profile, '300k_230')
  assert.equal(catalog.get('deepseek-v4-pro-ga').context, 1000000)
  assert.equal(catalog.get('deepseek-v4-pro-ga').memoryProfileKey, '1m')
  // GLM 5.3 也在 1M 名单里（PR #35 实测）
  assert.equal(catalog.get('glm-5-3').context, 1000000)
  assert.equal(catalog.get('glm-5-3').memoryProfileKey, '1m')
  // 不在 1M 名单里的模型不动
  const lite = catalog.get('seed-lite-7b')
  assert.equal(lite.context, 300000)
  assert.equal(lite.memoryProfileKey, undefined)
})

test('在线上下文档位优先于已知模型表', () => {
  // 在线给了 1m：不在已知表里的模型也扩到 1M
  const given = parseModels(menu([
    model('person-new-model-x', 'New Model X', { lengthKeys: ['256k', '300k', '1m'] }),
  ]))
  assert.equal(given.get('new-model-x').context, 1000000)
  assert.equal(given.get('new-model-x').memoryProfileKey, '1m')

  // 在线只给到 300k：即使模型在已知表里也不切 1M
  const no1m = parseModels(menu([
    model('person-deepseek-v4-1-flash-261017', 'DeepSeek V4.1 Flash', { lengthKeys: ['256k', '300k'] }),
  ]))
  assert.equal(no1m.get('deepseek-v4-1-flash').context, 300000)
  assert.equal(no1m.get('deepseek-v4-1-flash').memoryProfileKey, undefined)
})

test('没有 office 模式时返回 null，交给基线兜底', () => {
  const payload = menu([model('0', '快速', { modes: ['chat'] })], { defMode: 'chat' })
  assert.equal(parseModels(payload), null)
})

test('格式完全不对时也不抛错', () => {
  assert.equal(parseModels({ data: { entry_list: [] } }), null)
  assert.equal(parseModels({}), null)
  assert.equal(parseModels(null), null)
})

test('只保留含 office 的模型', () => {
  const catalog = parseModels(menu([
    model('person-a', 'A', { modes: ['chat'] }),
    model('person-b', 'B', { modes: ['office'] }),
  ]))
  assert.equal(catalog.size, 1)
  assert.ok(catalog.has('b'))
})

test('基线菜单可用，且与账号截图里的模型一致', () => {
  const catalog = fallbackModels()
  const names = [...catalog.values()].map((m) => m.name)
  for (const expected of ['自动', '豆包 2.1 Lite', 'DeepSeek V4.1 Flash', 'Kimi K3.1 Pro', 'Kimi K3', 'GLM 5.3', 'GLM 5.3 Flash', 'DeepSeek V4 Pro']) {
    assert.ok(names.includes(expected), `基线里应有 ${expected}`)
  }
  assert.ok(!names.includes('豆包 2.1 Pro'), 'need_upgrade 的模型不进基线')
  const deepseek = catalog.get('deepseek-v4-1-flash')
  assert.equal(deepseek.key, 'person-deepseek-v4-1-flash-261017')
  assert.equal(deepseek.extraParams.memory_profile, '300k_230')
  // 一批模型已开放 1M：基线里也按 1M 声明，并带切档 key
  assert.equal(deepseek.context, 1000000)
  assert.equal(deepseek.memoryProfileKey, '1m')
  assert.equal(catalog.get('deepseek-v4-pro-ga').context, 1000000)
  assert.equal(catalog.get('deepseek-v4-pro-ga').memoryProfileKey, '1m')
  assert.equal(catalog.get('glm-5-3').context, 1000000)
  assert.equal(catalog.get('glm-5-3').memoryProfileKey, '1m')
})

test('selectModel 校验模型和推理强度', () => {
  const catalog = fallbackModels()
  assert.equal(selectModel(catalog, { model: 'auto' }).effort, 'auto')
  assert.equal(selectModel(catalog, { model: 'glm-5-3', reasoning_effort: 'max' }).level, 7)
  assert.throws(() => selectModel(catalog, { model: 'nope' }), (e) => e.status === 404)
  assert.throws(
    () => selectModel(catalog, { model: 'glm-5-3', reasoning_effort: 'xhigh' }),
    (e) => e.status === 400,
  )
})

test('magpieModels 输出符合 magpie 的 Model 形状', () => {
  const models = magpieModels(fallbackModels())
  const m = models['kimi-k3']
  assert.equal(m.providerID, 'doubao')
  assert.equal(m.api.npm, '@ai-sdk/openai-compatible')
  assert.equal(m.capabilities.toolcall, true)
  assert.equal(m.capabilities.reasoning, true)
  assert.equal(m.limit.context, 1000000)
  assert.deepEqual(Object.keys(m.variants), ['low', 'medium', 'high', 'xhigh', 'max'])
  // 1M 档的模型在 magpie 侧才敢收长会话
  assert.equal(models['deepseek-v4-1-flash'].limit.context, 1000000)
  assert.equal(models['deepseek-v4-pro-ga'].limit.context, 1000000)
})

test('没有语义的数字键用别名，而不是 doubao-9', () => {
  assert.equal(_internal.slugify('自动', '9'), 'auto')
  assert.equal(_internal.slugify('专家', '3'), 'expert')
  assert.equal(_internal.slugify('快速', '0'), 'fast')
})

test('倍率从 tag_list 解析：纯倍率与限时优惠', () => {
  assert.deepEqual(readRate([{ text: '1.44x', type: 2 }]), { rate: 1.44, free: false, text: '1.44x' })
  assert.equal(readRate([{ text: '限时优惠 0.01x', type: 6 }]).rate, 0.01)
  assert.equal(readRate([{ text: '0.80x', type: 2 }]).rate, 0.8)
})

test('倍率文案变体都能读出来', () => {
  // 倍率在服务端只是标签文案，没有独立字段。文案格式变了不能把倍率丢掉。
  const cases = [
    ['新上线 0.47x', 0.47],
    ['0.80x 起', 0.8],
    ['0.47X', 0.47],
    ['0.47×', 0.47],
    ['0.47 倍', 0.47],
    ['０.４７ｘ', 0.47],
  ]
  for (const [text, want] of cases) {
    assert.equal(readRate([{ text, type: 6 }]).rate, want, text)
  }
})

test('读不出倍率时返回 undefined，不编一个数出来', () => {
  assert.equal(readRate([{ text: '升级', type: 6 }]).rate, undefined)
  assert.equal(readRate([]).rate, undefined)
  assert.equal(readRate(undefined).rate, undefined)
})

test('免费标签识别为不计费，而不是 0 倍率', () => {
  const rate = readRate([{ text: '小额免费', type: 6 }])
  assert.equal(rate.free, true)
  assert.equal(rate.rate, undefined)
})

test('没有标签或标签无倍率时留空', () => {
  assert.deepEqual(readRate([]), { text: '' })
  assert.deepEqual(readRate(undefined), { text: '' })
  assert.deepEqual(readRate([{ text: '新上线', type: 1 }]), { text: '' })
})

test('基线模型的倍率与截图一致', () => {
  const catalog = fallbackModels()
  const expected = {
    'kimi-k3-1-pro-highspeed': 1.44,
    'kimi-k3': 1.48,
    'glm-5-3': 0.8,
    'glm-5-3-flash': 0.08,
    'deepseek-v4-pro-ga': 0.46,
    'kimi-k3-1-pro': 0.95,
    'deepseek-v4-1-flash': 0.01,
  }
  for (const [id, rate] of Object.entries(expected)) {
    assert.equal(catalog.get(id).rate, rate, `${id} 的倍率应是 ${rate}`)
  }
  assert.equal(catalog.get('auto').free, true, '自动应标为免费')
})

test('倍率写进 rate 字段，名字保持干净', () => {
  const models = magpieModels(fallbackModels())
  // 名字只放模型本名，界面用 rate 渲染成徽章，不再把倍率拼进字符串
  assert.equal(models['glm-5-3'].name, 'GLM 5.3')
  assert.equal(models['auto'].name, '自动')
  // magpie 的自定义字段：一次请求消耗的倍数
  assert.equal(models['glm-5-3'].rate, 0.8)
  assert.equal(models['deepseek-v4-1-flash'].rate, 0.01)
  assert.equal(models['kimi-k3'].rate, 1.48)
  // 免费档用 0 表示不计费
  assert.equal(models['auto'].rate, 0)
  // 上下文用真实值，界面自己渲染成 256K / 300K / 1M
  assert.equal(models['glm-5-3'].limit.context, 1000000)
  assert.equal(models['auto'].limit.context, 256000)
  // 豆包按订阅额度扣费，没有每百万 token 的单价可填
  assert.deepEqual(models["glm-5-3"].cost, { input: 0, output: 0, cache: { read: 0, write: 0 } })
})

test('图片输入标成支持，且是「明确说过」而不是默认', () => {
  // magpie 的 host.js 里：
  //   image     = !!capabilities.input.image
  //   imageSaid = typeof capabilities.input.image === "boolean"
  // 两者都为真才会往下游 agent 写 vision / modalities。
  // 之前 input.image 是 false，用户那边连选图入口都没有。
  const catalog = fallbackModels()
  const models = magpieModels(catalog)
  const first = Object.values(models)[0]

  assert.equal(first.capabilities.input.image, true, '图片输入要标 true')
  assert.equal(
    typeof first.capabilities.input.image,
    'boolean',
    '必须是布尔字面量，缺省会被当成「没说」',
  )
  // OpenCode v1 的旧字段，新版已弃用，但留着不碍事
  assert.equal(first.capabilities.attachment, true)
  // 其他模态照旧不支持
  assert.equal(first.capabilities.input.audio, false)
  assert.equal(first.capabilities.input.video, false)
  assert.equal(first.capabilities.input.pdf, false)
})

test('模型 id 不随上游 key 的写法变化', () => {
  // 上游 key 的写法不固定：person-qwen4-max 和 person-qwen3-8-max 一个不带连字符、
  // 一个带；person-glm-5-4 和 person-deepseek-v4-1-flash-261017 一个有日期后缀。
  // 之前 slugify 直接照抄 key，上游一改写法 id 就跟着变，用户模型列表里
  // 就多出一份「新模型」——其实是同一个，还没有倍率，也查不出原因。
  const slugify = _internal.slugify

  // 同一个模型的几种历史写法，必须都落到同一个 id
  const same = [
    ['person-qwen4-max', 'qwen4-max'],
    ['person-qwen-4-max-261111', 'qwen4-max'],
    ['person-qwen4-max-261111', 'qwen4-max'],
  ]
  for (const [key, want] of same) {
    assert.equal(slugify('Qwen 4 Max', key), want, `${key} 应得到 ${want}`)
  }

  // 点号 / 连字符两种版本也要一致
  assert.equal(_internal.slugify('GLM 5.4', 'person-glm-5.4'), 'glm-5-4')
  assert.equal(_internal.slugify('GLM 5.4', 'person-glm-5-4'), 'glm-5-4')
  assert.equal(_internal.slugify('x', 'person-deepseek-v4.1-flash'), 'deepseek-v4-1-flash')
  assert.equal(_internal.slugify('x', 'person-deepseek-v4-1-flash-261017'), 'deepseek-v4-1-flash')

  // 日期后缀不影响 id
  assert.equal(_internal.slugify('x', 'person-glm-5-4-261211'), 'glm-5-4')

  // 表里没有的新模型走兜底，第一次出现是什么就是什么
  assert.equal(_internal.slugify('x', 'person-new-model-x'), 'new-model-x')
})

test('退回基础列表时带上 magpie 认的记号与原因（#37）', () => {
  const models = { 'doubao-auto': { name: '自动' } }
  const out = markFellBack(models, '豆包工作的模型列表没取到：ECONNREFUSED')
  assert.equal(out, models, '还是原来那个对象，不要换新的')
  assert.equal(out[Symbol.for('magpie.fellBack')], true)
  assert.equal(out[Symbol.for('magpie.fellBackWhy')], '豆包工作的模型列表没取到：ECONNREFUSED')
  // 记号不可枚举，不能把模型表本身弄脏
  assert.deepEqual(Object.keys(out), ['doubao-auto'])

  // 没有原因时不乱给
  const plain = markFellBack({ a: 1 }, '')
  assert.equal(plain[Symbol.for('magpie.fellBackWhy')], undefined)
})

test('倍率优先从 multiplier.text 读取，兼容 tag_list 兜底', () => {
  const catalog = parseModels(menu([
    { ...model('person-kimi-k3-2-flash', 'Kimi K3.2 Flash'), multiplier: { text: '0.08x' }, tag_list: [{ type: 6, text: '新上线' }] },
    { ...model('seed-2-2-preview', '豆包 2.2 Turbo'), multiplier: { text: '0.05x' }, tag_list: [{ type: 6, text: '限时优惠' }] },
    { ...model('person-qwen4-max', 'Qwen 4 Max'), multiplier: { text: '0.47x' } },
    { ...model('person-free-demo', 'Free Demo'), multiplier: { text: '小额免费' } },
    { ...model('person-str-demo', 'Str Demo'), multiplier: '0.38x' },
    { ...model('person-legacy-tag', 'Legacy Tag'), multiplier: { text: '' }, tag_list: [{ type: 6, text: '限时优惠 0.01x' }] },
    { ...model('person-fallback-tag', 'Fallback Tag'), tag_list: [{ type: 2, text: '1.44x' }] },
  ]))

  assert.equal(catalog.get('kimi-k3-2-flash').rate, 0.08)
  assert.equal(catalog.get('kimi-k3-2-flash').rateText, '0.08x')
  assert.equal(catalog.get('kimi-k3-2-flash').tag, '新上线')
  assert.equal(catalog.get('seed-2-2-preview').rate, 0.05)
  assert.equal(catalog.get('qwen4-max').rate, 0.47)
  assert.equal(catalog.get('free-demo').free, true)
  assert.equal(catalog.get('str-demo').rate, 0.38)
  assert.equal(catalog.get('legacy-tag').rate, 0.01)
  assert.equal(catalog.get('fallback-tag').rate, 1.44)

  const exposed = magpieModels(catalog, 'doubao')
  assert.equal(exposed['kimi-k3-2-flash'].rate, 0.08)
  assert.equal(exposed['qwen4-max'].rate, 0.47)
  assert.equal(exposed['free-demo'].rate, 0)
})
