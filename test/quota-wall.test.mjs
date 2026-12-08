import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectQuotaWall, resetAtOf, probeQuotaWall } from '../lib/quota-wall.mjs'
import { quotaWallError } from '../lib/errors.mjs'

// 实测原文：豆包把额度墙当 200 正文下发
const WALL = '近 7 天免费额度已用完，预计12月11日 19:57 恢复'

test('认得出实测的那句墙文', () => {
  const hit = detectQuotaWall(WALL)
  assert.ok(hit, '应该认出是墙')
  assert.equal(hit.resetsAt, Math.floor(Date.UTC(2026, 11, 11, 11, 57) / 1000), '北京时间 19:57 = UTC 11:57')
})

test('几种写法都能认', () => {
  const variants = [
    '近7天免费额度已使用完，预计12月11日 19:57 恢复',
    '免费额度已耗尽，预计 12月11日 19:57 恢复',
    '额度已经用完，预计 12-11 19:57 恢复',
    '免费额度已用完，将于12月11日 19:57 恢复',
  ]
  for (const text of variants) {
    assert.ok(detectQuotaWall(text), `应该认出：${text}`)
  }
})

test('不该命中的都不命中', () => {
  // 判断要保守：误判会把正常回答当错误吞掉，比漏判更糟
  const cases = [
    ['只提到额度', '你的额度还有不少，可以继续用'],
    ['耗尽但没给时间', '你的免费额度已用完，建议明天再用'],
    ['时间点在正文深处', '前面先聊一段完全无关的内容占掉位置，'.repeat(3) + '免费额度已用完，预计12月11日 19:57 恢复'],
    ['正常技术回答', '调用这个接口会消耗你的额度，注意控制频率。'],
    ['空文本', ''],
    ['null', null],
  ]
  for (const [label, text] of cases) {
    assert.equal(detectQuotaWall(text), null, `${label} 不该被当成墙`)
  }
})

test('恢复时间按北京时间转 UTC', () => {
  const now = Date.UTC(2026, 11, 6)
  assert.equal(
    new Date(resetAtOf(WALL, now) * 1000).toISOString(),
    '2026-12-11T11:57:00.000Z',
  )
  // 凌晨的墙文换算后会跨到前一天，也是对的
  assert.equal(
    new Date(resetAtOf('预计12月11日 00:30 恢复', now) * 1000).toISOString(),
    '2026-12-10T16:30:00.000Z',
  )
})

test('跨年的墙文取明年', () => {
  const dec = Date.UTC(2026, 11, 6)
  const at = resetAtOf('预计1月5日 10:00 恢复', dec)
  assert.equal(new Date(at * 1000).getUTCFullYear(), 2027)
})

test('认不出时间时返回 undefined，不编一个', () => {
  assert.equal(resetAtOf('没有时间点'), undefined)
  assert.equal(resetAtOf('预计13月40日 19:57 恢复'), undefined, '非法月日不该解析')
})

test('流式探测：还可能是墙就攒着', () => {
  // 墙文可能被拆成极短的增量，首块只有「近」
  assert.equal(probeQuotaWall('近').hold, true)
  assert.equal(probeQuotaWall('近7天免').hold, true)
  assert.equal(probeQuotaWall('额度').hold, true, '「额度」可能是「额度已用完」的开头')
})

test('流式探测：确定不是墙就立刻放行（不拖首字）', () => {
  assert.equal(probeQuotaWall('今天天气').hold, false)
  assert.equal(probeQuotaWall('你好').hold, false)
  assert.equal(probeQuotaWall('x'.repeat(300)).hold, false, '超过探测上限就放弃')
})

test('流式探测：攒够了就判成墙', () => {
  const probe = probeQuotaWall(WALL)
  assert.equal(probe.wall, true)
  assert.ok(probe.resetsAt)
})

test('quotaWallError 产出 429 和 resets_at', () => {
  const error = quotaWallError(WALL)
  assert.ok(error, '应该产出错误')
  assert.equal(error.status, 429)
  assert.equal(error.code, 'quota_exhausted')
  assert.ok(error.resetsAt > 0, '要带上恢复时间，magpie 才知道歇多久')
  assert.match(error.message, /额度/, '消息里要保留原文，便于用户看')

  assert.equal(quotaWallError('正常回答'), null, '不是墙就返回 null，交给正常路径')
})

test('解析不出恢复时间时不带 resetsAt，让网关用默认冷却', () => {
  // 这种墙文格式不标准：耗尽表达有，但时间点认不出
  const error = quotaWallError('免费额度已用完，预计下周一恢复')
  assert.equal(error.status, 429, '仍然要转 429，让网关换号')
  assert.equal(error.resetsAt, undefined, '但不能编一个恢复时间')
})
