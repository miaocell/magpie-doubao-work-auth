import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sseResponse } from '../lib/chat.mjs'
import { ProviderError, quotaWallError } from '../lib/errors.mjs'

/**
 * 额度墙在流里的 wire 格式。
 *
 * 这一条是给 magpie 看的：它从错误对象里读 `status`（数字）和 `resets_at`
 * （unix 秒）才知道「这是 429 额度耗尽，把这个账号歇到那个时刻」。只给
 * `code: "quota_exhausted"` 字符串它是认不出的——那只是给人看的。
 */

const WALL = '近 7 天免费额度已用完，预计12月11日 19:57 恢复'

async function drain(response) {
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  const frames = []
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    const parts = buffer.split('\n\n')
    buffer = parts.pop() ?? ''
    for (const part of parts) {
      const line = part.split('\n').find((l) => l.startsWith('data: '))
      if (!line) continue
      const payload = line.slice(6)
      if (payload === '[DONE]') continue
      try { frames.push(JSON.parse(payload)) } catch { /* 忽略 */ }
    }
  }
  return frames
}

/** 造一个只抛错的 source */
async function* failing(error) {
  throw error
}

test('额度墙的错误帧带 status 和 resets_at', async () => {
  const error = quotaWallError(WALL)
  const abort = new AbortController()
  const response = sseResponse(failing(error), { model: 'doubao-auto', created: 0 }, { conversation: [] }, abort)
  const frames = await drain(response)

  const frame = frames.find((f) => f?.error)
  assert.ok(frame, '应该有一个 error 帧')
  assert.equal(frame.error.code, 'quota_exhausted')
  assert.equal(frame.error.status, 429, 'status 必须是数字，magpie 按数字判断')
  assert.equal(frame.error.resets_at, error.resetsAt, '要带上恢复时间')
  assert.ok(frame.error.resets_at > 0)
  assert.match(frame.error.message, /额度/, '消息里保留原文')
})

test('解析不出恢复时间时，帧里不带 resets_at（但不影响 429）', async () => {
  const error = quotaWallError('免费额度已用完，预计下周一恢复')
  assert.ok(error, '模糊时间的墙文也要认出来')
  assert.equal(error.resetsAt, undefined)

  const response = sseResponse(
    failing(error),
    { model: 'doubao-auto', created: 0 },
    { conversation: [] },
    new AbortController(),
  )
  const frames = await drain(response)
  const frame = frames.find((f) => f?.error)
  assert.equal(frame.error.status, 429)
  assert.equal(frame.error.resets_at, undefined, '不能给一个编出来的恢复时间')
})

test('普通上游错误不带 quota_exhausted 的那些字段', async () => {
  // 用 ProviderError：非 ProviderError 会让流直接失败，不产生 error 帧
  const error = new ProviderError('上游炸了', 502, 'upstream_error')
  const response = sseResponse(
    failing(error),
    { model: 'doubao-auto', created: 0 },
    { conversation: [] },
    new AbortController(),
  )
  const frames = await drain(response)
  const frame = frames.find((f) => f?.error)
  assert.equal(frame.error.code, 'upstream_error')
  assert.equal(frame.error.status, undefined, '普通错误不该带数字 status')
  assert.equal(frame.error.resets_at, undefined)
})
