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
