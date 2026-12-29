import { test } from 'node:test'
import assert from 'node:assert/strict'
import { idleTimeoutMs } from '../lib/stream.mjs'

test('读流空闲超时默认 3 分钟，DOUBAO_IDLE_TIMEOUT_MS 可调', () => {
  assert.equal(idleTimeoutMs({}), 180_000)
  assert.equal(idleTimeoutMs({ DOUBAO_IDLE_TIMEOUT_MS: '600000' }), 600_000)
  assert.equal(idleTimeoutMs({ DOUBAO_IDLE_TIMEOUT_MS: '0' }), 180_000, '0 不当超时用')
  assert.equal(idleTimeoutMs({ DOUBAO_IDLE_TIMEOUT_MS: 'abc' }), 180_000)
})
