import { test } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  autoWindowEnabled, verifyHint, openVerifyWindow, autoPass, closeVerifyWindow,
  cleanupStaleProfiles, _internal,
} from '../lib/verify.mjs'

const fakeSession = { binding: { uid: '123456' }, jar: { cookies: new Map() } }

test('默认自动开窗（0.5.2 曾按 #24 改成默认关，现在改回默认开）', () => {
  const before = process.env.DOUBAO_VERIFY_WINDOW
  delete process.env.DOUBAO_VERIFY_WINDOW
  try {
    assert.equal(autoWindowEnabled(), true, '不设变量时默认开着')
    assert.match(verifyHint(fakeSession), /已尝试为你打开/, '默认就该说已经尝试开了窗口')
  } finally {
    if (before !== undefined) process.env.DOUBAO_VERIFY_WINDOW = before
  }
})

test('设成 off / manual 才不自动开窗', () => {
  const before = process.env.DOUBAO_VERIFY_WINDOW
  try {
    for (const v of ['off', '0', 'false', 'no', 'manual', 'OFF']) {
      process.env.DOUBAO_VERIFY_WINDOW = v
      assert.equal(autoWindowEnabled(), false, `${v} 应关掉自动开窗`)
    }
    for (const v of ['auto', '1', 'true', 'on']) {
      process.env.DOUBAO_VERIFY_WINDOW = v
      assert.equal(autoWindowEnabled(), true, `${v} 应开着`)
    }
    process.env.DOUBAO_VERIFY_WINDOW = 'auto'
    assert.match(verifyHint(fakeSession), /已尝试为你打开/)
  } finally {
    if (before === undefined) delete process.env.DOUBAO_VERIFY_WINDOW
    else process.env.DOUBAO_VERIFY_WINDOW = before
  }
})

/** 假 CDP：只回答 autoPass 会问的几类 evaluate */
function fakeCdp({ editor = 'textarea', captcha = [] } = {}) {
  const calls = []
  const send = async (method, params = {}) => {
    calls.push({ method, params })
    if (method === 'Runtime.evaluate') {
      const expr = String(params.expression || '')
      if (expr.includes('readyState')) return { result: { value: true } }
      if (expr.includes('captcha')) return { result: { value: captcha } }
      if (expr.includes('offsetParent')) return { result: { value: editor } }
      return { result: { value: true } }
    }
    return {}
  }
  return { calls, send }
}

test('autoPass：找到输入框就打字回车', async () => {
  const cdp = fakeCdp()
  const r = await autoPass(cdp, { gap: 0 })
  assert.equal(r.sent, true)
  assert.equal(r.captcha, false)
  const typed = cdp.calls.find((c) => c.method === 'Input.insertText')
  assert.ok(typed, '应该插入文本')
  assert.ok(typed.params.text.length > 0)
  const keys = cdp.calls.filter((c) => c.method === 'Input.dispatchKeyEvent')
  assert.equal(keys.length, 2, 'keyDown + keyUp 各一次')
  assert.equal(keys[0].params.key, 'Enter')
})

test('autoPass：没有输入框就不发', async () => {
  const cdp = fakeCdp({ editor: '' })
  const r = await autoPass(cdp, { gap: 0 })
  assert.equal(r.sent, false)
  assert.equal(cdp.calls.some((c) => c.method === 'Input.insertText'), false)
})

test('autoPass：出现验证码时报告出来', async () => {
  const cdp = fakeCdp({ captcha: ['iframe https://verify.example/x'] })
  const r = await autoPass(cdp, { gap: 0 })
  assert.equal(r.sent, true)
  assert.equal(r.captcha, true)
  assert.deepEqual(r.captchaHits, ['iframe https://verify.example/x'])
})

test('没有 uid 时不开窗', async () => {
  const r = await openVerifyWindow({ binding: {} })
  assert.equal(r.opened, false)
  assert.match(r.reason, /uid/)
})

test('用户关掉窗口后，冷却期内不再自动重开', async () => {
  const uid = 'test-user-closed'
  const session = { binding: { uid }, jar: { cookies: new Map() } }
  // 手动标记成"用户关过"
  _internal.userClosed.set(uid, Date.now())
  try {
    const r = await openVerifyWindow(session)
    assert.equal(r.opened, false, '用户关过就不该自动再开')
    assert.match(r.reason, /用户关掉/)
  } finally {
    _internal.userClosed.delete(uid)
  }
})

test('watchPass：冷却归零后自动关掉验证窗口（#47）', async () => {
  const uid = 'watch-pass-1'
  let closed = 0
  let left = 60_000
  const browser = { close: async () => { closed += 1 } }
  const session = { binding: { uid }, jar: { cookies: new Map() }, challengeLeft: () => left }
  _internal.openWindows.set(uid, browser)
  try {
    assert.equal(_internal.watchPass(session, uid, { pollMs: 5 }), true)
    assert.equal(_internal.watchPass(session, uid, { pollMs: 5 }), false, '同一个账号不重复挂轮询')
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(closed, 0, '冷却还在就别关窗')
    left = 0
    await new Promise((resolve) => setTimeout(resolve, 60))
    assert.equal(closed, 1, '冷却归零后应调一次 closeVerifyWindow')
    assert.equal(_internal.openWindows.has(uid), false, '关掉后应从 openWindows 里摘掉')
  } finally {
    _internal.openWindows.delete(uid)
  }
})

test('watchPass：冷却已经到零时立刻关窗', async () => {
  const uid = 'watch-pass-zero'
  let closed = 0
  const browser = { close: async () => { closed += 1 } }
  const session = { binding: { uid }, jar: { cookies: new Map() }, challengeLeft: () => 0 }
  _internal.openWindows.set(uid, browser)
  try {
    _internal.watchPass(session, uid, { pollMs: 5 })
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(closed, 1)
  } finally {
    _internal.openWindows.delete(uid)
  }
})

test('cleanupStaleProfiles：只删过期的 doubao-login-* 目录（#47）', () => {
  const base = mkdtempSync(join(tmpdir(), 'verify-clean-'))
  try {
    const oldDir = join(base, 'doubao-login-old1')
    const newDir = join(base, 'doubao-login-new1')
    const other = join(base, 'other-dir')
    mkdirSync(oldDir)
    mkdirSync(newDir)
    mkdirSync(other)
    const past = new Date(Date.now() - 2 * 60 * 60 * 1000)
    utimesSync(oldDir, past, past)
    utimesSync(other, past, past)
    assert.equal(cleanupStaleProfiles({ dir: base }), 1)
    assert.equal(existsSync(oldDir), false, '过期的临时 profile 应删掉')
    assert.equal(existsSync(newDir), true, '还新的不该动')
    assert.equal(existsSync(other), true, '不是 doubao-login- 的目录不该动')
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('closeVerifyWindow 会停掉等放行的轮询并关浏览器', async () => {
  const uid = 'close-stops-watch'
  let closed = 0
  let ticks = 0
  const browser = { close: async () => { closed += 1 } }
  const session = {
    binding: { uid }, jar: { cookies: new Map() },
    challengeLeft: () => { ticks += 1; return 60_000 },
  }
  _internal.openWindows.set(uid, browser)
  try {
    _internal.watchPass(session, uid, { pollMs: 10 })
    await closeVerifyWindow(session)
    assert.equal(closed, 1)
    const seen = ticks
    await new Promise((resolve) => setTimeout(resolve, 40))
    assert.equal(ticks, seen, '关掉窗口后不该再轮询')
  } finally {
    _internal.openWindows.delete(uid)
  }
})
