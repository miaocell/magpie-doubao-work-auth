import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detectQuotaWall, resetAtOf, probeQuotaWall } from '../lib/quota-wall.mjs'
import { quotaWallError, errorResponse } from '../lib/errors.mjs'

/**
 * 豆包额度墙：HTTP 200 返回的纯文本墙文不能再当正常正文发出去，
 * 必须转成 429，让 magpie 换账号、休息到墙文说的恢复点。
 */

const WALL = '近 7 天免费额度已用完，预计12月11日 19:57 恢复'

test('明确的额度墙命中', () => {
  assert.ok(detectQuotaWall(WALL))
  assert.ok(detectQuotaWall('免费额度已用完，预计 12月11日 20:00 恢复'))
  assert.ok(detectQuotaWall('额度已用完，预计12月11日 19:57 重置'))
})

test('普通回答提到额度不算墙（反例）', () => {
  // 这些是正常内容：只提额度、没有耗尽表达，或没有恢复语义
  assert.equal(detectQuotaWall('你的月度额度还有 80%，可以在设置里查看。'), null)
  assert.equal(detectQuotaWall('额度用完之前记得保存工作。'), null)
  assert.equal(detectQuotaWall('免费额度已用完，不过预计的恢复时间我查不到。'), null)
  assert.equal(detectQuotaWall('如何在额度用完后继续？'), null)
  assert.equal(detectQuotaWall('我来帮你分析额度使用情况。'), null)
})

test('正文中间讨论额度不算墙（只看开头）', () => {
  const normal = '这是你的使用说明。第一步打开设置，第二步查看额度。' + WALL
  assert.equal(detectQuotaWall(normal), null)
})

test('缺失耗尽表达或缺失恢复语义都不算', () => {
  assert.equal(detectQuotaWall('预计12月11日 19:57 恢复'), null) // 只有恢复
  assert.equal(detectQuotaWall('免费额度已用完'), null) // 只有耗尽
})

test('恢复时间解析成北京时间对应的 unix 秒', () => {
  // 2026-12-11 19:57 +08:00 = 2026-12-11 11:57 UTC
  const now = new Date('2026-12-08T00:00:00Z')
  const at = resetAtOf(WALL, now)
  assert.equal(at, Math.floor(Date.UTC(2026, 11, 11, 11, 57, 0) / 1000))
})

test('解析不出时间返回 undefined，走网关默认冷却', () => {
  assert.equal(resetAtOf('免费额度已用完，预计稍后恢复', new Date('2026-12-08T00:00:00Z')), undefined)
})

test('quotaWallError 产出 429、code 与恢复时间', async () => {
  const err = quotaWallError(WALL)
  assert.ok(err)
  assert.equal(err.status, 429)
  assert.equal(err.code, 'quota_exhausted')
  assert.ok(err.resetsAt)

  const res = errorResponse(err)
  assert.equal(res.status, 429)
  // 数字 status 与 resets_at 必须在帧里，magpie 才会按 429 休息账号
  assert.equal(res.headers.get('X-Magpie-Refused'), null, '不能 refused，否则不换账号')
  const body = JSON.parse(await res.text())
  assert.equal(body.error.status, undefined, '非流式错误体靠 HTTP 状态码表达，帧里的 status 由流式路径补')
  assert.equal(body.error.resets_at, err.resetsAt, '恢复时间要传给网关')
  assert.equal(body.error.code, 'quota_exhausted')
})

test('普通正文不会产生额度墙错误', () => {
  assert.equal(quotaWallError('你的额度还有 80%，可以继续用。'), null)
})

test('流式探测：墙文拆成短增量也能攒出来，正常回复立即放行', () => {
  // 墙文被上游拆成很短的块时，前缀阶段要继续攒，攒完整才命中
  assert.equal(probeQuotaWall('近').hold, true)
  assert.equal(probeQuotaWall('近7天免').hold, true)
  assert.equal(probeQuotaWall('近 7 天免费额度已用完，预计12月11日 19:57 恢复').wall, true)
  // 正常回复的第一个字就不像墙文，立刻放行，不拖慢首字
  assert.equal(probeQuotaWall('你').hold, false)
  assert.equal(probeQuotaWall('这是').hold, false)
  assert.equal(probeQuotaWall('你的额度还有 80%').hold, false)
})

test('流式错误帧带数字 status 与 resets_at，magpie 才按 429 休息账号', async () => {
  const { sseResponse } = await import('../lib/chat.mjs')
  const err = quotaWallError(WALL)
  // 造一个在流中途抛额度墙错误的源
  async function* throwing() {
    yield { content: '开头' }
    throw err
  }
  const stream = sseResponse(
    throwing(),
    { id: 'x', created: 1, model: 'm' },
    { tools: null, structured: false, prompt: 'p' },
    new AbortController(),
  )
  const reader = stream.body.getReader()
  const dec = new TextDecoder()
  let buf = ''
  let frame
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buf += dec.decode(value, { stream: true })
    for (const part of buf.split('\n\n')) {
      const line = part.split('\n').find((l) => l.startsWith('data: '))
      if (!line) continue
      try {
        const obj = JSON.parse(line.slice(6))
        if (obj?.error) frame = obj.error
      } catch { /* [DONE] */ }
    }
  }
  assert.ok(frame, '要发出错误帧')
  assert.equal(frame.status, 429, '帧里必须有数字 status，magpie 的 namedStatusOf 才认')
  assert.equal(frame.code, 'quota_exhausted')
  assert.equal(frame.resets_at, err.resetsAt, '帧里要带恢复时间，magpie 休息到真实恢复点')
})
