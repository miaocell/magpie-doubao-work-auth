/**
 * 概览页的数据快照：把插件手里现成的东西（账号、额度缓存、流水、ACP 状态）
 * 压成页面直接能画的一份 JSON。
 *
 * 这里不主动打上游——额度用 session 上已有的缓存（usage() 那套 30 秒缓存），
 * 没缓存就是没数据，页面自己显示「—」。页面上的「刷新」再触发一次真正的取数。
 */

/** 从 normalizeQuota 的 windows 里挑出页面要的几个数。 */
export function summarizeWindows(windows = []) {
  const list = Array.isArray(windows) ? windows : []
  const hasCount = (w) => Number.isFinite(w?.limit) && Number.isFinite(w?.amount)
  const main = list.find((w) => hasCount(w) && /订阅|套餐/.test(String(w.name ?? '')))
    ?? list.find((w) => hasCount(w))
  const giftWindow = list.find((w) => /活动赠送|赠送/.test(String(w.name ?? '')) && (w.runsOut !== undefined || w.limit !== undefined))
  const checkinWindow = list.find((w) => /每日签到/.test(String(w.name ?? '')))

  const left = main ? Math.max(0, main.limit - main.amount) : null
  const total = main ? main.limit : null

  // 订阅额度多少天后重置（resetsAt）
  let resetDays = null
  if (main?.resetsAt) {
    const days = Math.ceil((new Date(main.resetsAt).getTime() - Date.now()) / 86_400_000)
    if (Number.isFinite(days) && days >= 0) resetDays = days
  }

  let gift = null
  let giftDays = null
  if (giftWindow) {
    if (Number.isFinite(giftWindow.runsOut)) gift = giftWindow.runsOut
    else if (Number.isFinite(giftWindow.amount)) gift = giftWindow.amount
    const until = giftWindow.runsOutAt
    if (until) {
      const days = Math.ceil((new Date(until).getTime() - Date.now()) / 86_400_000)
      if (Number.isFinite(days) && days >= 0) giftDays = days
    }
  }

  const checkinText = String(checkinWindow?.name ?? '')
  const checkin = checkinWindow
    ? {
      // 签到过了就是过了：窗口名里写「今日已签」，usedNote 也写「已领取」，
      // 两处任一命中都算（上游文案改过一次，只认一处会漏）。
      done: /已签/.test(checkinText) || String(checkinWindow.usedNote ?? '').includes('已领'),
      streak: Number.isFinite(checkinWindow.streak) ? checkinWindow.streak : null,
      // 还没签时窗口里写着「可领 200 额度」（credit）；能不能领、领多少，页面直接显示这个
      ...(Number.isFinite(checkinWindow.credit) ? { points: checkinWindow.credit } : {}),
    }
    : null

  return { left, total, gift, giftDays, resetDays, checkin }
}

/** 首字延迟直方图：每 3 秒一档，最后一档 21s+。 */
export function histogramOf(ttfts) {
  const edges = [0, 3, 6, 9, 12, 15, 18, 21]
  const counts = edges.map(() => 0)
  let n = 0
  const values = []
  for (const ms of ttfts) {
    if (!Number.isFinite(ms)) continue
    const seconds = ms / 1000
    let bucket = edges.length - 1
    for (let i = 0; i < edges.length; i++) {
      if (seconds < edges[i] + 3 || i === edges.length - 1) { bucket = i; break }
    }
    counts[bucket] += 1
    n += 1
    values.push(seconds)
  }
  values.sort((a, b) => a - b)
  const median = n ? values[Math.floor(n / 2)] : null
  const p90 = n ? values[Math.min(n - 1, Math.floor(n * 0.9))] : null
  // 「慢」的口径固定在 8 秒：超过这个数用户就会觉得卡（大家反馈的也是这个量级）
  const slow = values.filter((v) => v > 8).length
  return { edges, counts, overFrom: 12, median, p90, slow, total: n }
}

/**
 * @param {object} input
 * @param {Array} input.accounts  由插件宿主整理好的账号条目（已带 quota 摘要）
 * @param {Array} input.requests  ledger.list() 的原始条目
 * @param {object} [input.acp]     { sessions, idleMs, hardMs, fallback }
 * @param {Array} [input.models]  [{ id, name, rate, context, chan }]（只用于统计）
 */
export function buildSnapshot({ accounts = [], requests = [], acp = {}, models = [], now = Date.now() } = {}) {
  const rows = accounts.map((account) => {
    const q = account.quota ?? {}
    const left = Number.isFinite(q.left) ? q.left : null
    const total = Number.isFinite(q.total) ? q.total : null
    const daysLeft = Number.isFinite(left) && Number.isFinite(account.today) && account.today > 0
      ? Math.max(1, Math.round(left / account.today))
      : null
    return {
      uid: String(account.uid ?? ''),
      name: String(account.name ?? account.uid ?? '账号'),
      channel: account.channel === 'cli' ? 'cli' : account.channel === 'feishu' ? 'feishu' : 'web',
      alsoCli: account.alsoCli === true,
      sameAccount: account.sameAccount === true,
      left, total, today: Number.isFinite(account.today) ? account.today : null,
      gift: q.gift ?? null, giftDays: q.giftDays ?? null, resetDays: q.resetDays ?? null,
      checkin: q.checkin ?? null,
      daysLeft,
      ...(account.note ? { note: String(account.note) } : {}),
      burn: Array.isArray(account.burn) ? account.burn : null,
    }
  })

  // 只有总量大于 0 才算「读到了额度」：免费体验账号会回 0/0，那种不算
  const withCount = rows.filter((r) => Number.isFinite(r.left) && Number.isFinite(r.total) && r.total > 0)
  const totals = {
    left: withCount.length ? withCount.reduce((sum, r) => sum + r.left, 0) : null,
    total: withCount.length ? withCount.reduce((sum, r) => sum + r.total, 0) : null,
    gift: rows.reduce((sum, r) => (Number.isFinite(r.gift) ? sum + r.gift : sum), 0) || null,
    giftDays: rows.map((r) => r.giftDays).filter((d) => Number.isFinite(d)).sort((a, b) => a - b)[0] ?? null,
  }

  const recent = requests.slice(-60).reverse().map((r) => ({
    at: r.at, model: r.model, chan: r.chan, dur: r.dur, ttft: r.ttft, res: r.res, cost: r.cost, note: r.note,
  }))

  const hist = histogramOf(requests.map((r) => r.ttft))
  const todayStart = new Date(); todayStart.setHours(0, 0, 0, 0)
  const todayRows = requests.filter((r) => r.at >= todayStart.getTime())

  return {
    at: now,
    accounts: rows.sort((a, b) => (a.daysLeft ?? 1e9) - (b.daysLeft ?? 1e9)),
    // 页面上的倍率条：同一份模型在网页和 ACP 各有一条，展示时只留一条
    // （名字去掉「 · ACP」，优先网页那版的倍率，没有就用 ACP 抄来的）
    rates: rateStrip(models),
    totals,
    requests: recent,
    hist,
    day: {
      requests: todayRows.length,
      ok: todayRows.filter((r) => r.res === 'ok').length,
      error: todayRows.filter((r) => r.res !== 'ok').length,
    },
    acp: {
      sessions: Number.isFinite(acp.sessions) ? acp.sessions : null,
      idleMs: acp.idleMs ?? null,
      hardMs: acp.hardMs ?? null,
      fallback: Boolean(acp.fallback),
    },
    models: {
      // total 跟页面上「模型」那一栏的条数保持一致（按名字去重后的），
      // 否则会出现「可用模型 29」但下面只列了 22 个。
      total: rateStrip(models).length || null,
      web: models.filter((m) => m.chan !== 'cli').length || null,
      cli: models.filter((m) => m.chan === 'cli').length || null,
      minRate: rateRange(models).min,
      maxRate: rateRange(models).max,
      noRate: models.filter((m) => !Number.isFinite(m.rate)).length,
    },
  }
}

function rateRange(models) {
  const rates = models.map((m) => Number(m.rate)).filter((n) => Number.isFinite(n) && n > 0)
  if (!rates.length) return { min: null, max: null }
  return { min: Math.min(...rates), max: Math.max(...rates) }
}


/**
 * 把快照写成页面能直接读的一个脚本。
 *
 * 为什么不走 fetch：magpie 的页面跑在 `connect-src 'none'` 的沙箱里，任何网络请求
 * 都发不出去。它唯一能读本机数据的方式就是同源的静态脚本，所以快照落成一个
 * `<script>`：页面里 `globalThis.DOUBAO_OVERVIEW` 就是这份数据。
 */
export function snapshotScript(snapshot) {
  const json = JSON.stringify(snapshot ?? {})
  // 数据里可能有 `</script>` 之类的字样（模型名、错误文案），转义一下免得提前闭合标签
  const safe = json.replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')
  return `/* 由插件生成，页面只读；不要手改 */\nglobalThis.DOUBAO_OVERVIEW = ${safe}\n`
}

/**
 * 倍率条：每个模型一条，名字去掉「 · ACP」后缀，同一个模型只留一次。
 * 网页那条优先（倍率来自上游菜单），后来 ACP 那条只补漏。
 */
export function rateStrip(models = []) {
  const seen = new Map()
  const clean = (name) => String(name ?? '').replace(/\s*·\s*ACP\s*$/i, '').trim()
  for (const model of models) {
    const name = clean(model?.name)
    if (!name) continue
    const rate = Number.isFinite(model?.rate) ? model.rate : null
    const chan = model?.chan === 'cli' ? 'cli' : 'web'
    const prev = seen.get(name)
    // 网页那条优先；同为网页/CLI 时保留有倍率的那条
    if (!prev || (prev.chan === 'cli' && chan === 'web') || (prev.rate === null && rate !== null)) {
      seen.set(name, { name, rate, chan })
    }
  }
  // 有倍率的排前面（按倍率升序），没有的（只有 CLI 能给、菜单没这名字）排最后
  const list = [...seen.values()]
  const withRate = list.filter((x) => Number.isFinite(x.rate)).sort((a, b) => a.rate - b.rate)
  const without = list.filter((x) => !Number.isFinite(x.rate)).sort((a, b) => a.name.localeCompare(b.name, 'zh'))
  return [...withRate, ...without]
}
