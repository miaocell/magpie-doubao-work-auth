import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chat } from '../lib/chat.mjs'
import { ProviderError } from '../lib/errors.mjs'

/**
 * 建连阶段被风控（session.ready / session.models 抛 captcha_required）走的是
 * chat() 的外层 catch。之前只有 tracked() 里的内层 catch 会 noteChallenge +
 * openVerifyWindow，建连阶段就漏了：不进冷却、不开窗，后面每个请求继续裸撞上游，
 * 把风控解除时间越推越后。
 */

function challengeError() {
  return new ProviderError('rate limited（豆包要求人工验证）', 429, 'captcha_required')
}

function fakeSession(where) {
  return {
    called: 0,
    challengeUntil: 0,
    challengeLeft() { return Math.max(0, this.challengeUntil - Date.now()) },
    noteChallenge() { this.called += 1; this.challengeUntil = Date.now() + 5 * 60_000 },
    async ready() { if (where === 'ready') throw challengeError() },
    async models() { if (where === 'models') throw challengeError() },
  }
}

function makeRequest() {
  return new Request('https://www.doubao.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'deepseek-v4-1-flash', messages: [{ role: 'user', content: 'hi' }] }),
  })
}

for (const where of ['ready', 'models']) {
  test(`建连阶段（${where}）被风控：要进冷却`, async () => {
    const session = fakeSession(where)
    const res = await chat(session, makeRequest())
    assert.equal(res.status, 429)
    assert.ok(session.called >= 1, 'captcha_required 应该调用 session.noteChallenge')
    assert.ok(session.challengeLeft() > 0, '应该进入冷却')
  })
}

test('冷却期内的请求不把冷却续满 5 分钟（本地挡下的 403 不再 noteChallenge）', async () => {
  const session = {
    called: 0,
    challengeUntil: Date.now() + 60_000,
    challengeLeft() { return Math.max(0, this.challengeUntil - Date.now()) },
    noteChallenge() { this.called += 1; this.challengeUntil = Math.max(this.challengeUntil, Date.now() + 5 * 60_000) },
    async ready() {},
    async models() { throw new Error('冷却中不该走到 models') },
  }
  const res = await chat(session, makeRequest())
  assert.equal(res.status, 403)
  assert.equal(session.called, 0, '冷却中再 noteChallenge 会把剩 1 分钟续成 5 分钟')
  assert.ok(session.challengeLeft() <= 61_000, `冷却被延长了：还剩 ${session.challengeLeft()}ms`)
})
