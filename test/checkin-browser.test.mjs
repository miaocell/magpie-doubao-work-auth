import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import {
  browserCheckinEnabled, decideCard, desktopUserAgent, readCheckinReceipt, mouseTrail, EXPLORE_URL, CARD_SELECTOR,
} from '../lib/checkin-browser.mjs'
import { localDay, readDayRecord, writeDayRecord, checkinRecordPath } from '../lib/checkin.mjs'

test('活动页地址与卡片选择器是实测值', () => {
  assert.equal(EXPLORE_URL, 'https://www.doubao.com/pc/agent-explore')
  assert.equal(CARD_SELECTOR, '[data-reward-code="daily_signin"]')
})

test('代签开关默认开，显式关掉才关', () => {
  assert.equal(browserCheckinEnabled({}), true)
  assert.equal(browserCheckinEnabled({ DOUBAO_CHECKIN_BROWSER: 'off' }), false)
  assert.equal(browserCheckinEnabled({ DOUBAO_CHECKIN_BROWSER: '0' }), false)
  assert.equal(browserCheckinEnabled({ DOUBAO_CHECKIN_BROWSER: 'true' }), true)
})

test('UA 带客户端标识，活动页才认成电脑版', () => {
  assert.match(desktopUserAgent('2.40.21'), /SamanthaDoubao\/2\.40\.21$/)
  assert.match(desktopUserAgent(''), /SamanthaDoubao\/\d/)
  assert.match(desktopUserAgent(undefined), /Mozilla\/5\.0/)
})

test('卡片状态：没卡片 / 没按钮 / 可点 / 已签', () => {
  assert.equal(decideCard('no_card').status, 'inactive')
  assert.equal(decideCard('card_nobtn').status, 'done')
  assert.equal(decideCard('btn:已签到').status, 'done')
  assert.equal(decideCard('btn:明日再来').status, 'done')
  assert.equal(decideCard('btn:立即签到').action, 'click')
  assert.equal(decideCard('btn:签到领取').action, 'click')
  assert.equal(decideCard('btn:立即签到', { queryOnly: true }).status, 'pending', '复查时不点')
  assert.equal(decideCard('btn:去看看').status, 'inactive')
})

test('回执解析：成功带奖励与天数，失败带码', () => {
  const ok = readCheckinReceipt(JSON.stringify({ code: 0, data: { checked_in: true, reward_amount: 200, continuous_days: 5 } }))
  assert.equal(ok.status, 'claimed')
  assert.equal(ok.credit, 200)
  assert.equal(ok.streak, 5)

  const notYet = readCheckinReceipt(JSON.stringify({ code: 0, data: { checked_in: false } }))
  assert.equal(notYet.status, 'failed')

  const bad = readCheckinReceipt(JSON.stringify({ code: 710010702, msg: '系统繁忙' }))
  assert.equal(bad.status, 'failed')
  assert.match(bad.message, /710010702/)

  assert.equal(readCheckinReceipt(''), null)
  assert.equal(readCheckinReceipt('not json'), null)
})

test('当日签到记录：写进去能读到，隔天当没有', () => {
  const dir = process.env.DOUBAO_WORK_CACHE
  const temp = `${tmpdir()}/doubao-checkin-test-${process.pid}`
  process.env.DOUBAO_WORK_CACHE = temp
  try {
    const uid = 'uid-record-1'
    writeDayRecord(uid, { day: localDay(), clickedAt: new Date().toISOString() })
    assert.equal(readDayRecord(uid).day, localDay())
    assert.equal(readDayRecord(uid, { now: Date.now() + 3 * 86400_000 }), null, '隔天不算今天的')
    assert.equal(readDayRecord('another-uid'), null, '账号之间不串')
    assert.match(checkinRecordPath(uid), /checkin/)

    writeDayRecord(uid, { day: '2000-01-01', clickedAt: 'x' })
    assert.equal(readDayRecord(uid), null, '旧日期的记录不生效')
  } finally {
    if (dir === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = dir
    try { rmSync(temp, { recursive: true, force: true }) } catch { /* 清理失败不影响 */ }
  }
})

test('拟人鼠标轨迹：终点精确落在按钮中心，中间点带摆动但不偏离', () => {
  const from = { x: 100, y: 200 }
  const to = { x: 420, y: 560 }
  const points = mouseTrail(from, to)
  assert.equal(points.length, 8)
  assert.deepEqual(points.at(-1), to, '最后一定落在目标点上，否则按下去的是别处')
  assert.ok(!points.some((p) => p.x === from.x && p.y === from.y), '第一步就该动起来')
  // 单调推进：x、y 都不回头（摆动幅度远小于总距离）
  for (let i = 1; i < points.length; i++) {
    assert.ok(points[i].x > points[i - 1].x - 8, `x 不该大幅回退：${JSON.stringify(points)}`)
    assert.ok(points[i].y > points[i - 1].y - 8, `y 不该大幅回退：${JSON.stringify(points)}`)
  }
  // 点数可调，但有个上下限，免得一次点几百下
  assert.equal(mouseTrail(from, to, 2).length, 2)
  assert.equal(mouseTrail(from, to, 999).length, 20)
  assert.equal(mouseTrail(from, to, 0).length, 8)
})
