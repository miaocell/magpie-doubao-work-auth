import { test } from 'node:test'
import assert from 'node:assert/strict'
import { rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readCheckin, CAMPAIGN_SCENE, SIGNIN_TASK, campaignGroup, checkin, localDay, readDayRecord, writeDayRecord, _internal } from '../lib/checkin.mjs'
import { parseCookieHeader, cookiesFromHeader, clientInfoFromCookies } from '../lib/cookie-import.mjs'

/** 造一份和 v3/detail 同形的详情 */
function detail(tasks) {
  return { data: { campaign_code: CAMPAIGN_SCENE, milestones: [], progress: { total_amount: 1500 }, tasks } }
}

const signin = (overrides = {}) => ({
  campaign_code: SIGNIN_TASK,
  campaign_group_code: CAMPAIGN_SCENE,
  reward_mode: 2,
  task_kind: 'daily_signin',
  task_status: 1,
  title: '每日签到',
  daily_checkin: {
    checked_in_today: false,
    continuous_days: 2,
    last_checkin_date: '2026-11-12',
    reward: { reward_amount: 200, reward_type: 'quota_grant' },
    total_days: 2,
    ...overrides,
  },
})

test('签到活动组与任务名是实测值', () => {
  assert.equal(CAMPAIGN_SCENE, 'pc_incentive_task_mvp_v3')
  assert.equal(SIGNIN_TASK, 'daily_signin')
})

test('只读钩子不再导出领取接口', () => {
  assert.equal(_internal.DETAIL_PATH, '/alice/ug/campaign/v3/detail/')
  assert.equal('CLAIM_PATH' in _internal, false, '只读实现不该有领取接口常量')
})

test('从 launch 读账号实际投放的活动组', () => {
  assert.equal(campaignGroup({ ug_campaign_info: { campaign_group_code: 'pc_incentive_task_mvp_v3' } }), 'pc_incentive_task_mvp_v3')
  // 没投放的账号返回空字符串
  assert.equal(campaignGroup({ ug_campaign_info: { campaign_group_code: '' } }), '')
  assert.equal(campaignGroup({}), '')
  assert.equal(campaignGroup(undefined), '')
})

test('读到未签到状态与奖励', () => {
  const state = readCheckin(detail([signin()]))
  assert.equal(state.found, true)
  assert.equal(state.claimed, false)
  assert.equal(state.points, 200)
  assert.equal(state.streak, 2)
  assert.equal(state.group, CAMPAIGN_SCENE)
})

test('task_status 0 判定为不可领', () => {
  const state = readCheckin(detail([signin()].map((t) => ({ ...t, task_status: 0 }))))
  assert.equal(state.claimable, false)
  assert.equal(state.status, 0)
})

test('task_status 1 或 2 均判定为可领（交由活动页卡片确认）', () => {
  const status1 = readCheckin(detail([signin()].map((t) => ({ ...t, task_status: 1 }))))
  assert.equal(status1.claimable, true)
  assert.equal(status1.status, 1)

  const status2 = readCheckin(detail([signin()].map((t) => ({ ...t, task_status: 2 }))))
  assert.equal(status2.claimable, true)
  assert.equal(status2.status, 2)
})

test('读到已签到状态', () => {
  const state = readCheckin(detail([signin({ checked_in_today: true })]))
  assert.equal(state.claimed, true)
})

test('没有签到任务时 found=false，不瞎猜', () => {
  const state = readCheckin(detail([{ campaign_code: 'other', task_kind: 'chat_activity' }]))
  assert.equal(state.found, false)
})

test('详情结构异常时不崩', () => {
  assert.equal(readCheckin({}).found, false)
  assert.equal(readCheckin(null).found, false)
  assert.equal(readCheckin({ data: { tasks: null } }).found, false)
})

test('奖励字段缺失时不编造数值', () => {
  const state = readCheckin(detail([{ campaign_code: SIGNIN_TASK, daily_checkin: { checked_in_today: false } }]))
  assert.equal(state.points, undefined)
  assert.equal(state.streak, undefined)
})

/** 造一个会记录写请求的会话 */
function fakeSession({ launch = { ug_campaign_info: { campaign_group_code: CAMPAIGN_SCENE } }, detailPayload, detailError } = {}) {
  const writes = []
  return {
    writes,
    ready: async () => {},
    uid: 'u1',
    profile: 'p',
    launch,
    json: async (path) => {
      if (path.includes('/detail/')) {
        if (detailError) throw detailError
        return detailPayload ?? { data: { tasks: [signin()] } }
      }
      if (path.includes('/launch')) return launch
      return {}
    },
    request: async (path) => {
      writes.push(path)
      throw new Error('只读实现不该发写请求')
    },
  }
}

test('launch 没下发活动组，但详情能查到——不该判成未投放（issue #23）', async () => {
  // 有的账号明明有「每日签到领 200 额度」，launch 里 campaign_group_code
  // 却是空字符串。之前代码在这里直接返回 inactive，详情接口一次都没请求过。
  const session = fakeSession({
    launch: { ug_campaign_info: { campaign_group_code: '' } },
    detailPayload: { data: { tasks: [signin({ checked_in_today: true, continuous_days: 1 })] } },
  })
  const result = await checkin(session)
  assert.equal(result.outcome, 'done', '账号真有签到，应该判成已签而不是未投放')
  assert.equal(result.streak, 1)
  assert.deepEqual(session.writes, [], '仍然只读，不发写请求')
})

test('launch 空组 + 详情回 campaign not found，才判未投放', async () => {
  // 真没投放的账号：退回默认组去查，会拿到 campaign not found
  const session = fakeSession({
    launch: { ug_campaign_info: { campaign_group_code: '' } },
    detailError: new Error('campaign not found'),
  })
  const result = await checkin(session)
  assert.equal(result.outcome, 'inactive')
  assert.match(result.message, /没有投放签到活动/)
  assert.deepEqual(session.writes, [])
})

test('campaign not found 判定为未投放，不是故障', async () => {
  const session = fakeSession({ detailError: new Error('campaign not found') })
  const result = await checkin(session)
  assert.equal(result.outcome, 'inactive')
  assert.deepEqual(session.writes, [])
})

test('不可领时说明原因，不发写请求', async () => {
  const session = fakeSession({ detailPayload: { data: { tasks: [{ ...signin(), task_status: 0 }] } } })
  const result = await checkin(session)
  assert.equal(result.outcome, 'ineligible')
  assert.match(result.message, /没被投放/)
  assert.equal(result.credit, 200)
  assert.deepEqual(session.writes, [], '只读实现不应提交领取')
})

test('已签到时返回 done', async () => {
  const session = fakeSession({ detailPayload: { data: { tasks: [signin({ checked_in_today: true })] } } })
  const result = await checkin(session)
  assert.equal(result.outcome, 'done')
  assert.match(result.message, /连续 2 天/)
  assert.deepEqual(session.writes, [])
})

test('Cookie 头解析', () => {
  const parsed = parseCookieHeader('Cookie: sessionid=abc; ttwid=xyz; empty=')
  assert.equal(parsed.sessionid, 'abc')
  assert.equal(parsed.ttwid, 'xyz')
  assert.equal(parsed.empty, '')
})

test('没有 sessionid 的 Cookie 被拒绝', () => {
  assert.throws(() => cookiesFromHeader('ttwid=only'), /sessionid/)
})

test('sessionid_ss 也可以', () => {
  const cookies = cookiesFromHeader('sessionid_ss=zzz')
  assert.equal(cookies[0].name, 'sessionid_ss')
  assert.equal(cookies[0].domain, 'doubao.com')
})

test('设备标识能从 Cookie 里取到就取，取不到留空', () => {
  const withIds = clientInfoFromCookies([
    { name: 'device_id', value: '123456' },
    { name: 'web_id', value: '654321' },
    { name: 'tea_uuid', value: '111222' },
    { name: 's_v_web_id', value: 'verify_abc' },
  ])
  assert.equal(withIds.deviceId, '123456')
  assert.equal(withIds.webId, '654321')
  assert.equal(withIds.teaUuid, '111222')
  assert.equal(withIds.fingerprint, 'verify_abc')

  const empty = clientInfoFromCookies([{ name: 'sessionid', value: 'x' }])
  assert.equal(empty.deviceId, '')
})

// ---------------------------------------------------------------- 浏览器代签

/** 可签的签到任务（task_status 2） */
const claimable = () => ({ ...signin(), task_status: 2 })

/** 可签的账号会话：detail 按队列返回，用来演「点完再回读」 */
function claimableSession(details = [detail([claimable()])]) {
  let index = 0
  const writes = []
  return {
    writes,
    uid: 'u-claim',
    name: 'demo',
    ready: async () => {},
    launch: { ug_campaign_info: { campaign_group_code: CAMPAIGN_SCENE } },
    json: async (path) => {
      if (path.includes('/detail/')) {
        const value = details[Math.min(index, details.length - 1)]
        index += 1
        return value
      }
      if (path.includes('/launch')) return { ug_campaign_info: { campaign_group_code: CAMPAIGN_SCENE } }
      return {}
    },
    request: async (path) => { writes.push(path); throw new Error('不该发写请求') },
  }
}

test('可签时走浏览器代签：先落预约，成功返回 claimed', async () => {
  const dir = process.env.DOUBAO_WORK_CACHE
  const temp = join(tmpdir(), `doubao-checkin-${process.pid}-a`)
  process.env.DOUBAO_WORK_CACHE = temp
  const session = claimableSession()
  let reserved
  const result = await checkin(session, {
    browser: async (s, { reserve }) => {
      await reserve()
      reserved = readDayRecord(s.uid)
      return { status: 'claimed', credit: 200, streak: 3, message: '签到成功，获得 200 额度。' }
    },
  })
  try {
    assert.equal(result.outcome, 'claimed')
    assert.equal(result.credit, 200)
    assert.equal(result.streak, 3)
    assert.equal(reserved?.day, localDay(), '点之前已经把今天记下了')
    assert.deepEqual(session.writes, [], '代签由页面自己发请求，插件不发')
  } finally {
    if (dir === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = dir
    rmSync(temp, { recursive: true, force: true })
  }
})

test('当天已经点过：只回读状态，不再点第二次', async () => {
  const dir = process.env.DOUBAO_WORK_CACHE
  const temp = join(tmpdir(), `doubao-checkin-${process.pid}-b`)
  process.env.DOUBAO_WORK_CACHE = temp
  try {
    writeDayRecord('u-claim', { day: localDay(), clickedAt: new Date().toISOString() })
    let clicked = 0
    const notYet = await checkin(claimableSession([detail([claimable()])]), {
      browser: async () => { clicked += 1; return { status: 'claimed' } },
    })
    assert.equal(clicked, 0, '不该再点')
    assert.equal(notYet.outcome, 'failed')
    assert.match(notYet.message, /已经点过/)

    // 回读发现其实签上了 → done
    const signed = await checkin(claimableSession([detail([{ ...claimable(), daily_checkin: { ...claimable().daily_checkin, checked_in_today: true, continuous_days: 4 } }])]), {
      browser: async () => { clicked += 1; return { status: 'claimed' } },
    })
    assert.equal(clicked, 0)
    assert.equal(signed.outcome, 'done')
    assert.equal(signed.streak, 4)
  } finally {
    if (dir === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = dir
    rmSync(temp, { recursive: true, force: true })
  }
})

test('代签关掉（DOUBAO_CHECKIN_BROWSER=off）时不开浏览器', async () => {
  const prev = process.env.DOUBAO_CHECKIN_BROWSER
  process.env.DOUBAO_CHECKIN_BROWSER = 'off'
  let called = false
  try {
    const result = await checkin(claimableSession(), { browser: async () => { called = true; return { status: 'claimed' } } })
    assert.equal(called, false, '关了就不该开浏览器')
    assert.equal(result.outcome, 'ineligible')
    assert.match(result.message, /DOUBAO_CHECKIN_BROWSER/)
  } finally {
    if (prev === undefined) delete process.env.DOUBAO_CHECKIN_BROWSER
    else process.env.DOUBAO_CHECKIN_BROWSER = prev
  }
})

test('代签失败 / 页面上没卡片：如实上报，不谎报已签', async () => {
  const dir = process.env.DOUBAO_WORK_CACHE
  const temp = join(tmpdir(), `doubao-checkin-${process.pid}-c`)
  process.env.DOUBAO_WORK_CACHE = temp
  try {
    const failed = await checkin(claimableSession(), { browser: async () => ({ status: 'failed', message: '打不开浏览器' }) })
    assert.equal(failed.outcome, 'failed')
    assert.match(failed.message, /打不开浏览器/)

    // 点了没回执 → 回读仍未签 → failed（magpie 当天稍后再问，那时只回查）
    const pending = await checkin(claimableSession([detail([claimable()]), detail([claimable()])]), {
      browser: async (s, { reserve }) => { await reserve(); return { status: 'pending', message: '没等到回执' } },
    })
    assert.equal(pending.outcome, 'failed')

    const noCardSession = claimableSession()
    noCardSession.uid = 'u-claim-nocard'
    const noCard = await checkin(noCardSession, { browser: async () => ({ status: 'inactive', message: '活动页上没有签到卡片' }) })
    assert.equal(noCard.outcome, 'ineligible')
    assert.match(noCard.message, /电脑版/)
  } finally {
    if (dir === undefined) delete process.env.DOUBAO_WORK_CACHE
    else process.env.DOUBAO_WORK_CACHE = dir
    rmSync(temp, { recursive: true, force: true })
  }
})
