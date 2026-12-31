/**
 * 每日签到。
 *
 * 一条硬结论先说在前头：**纯 HTTP 不能去领**。账号当天还没签，自己发一次
 * `POST /alice/ug/campaign/landing/checkin` 拿到的 `710010702`，表面上看服务端
 * 状态没变（`checked_in_today` 仍是 false），但之后用户去豆包客户端点签到，
 * 弹「当前暂不符合领取条件」——当天这一次已经被消耗掉了。失败写入不可回滚。
 *
 * 但活动页**自己**点的这一下是能过的：页面在「电脑版」环境里会渲染签到卡片，
 * 点一下由页面的 API 层带上签名参数去领（就是用户在电脑版上点的那一下）。
 * 所以插件不拼请求，只在 magpie 要求签到时开一个无头浏览器打开活动页、点卡片、
 * 读回执（见 lib/checkin-browser.mjs）。
 *
 * 一天只点一次：点之前先把「今天点过」落盘（预约），之后当天再被问到只回读状态，
 * 不重复点。要关掉代签设 DOUBAO_CHECKIN_BROWSER=off，那就回到纯只读。
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { ProviderError } from './errors.mjs'
import { cacheRoot } from './paths.mjs'
import { browserCheckin, browserCheckinEnabled } from './checkin-browser.mjs'

/** 签到活动组兜底值。实际以 launch 返回的为准 */
export const CAMPAIGN_SCENE = 'pc_incentive_task_mvp_v3'
/** 签到任务的 campaign_code */
export const SIGNIN_TASK = 'daily_signin'
const DETAIL_PATH = '/alice/ug/campaign/v3/detail/'

/** 从 launch 里读这个账号实际投放的活动组 */
export function campaignGroup(launch) {
  return String(launch?.ug_campaign_info?.campaign_group_code ?? '').trim()
}

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : undefined
}

/** 本地日期（YYYY-MM-DD）。签到按自然日算，用本机时区就够。 */
export function localDay(now = Date.now()) {
  const date = new Date(now)
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

/** 这个账号的签到记录文件。按 uid 哈希命名，和风控冷却的落盘方式一致。 */
export function checkinRecordPath(uid) {
  const hash = createHash('sha256').update(String(uid)).digest('hex').slice(0, 32)
  return join(cacheRoot(), 'checkin', `${hash}.json`)
}

/** 读今天的签到记录（不是今天的当没有）。 */
export function readDayRecord(uid, { now = Date.now() } = {}) {
  if (!uid) return null
  try {
    const record = JSON.parse(readFileSync(checkinRecordPath(uid), 'utf8'))
    if (!record || record.day !== localDay(now)) return null
    return record
  } catch {
    return null
  }
}

/** 记下「今天点过了」：点之前落盘，进程中途被杀也不会重复点。 */
export function writeDayRecord(uid, record) {
  if (!uid) return false
  try {
    const path = checkinRecordPath(uid)
    mkdirSync(dirname(path), { recursive: true })
    // 用临时文件 + rename，避免写一半被杀留下坏 JSON
    const temp = `${path}.${process.pid}.tmp`
    writeFileSync(temp, JSON.stringify(record), 'utf8')
    renameSync(temp, path)
    return true
  } catch {
    return false
  }
}

/** 账号标识：优先 uid，没有就用账号名兜底，别让两个账号共用一份记录。 */
function accountKey(session) {
  return String(session?.binding?.uid ?? session?.uid ?? session?.name ?? '').trim()
}

/**
 * 从活动详情里读签到状态。
 *
 * 优先找 `daily_signin`；找不到时退而找任何一个带 `daily_checkin` 的任务。
 * @returns {{ found: boolean, claimed?: boolean, points?: number, streak?: number, claimable?: boolean, status?: number }}
 */
export function readCheckin(detail) {
  const data = detail?.data ?? detail
  const tasks = Array.isArray(data?.tasks) ? data.tasks
    : Array.isArray(data?.campaign_group?.tasks) ? data.campaign_group.tasks
      : []
  const withDaily = tasks.filter((t) => t?.campaign_code && t?.daily_checkin)
  const task = withDaily.find((t) => t.campaign_code === SIGNIN_TASK) ?? withDaily[0]
  if (!task) return { found: false }

  const daily = task.daily_checkin
  // task_status 1/2 都可能是可领取（实测 hit_v3=true 时 daily_signin 的 task_status
  // 也是 1，但活动页正常渲染可点击的「立即签到」按钮）；真正的资格由活动页卡片决定。
  // 0 或其它状态视为不可领。
  const status = Number(task.task_status)
  return {
    found: true,
    group: String(task.campaign_group_code ?? CAMPAIGN_SCENE),
    claimed: daily.checked_in_today === true,
    points: num(daily.reward?.reward_amount),
    streak: num(daily.continuous_days),
    lastDate: daily.last_checkin_date ? String(daily.last_checkin_date) : undefined,
    claimable: status === 1 || status === 2,
    status,
  }
}

/** 读这个账号的签到状态：活动组取自 launch，空的话退回默认组再查一次。 */
async function readState(session) {
  let group = campaignGroup(session.launch)
  // ready() 已经拉过 launch 且明确返回空组时，不重复打 /alice/user/launch
  if (!group && !session.launch) {
    try { group = campaignGroup(await session.json('/alice/user/launch', {})) }
    catch { /* 拿不到就往下用默认组 */ }
  }
  if (!group) group = CAMPAIGN_SCENE
  return readCheckin(await session.json(DETAIL_PATH, { campaign_group_code: group }))
}

/**
 * 签到钩子。
 *
 * magpie 只在用户开了自动签到（或点了「立即签到」）时才会调用这里，所以默认
 * 用无头浏览器去点那一下；一天只点一次，点过了当天再问就只回读状态。
 *
 * @param {object} session 账号会话
 * @param {object} [options]
 * @param {Function} [options.browser] 代签实现（测试注入；默认无头浏览器）
 * @param {number} [options.now] 当前时间（测试用）
 * @returns magpie 的 checkin 结果：{ outcome, credit?, streak?, message? }
 */
export async function checkin(session, { browser, now } = {}) {
  try {
    await session.ready()

    let state
    try {
      state = await readState(session)
    } catch (error) {
      if (error instanceof ProviderError && error.signIn) {
        return { outcome: 'failed', message: `登录已失效：${error.message}` }
      }
      const text = String(error?.message || '')
      if (/campaign not found/i.test(text)) {
        return { outcome: 'inactive', message: '这个账号当前没有投放签到活动' }
      }
      return { outcome: 'failed', message: `查询签到状态失败：${text.slice(0, 240)}` }
    }

    if (!state.found) return { outcome: 'inactive', message: '活动里没有每日签到任务' }

    const credit = state.points !== undefined ? { credit: state.points } : {}
    const streak = state.streak !== undefined ? { streak: state.streak } : {}

    if (state.claimed) {
      return { outcome: 'done', ...credit, ...streak, message: `今天已签到${state.streak ? `，连续 ${state.streak} 天` : ''}` }
    }
    if (!state.claimable) {
      return {
        outcome: 'ineligible',
        ...credit, ...streak,
        message: '今日签到暂不可领：豆包按账号投放这个活动，你的账号当前没被投放',
      }
    }

    // 可签：走浏览器代签（除非用户关掉了）
    if (!browserCheckinEnabled()) {
      return {
        outcome: 'ineligible',
        ...credit, ...streak,
        message: '今日未签。代签已关闭（DOUBAO_CHECKIN_BROWSER=off），请去豆包电脑版点一下',
      }
    }

    const key = accountKey(session)
    const day = localDay(now)
    const record = readDayRecord(key, { now })
    if (record?.clickedAt) {
      // 今天已经点过了：只回读状态，不重复点
      let after
      try { after = await readState(session) } catch { after = null }
      if (after?.claimed) {
        return { outcome: 'done', ...credit, ...(after.streak !== undefined ? { streak: after.streak } : streak), message: `今天已签到${after.streak ? `，连续 ${after.streak} 天` : ''}` }
      }
      return { outcome: 'failed', message: '今天已经点过签到，豆包那边还没落账；稍后会自动回查，不会重复提交' }
    }

    const runner = browser ?? browserCheckin
    const result = await runner(session, {
      reserve: async () => { writeDayRecord(key, { day, clickedAt: new Date(now ?? Date.now()).toISOString() }) },
    })

    if (result?.status === 'claimed') {
      const got = result.credit ? { credit: result.credit } : credit
      const days = result.streak ? { streak: result.streak } : streak
      return { outcome: 'claimed', ...got, ...days, message: result.message || '签到成功' }
    }
    if (result?.status === 'done') return { outcome: 'done', ...credit, ...streak, message: result.message || '今天已签到' }
    if (result?.status === 'pending') {
      // 点了但没拿到回执：回读一次状态再定
      let after
      try { after = await readState(session) } catch { after = null }
      if (after?.claimed) {
        return { outcome: 'claimed', ...credit, ...(after.streak !== undefined ? { streak: after.streak } : streak), message: '签到成功' }
      }
      return { outcome: 'failed', message: result.message || '点了签到但没等到回执，稍后会自动回查' }
    }
    if (result?.status === 'inactive') {
      return { outcome: 'ineligible', ...credit, ...streak, message: `${result.message || '活动页上没有可点的签到卡片'} 未签，请去豆包电脑版点一下` }
    }
    return { outcome: 'failed', message: result?.message || '代签失败' }
  } catch (error) {
    return { outcome: 'failed', message: String(error?.message || error).slice(0, 300) }
  }
}

export const _internal = { DETAIL_PATH, campaignGroup, readState, accountKey }
