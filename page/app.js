/**
 * 豆包工作 · 概览页
 *
 * 数据来自插件写出的同源 data.js（沙箱里发不出网络请求，只能读同源脚本）。
 * 结构：顶部指标 / 账号（卡片或紧凑行）/ 最近请求 / 模型。
 */
const $ = (id) => document.getElementById(id)
const el = (tag, cls, text) => {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text != null) node.textContent = text
  return node
}

const fmt = (n) => (Number.isFinite(n) ? Math.round(n).toLocaleString('en-US') : null)
const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches
const secs = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : '—')
const hhmm = (at) => {
  const d = new Date(at)
  if (Number.isNaN(d.getTime())) return '—'
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}
const CHANNEL_LABEL = { web: '网页', feishu: '飞书', cli: 'CLI' }

// ---------------------------------------------------------------- 设置
const settings = { hideCli: false, mergeSame: true, view: 'cards' }

function readSettings(options) {
  const saved = options?.page && typeof options.page === 'object' ? options.page : {}
  if (typeof saved.hideCli === 'boolean') settings.hideCli = saved.hideCli
  if (typeof saved.mergeSame === 'boolean') settings.mergeSame = saved.mergeSame
  if (saved.view === 'cards' || saved.view === 'compact') settings.view = saved.view
  $('set-hide-cli').checked = settings.hideCli
  $('set-merge-same').checked = settings.mergeSame
}

async function saveSettings() {
  try {
    const opts = (await window.magpie?.options?.get?.()) ?? {}
    await window.magpie?.options?.set?.({ ...opts, page: { ...settings } })
  } catch { /* 存不下不影响本次 */ }
}

// ---------------------------------------------------------------- 数字滚动
function countTo(node, value, { duration = 620 } = {}) {
  const target = value == null || value === '' ? Number.NaN : Number(value)
  if (!Number.isFinite(target)) {
    node.textContent = '—'
    node.removeAttribute('data-value')
    return
  }
  const from = Number(node.getAttribute('data-value') ?? target)
  node.setAttribute('data-value', String(target))
  if (reduceMotion() || from === target) {
    node.textContent = fmt(target)
    return
  }
  const start = performance.now()
  const tick = (now) => {
    const t = Math.min(1, (now - start) / duration)
    const eased = 1 - (1 - t) ** 3
    node.textContent = fmt(from + (target - from) * eased)
    if (t < 1) requestAnimationFrame(tick)
    else node.textContent = fmt(target)
  }
  requestAnimationFrame(tick)
}

// ---------------------------------------------------------------- 账号状态
/** 最近的一个「到期」：额度耗尽 / 活动赠送到期 / 订阅重置，取最小的。 */
function dueDaysOf(account) {
  const ds = [account.daysLeft, account.giftDays, account.resetDays].filter((d) => Number.isFinite(d))
  return ds.length ? Math.min(...ds) : null
}

function stateOf(account) {
  if (account.channel === 'cli') return 'cli'
  if (account.note) return 'expired'
  // 「快用完」只看额度还能撑几天（daysLeft）；活动赠送到期只是那部分额度没了，
  // 不该把整个账号标成快用完。
  if (Number.isFinite(account.daysLeft) && account.daysLeft <= 2) return 'tight'
  if (Number.isFinite(account.left)) return 'ok'
  return 'unread'
}

const STATE_LABEL = { ok: '正常', tight: '快用完', unread: '额度未读', expired: '需重登', cli: '本机' }

function avatarLabel(account) {
  if (account.channel === 'cli') return 'CLI'
  const name = String(account.name ?? '').trim()
  const digits = name.match(/\d{2}/)
  if (digits) return digits[0]
  const word = name.match(/[\u4e00-\u9fa5A-Za-z]/)
  return word ? word[0].toUpperCase() : '豆'
}

/**
 * 进度条：
 *   离到期还有 5 天以上  → 全绿（不用细看，还宽裕）
 *   5 天以内的          → 按剩余比例画（不写百分比，一眼看出还剩多少）
 *   2 天以内            → 红色
 */
function meterOf(account) {
  if (!Number.isFinite(account.left) || !Number.isFinite(account.total) || account.total <= 0) return null
  const ratio = Math.max(0, Math.min(1, account.left / account.total))
  const pct = Math.max(4, Math.round(ratio * 100))
  // 只看「这笔额度还能撑几天」。活动赠送到期、订阅重置都不算账户快用完 ——
  // 赠送到期只是那部分额度没了，订阅重置是额度又要补满，都跟「快用完」无关。
  const days = account.daysLeft
  if (Number.isFinite(days) && days <= 2) return { tone: 'red', width: pct }
  if (Number.isFinite(days) && days <= 5) return { tone: 'amber', width: pct }
  return { tone: 'green', width: 100 }
}

function meterNode(account) {
  const m = meterOf(account)
  if (!m) return null
  const bar = el('div', 'meter')
  bar.dataset.tone = m.tone
  bar.setAttribute('aria-hidden', 'true')
  const fill = el('i')
  fill.style.width = '0%'
  bar.append(fill)
  requestAnimationFrame(() => { fill.style.width = `${m.width}%` })
  return bar
}

/** 显示用的账号列表：按设置过滤 / 合并。 */
function visibleAccounts(snapshot) {
  const all = snapshot?.accounts ?? []
  const out = []
  for (const account of all) {
    const isCli = account.channel === 'cli'
    if (isCli && settings.hideCli) continue
    // 同一个号：默认只显示网页那张卡；关掉这个开关就两张都显示
    if (isCli && settings.mergeSame && account.sameAccount) continue
    out.push(account)
  }
  return out
}

function chanChip(channel) {
  const chip = el('span', `chan-chip ${channel}`)
  chip.textContent = CHANNEL_LABEL[channel] ?? '网页'
  return chip
}

// ---------------------------------------------------------------- 顶部指标
function renderKpis(snapshot, accounts) {
  const totals = snapshot?.totals ?? {}
  const models = snapshot?.models ?? {}
  const hist = snapshot?.hist ?? {}

  const counted = accounts.filter((a) => Number.isFinite(a.left) && Number.isFinite(a.total) && a.total > 0)
  const left = counted.length ? counted.reduce((sum, a) => sum + a.left, 0) : null
  const total = counted.length ? counted.reduce((sum, a) => sum + a.total, 0) : null
  countTo($('kpi-left'), left)
  $('kpi-left-sub').textContent = Number.isFinite(left)
    ? (Number.isFinite(total) ? `总量 ${fmt(total)}` : `${accounts.length} 个账号`)
    : '没有可读的额度'

  const alive = accounts.filter((a) => stateOf(a) !== 'expired')
  const dead = accounts.length - alive.length
  const cliCount = alive.filter((a) => a.channel === 'cli').length
  const webCount = alive.length - alive.filter((a) => a.channel === 'cli').length
  countTo($('kpi-accounts'), alive.length)
  $('kpi-accounts-sub').textContent = `网页 ${webCount} · 本机 ${cliCount}${dead ? ` · 已过期 ${dead}` : ''}`

  const ttftEl = $('kpi-ttft')
  const bars = $('ttft-bars')
  bars.textContent = ''
  if (Number.isFinite(hist.median)) {
    ttftEl.textContent = `${hist.median.toFixed(1)}s`
    const tone = hist.median <= 3 ? 'good' : hist.median <= 8 ? 'warn' : 'bad'
    ttftEl.dataset.tone = tone
    const slow = Number.isFinite(hist.slow) ? hist.slow : null
    $('kpi-ttft-sub').textContent = Number.isFinite(hist.total) && hist.total
      ? `${hist.total} 次${slow ? ` · 超 8s ${slow} 次` : ''}`
      : '样本还很少'
    const recent = (snapshot.requests ?? []).filter((r) => Number.isFinite(r.ttft)).slice(0, 14).reverse()
    const max = Math.max(8000, ...recent.map((r) => r.ttft))
    for (const item of recent) {
      const bar = el('i')
      bar.style.height = `${Math.max(10, Math.round((item.ttft / max) * 100))}%`
      bar.className = item.ttft <= 3000 ? 'fast' : item.ttft <= 8000 ? 'ok' : item.ttft <= 15000 ? 'slow' : 'very-slow'
      bar.title = `首字 ${(item.ttft / 1000).toFixed(1)}s · ${item.model}`
      bars.append(bar)
    }
  } else {
    ttftEl.textContent = '—'
    delete ttftEl.dataset.tone
    $('kpi-ttft-sub').textContent = '这个进程里还没有请求'
  }

  countTo($('kpi-models'), models.total)
  $('kpi-models-sub').textContent = Number.isFinite(models.minRate)
    ? `倍率 ${models.minRate}x – ${models.maxRate}x`
    : '倍率未读到'

  const tagline = []
  if (accounts.length) tagline.push(`${accounts.length} 个账号`)
  if (Number.isFinite(models.total)) tagline.push(`${models.total} 个模型`)
  const bad = accounts.filter((a) => stateOf(a) === 'expired').length
  if (bad) tagline.push(`${bad} 个登录已过期`)
  $('tagline').textContent = tagline.join(' · ') || '还没有账号'
}

/** 到期那句：优先「活动赠送 N 天后到期」，其次「订阅 N 天后重置」。 */
function expiryHint(account) {
  if (Number.isFinite(account.giftDays)) return account.giftDays <= 1 ? '活动赠送明天到期' : `活动赠送 ${account.giftDays} 天后到期`
  if (Number.isFinite(account.resetDays)) return account.resetDays <= 1 ? '订阅额度明天重置' : `订阅额度 ${account.resetDays} 天后重置`
  return '还没有今天的用量，算不出能撑几天'
}

// ---------------------------------------------------------------- 每日签到
async function doCheckin(uid, btn) {
  if (btn.disabled) return
  btn.disabled = true
  const old = btn.textContent
  btn.textContent = '签到中…'
  const before = globalThis.DOUBAO_OVERVIEW?.at ?? 0
  try {
    const opts = (await window.magpie?.options?.get?.()) ?? {}
    await window.magpie?.options?.set?.({ ...opts, pendingCheckin: { at: Date.now(), uid } })
    const fresh = await waitForFresh(before, { timeoutMs: 60_000, gap: 800 })
    if (fresh) render(globalThis.DOUBAO_OVERVIEW)
    else btn.textContent = old
  } catch (error) {
    btn.textContent = old
    $('snap-time').textContent = `签到失败：${String(error?.message || error).slice(0, 40)}`
  } finally {
    if (document.body.contains(btn)) btn.disabled = false
  }
}

function checkinRow(account) {
  const c = account.checkin
  if (!c) return null
  const wrap = el('div', 'row')
  wrap.append(el('dt', '', '每日签到'))
  const dd = el('dd')
  if (c.done) {
    dd.className = 'ok'
    dd.textContent = Number.isFinite(c.streak) && c.streak > 0 ? `已签 · 连续 ${c.streak} 天` : '今日已签'
  } else if (account.channel === 'cli') {
    dd.textContent = '不适用'
  } else {
    dd.className = 'warn'
    const btn = el('button', 'mini-btn', Number.isFinite(c.points) ? `签到 · 可领 ${c.points}` : '签到')
    btn.type = 'button'
    btn.addEventListener('click', () => doCheckin(account.uid, btn))
    dd.append(btn)
  }
  wrap.append(dd)
  return wrap
}

// ---------------------------------------------------------------- 账号卡片
function row(label, value, cls) {
  const wrap = el('div', 'row')
  wrap.append(el('dt', '', label))
  wrap.append(el('dd', cls ?? '', value))
  return wrap
}

function accountCard(account, index) {
  const state = stateOf(account)
  const isCli = account.channel === 'cli'
  const card = el('article', `card${state === 'tight' ? ' tight' : state === 'expired' ? ' expired' : ''}${isCli ? ' cli' : ''}`)
  card.style.animationDelay = `${Math.min(index, 8) * 40}ms`

  const chan = chanChip(account.channel)
  chan.classList.add('corner')
  card.append(chan)

  const head = el('div', 'card-head')
  const avatar = el('span', 'avatar', avatarLabel(account))
  avatar.setAttribute('aria-hidden', 'true')
  const id = el('div', 'card-id')
  id.append(el('b', 'card-name', account.name || account.uid || '账号'))
  const metaBits = []
  if (account.checkin?.done) metaBits.push('今日已签')
  else if (account.checkin) metaBits.push('今日未签')
  id.append(el('span', 'card-meta', metaBits.join(' · ') || (isCli ? '本机 CLI 账号' : '额度未读取')))
  head.append(avatar, id)
  card.append(head)

  const figure = el('div', 'card-figure')
  const hasLeft = Number.isFinite(account.left)
  figure.append(el('span', `figure${hasLeft ? '' : ' dash'}`, hasLeft ? fmt(account.left) : '—'))
  figure.append(el('span', 'figure-note',
    hasLeft && Number.isFinite(account.total) ? `/ ${fmt(account.total)}`
      : isCli ? '不占积分' : '额度未读取'))
  const badge = el('span', `badge${state === 'tight' || state === 'expired' ? ' tight' : state === 'ok' ? '' : ' quiet'}`, STATE_LABEL[state])
  figure.append(badge)
  card.append(figure)
  // 大数字右侧给右上角渠道胶囊让出一条缝，两者不再叠在一起
  figure.style.paddingRight = '56px'

  const foot = el('p', 'card-foot')
  if (isCli) foot.textContent = '本机 CLI 账号 · 不占积分额度'
  else if (state === 'expired') foot.textContent = '登录态已过期，需要重新登录这个账号'
  else if (Number.isFinite(account.daysLeft)) foot.textContent = `按今天的用量估算，还能撑 ${account.daysLeft} 天`
  else if (hasLeft) foot.textContent = expiryHint(account)
  else foot.textContent = '账号没有报出额度明细'
  card.append(foot)

  const meter = meterNode(account)
  if (meter) card.append(meter)

  const rows = el('dl', 'rows')
  if (Number.isFinite(account.gift) && account.gift > 0) {
    rows.append(row('活动赠送', `${fmt(account.gift)}${Number.isFinite(account.giftDays) ? ` · ${account.giftDays <= 1 ? '明天到期' : `${account.giftDays} 天后到期`}` : ''}`, 'warn'))
  }
  const ck = checkinRow(account)
  if (ck) rows.append(ck)
  if (account.alsoCli && settings.mergeSame) {
    rows.append(row('本机 CLI', '也登了这个号，同一个账号', ''))
  }
  if (rows.childNodes.length) {
    rows.style.marginTop = 'auto'
    card.append(rows)
  }

  if (account.note) card.append(el('p', 'tip', account.note))
  return card
}

// ---------------------------------------------------------------- 紧凑行
function compactRow(account, index) {
  const state = stateOf(account)
  const isCli = account.channel === 'cli'
  const rowEl = el('div', `crow${state === 'tight' ? ' tight' : ''}`)
  rowEl.style.animationDelay = `${Math.min(index, 12) * 18}ms`

  const avatar = el('span', 'avatar', avatarLabel(account))
  avatar.setAttribute('aria-hidden', 'true')

  const who = el('div', 'who')
  who.append(el('b', '', account.name || account.uid || '账号'))
  who.append(chanChip(account.channel))

  const nums = el('div', 'nums')
  const hasLeft = Number.isFinite(account.left)
  nums.append(el('b', '', hasLeft ? fmt(account.left) : '—'))
  if (hasLeft && Number.isFinite(account.total)) nums.append(el('i', '', ` / ${fmt(account.total)}`))
  else if (isCli) nums.append(el('i', '', ' 不占积分'))

  const meter = meterNode(account) ?? el('span')

  const giftDue = Number.isFinite(account.giftDays) ? account.giftDays : null
  const tone = Number.isFinite(account.daysLeft) && account.daysLeft <= 2 ? ' red'
    : Number.isFinite(account.daysLeft) && account.daysLeft <= 5 ? ' amber' : ''
  const days = el('span', `days${tone}`, isCli
    ? '不占积分'
    : Number.isFinite(account.daysLeft)
      ? `还能撑 ${account.daysLeft} 天`
      : giftDue !== null ? `赠送 ${giftDue} 天后到期` : '—')

  // 最后一列只放一样东西：能签就放按钮，否则放状态徽章 —— 不再两个挤一格
  let tail
  const canSign = !isCli && account.checkin && !account.checkin.done && state !== 'expired'
  if (canSign) {
    const btn = el('button', 'mini-btn', Number.isFinite(account.checkin.points) ? `签到 +${account.checkin.points}` : '签到')
    btn.type = 'button'
    btn.addEventListener('click', () => doCheckin(account.uid, btn))
    tail = btn
  } else {
    tail = el('span', `badge${state === 'tight' || state === 'expired' ? ' tight' : state === 'ok' ? '' : ' quiet'}`, STATE_LABEL[state])
  }

  rowEl.append(avatar, who, nums, meter, days, tail)
  return rowEl
}

function renderAccounts(snapshot, accounts) {
  const grid = $('account-grid')
  grid.textContent = ''
  grid.classList.toggle('compact', settings.view === 'compact')

  const alive = accounts.filter((a) => stateOf(a) !== 'expired')
    .slice()
    .sort((a, b) => (a.daysLeft ?? Number.POSITIVE_INFINITY) - (b.daysLeft ?? Number.POSITIVE_INFINITY))
  const dead = accounts.filter((a) => stateOf(a) === 'expired')

  $('acc-count').textContent = String(alive.length)
  if (!alive.length && !dead.length) {
    grid.append(el('p', 'empty-card', '还没有账号。先在 magpie 里登录一次豆包工作。'))
    return
  }

  if (settings.view === 'compact') {
    alive.forEach((account, i) => grid.append(compactRow(account, i)))
  } else {
    alive.forEach((account, i) => grid.append(accountCard(account, i)))
  }

  if (dead.length) {
    const note = el('p', 'dead-note')
    note.append(el('span', 'dead-label', `${dead.length} 个账号登录态已过期`))
    note.append(el('span', 'dead-list', dead.map((a) => a.name || a.uid).join('、')))
    grid.append(note)
  }
}

// ---------------------------------------------------------------- 最近请求
function ttftClass(ms) {
  if (!Number.isFinite(ms)) return { cls: '', text: '—' }
  const s = ms / 1000
  const cls = s <= 3 ? 'fast' : s <= 8 ? 'ok' : s <= 15 ? 'slow' : 'very-slow'
  return { cls, text: `${s.toFixed(1)}s` }
}

function modelTone(name) {
  const n = String(name)
  if (/DeepSeek/i.test(n)) return 'var(--accent)'
  if (/豆包|Doubao/i.test(n)) return 'var(--green)'
  if (/GLM/i.test(n)) return 'var(--amber)'
  if (/Kimi/i.test(n)) return 'color-mix(in srgb, var(--accent) 62%, var(--muted))'
  if (/Qwen/i.test(n)) return 'color-mix(in srgb, var(--amber) 70%, var(--muted))'
  return 'var(--muted)'
}

function renderRequests(snapshot) {
  const host = $('req-rows')
  host.textContent = ''
  const rows = Array.isArray(snapshot?.requests) ? snapshot.requests : []
  $('req-count').textContent = String(rows.length)

  if (!rows.length) {
    const empty = el('div', 'tr empty-row', '这个进程里还没有请求记录。用一次模型再回来看，首字延迟就会出现在这里。')
    empty.setAttribute('role', 'row')
    host.append(empty)
    return
  }

  for (const item of rows.slice(0, 20)) {
    const tr = el('div', 'tr body')
    tr.setAttribute('role', 'row')

    const time = el('time', '', hhmm(item.at))
    time.setAttribute('role', 'cell')

    const model = el('div', 'model')
    model.setAttribute('role', 'cell')
    const dot = el('i', 'dot')
    dot.style.background = modelTone(item.model)
    dot.setAttribute('aria-hidden', 'true')
    model.append(dot, el('span', '', item.model || '未知模型'))

    const chan = el('span', `chan${item.chan === 'cli' ? ' cli' : ''}`, item.chan === 'cli' ? '本机' : '网页')
    chan.setAttribute('role', 'cell')

    const ttft = ttftClass(item.ttft)
    const ttftCell = el('span', `r ttft ${ttft.cls}`, ttft.text)
    ttftCell.setAttribute('role', 'cell')

    const dur = el('span', 'r dur', secs(item.dur))
    dur.setAttribute('role', 'cell')

    const res = el('span', `r res ${item.res === 'ok' ? 'ok' : 'bad'}`)
    res.setAttribute('role', 'cell')
    if (item.res === 'ok') {
      res.setAttribute('aria-label', '成功')
      const ok = el('i', 'okdot')
      ok.setAttribute('aria-hidden', 'true')
      res.append(ok)
    } else {
      res.textContent = item.note || '失败'
    }

    tr.append(time, model, chan, ttftCell, dur, res)
    host.append(tr)
  }
}

// ---------------------------------------------------------------- 模型
function renderRates(snapshot) {
  const host = $('rates')
  host.textContent = ''
  const rates = snapshot?.rates
  if (!Array.isArray(rates) || !rates.length) {
    $('model-count').textContent = '0'
    host.append(el('p', 'empty-card', '还没有读到模型倍率，要等某个账号的模型菜单拉取成功。'))
    return
  }
  $('model-count').textContent = String(rates.length)
  const missing = rates.filter((x) => !Number.isFinite(x.rate)).length
  $('kpi-models-sub').textContent = missing
    ? `倍率 ${Math.min(...rates.filter((x) => Number.isFinite(x.rate)).map((x) => x.rate))}x 起 · ${missing} 个未读到`
    : $('kpi-models-sub').textContent
  const sorted = rates.slice().sort((a, b) => (a.rate ?? 99) - (b.rate ?? 99))
  const known = sorted.filter((x) => Number.isFinite(x.rate))
  const unknown = sorted.filter((x) => !Number.isFinite(x.rate))

  known.forEach((item, i) => {
    const chip = el('span', `rate${item.chan === 'cli' ? ' cli' : ''}${item.rate === 0 ? ' free' : ''}`)
    chip.style.animationDelay = `${Math.min(i, 20) * 18}ms`
    chip.append(el('span', 'n', item.name))
    chip.append(el('span', 'r', item.rate === 0 ? '免费' : `${item.rate}x`))
    host.append(chip)
  })

  if (unknown.length) {
    // 只有 CLI 登录态时，CLI 不给倍率、网页菜单里也没同名项 —— 单独收一组说清楚
    const note = el('div', 'rate-unknown')
    note.append(el('span', 'rate-unknown-label', `${unknown.length} 个模型暂时读不到倍率`))
    note.append(el('span', 'rate-unknown-list', unknown.map((x) => x.name).join('、')))
    host.append(note)
  }
}

// ---------------------------------------------------------------- 快照
function stamp(at) {
  const date = new Date(at ?? Date.now())
  const p = (n) => String(n).padStart(2, '0')
  $('snap-time').textContent = `${date.getFullYear()}/${p(date.getMonth() + 1)}/${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

function render(snapshot) {
  const accounts = visibleAccounts(snapshot)
  renderKpis(snapshot, accounts)
  renderAccounts(snapshot, accounts)
  renderRequests(snapshot)
  renderRates(snapshot)
  stamp(snapshot?.at)
}

// ---------------------------------------------------------------- 刷新
function reloadData() {
  return new Promise((resolve) => {
    const tag = document.createElement('script')
    tag.src = `data.js?_=${Date.now()}`
    tag.onload = () => { tag.remove(); resolve(true) }
    tag.onerror = () => { tag.remove(); resolve(false) }
    document.head.append(tag)
  })
}

async function waitForFresh(before, { timeoutMs = 40_000, gap = 400 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, gap))
    await reloadData()
    if ((globalThis.DOUBAO_OVERVIEW?.at ?? 0) > before) return true
  }
  return false
}

/**
 * 自动同步：插件一有变化就会重写 data.js，页面这边定时读那个同源脚本
 * （本机文件，不是网络请求，很便宜）。读到新的时间戳就重画。
 */
function startAutoSync() {
  const every = 3_000
  let tick = 0
  setInterval(async () => {
    if (document.hidden) return
    tick += 1
    const before = globalThis.DOUBAO_OVERVIEW?.at ?? 0
    await reloadData()
    const after = globalThis.DOUBAO_OVERVIEW?.at ?? 0
    if (after > before) render(globalThis.DOUBAO_OVERVIEW)
    else if (tick % 20 === 0) stamp(globalThis.DOUBAO_OVERVIEW?.at)
  }, every)
  document.addEventListener('visibilitychange', async () => {
    if (document.hidden) return
    const before = globalThis.DOUBAO_OVERVIEW?.at ?? 0
    await reloadData()
    if ((globalThis.DOUBAO_OVERVIEW?.at ?? 0) > before) render(globalThis.DOUBAO_OVERVIEW)
  })
}

function wireRefresh() {
  const btn = $('refresh')
  btn.addEventListener('click', async () => {
    if (btn.classList.contains('busy')) return
    btn.classList.add('busy')
    document.querySelector('.page').classList.add('refreshing')
    const before = globalThis.DOUBAO_OVERVIEW?.at ?? 0
    try {
      const opts = (await window.magpie?.options?.get?.()) ?? {}
      // forceModels：让插件跳过模型清单的 10 分钟缓存，重新去上游拉一次倍率
      await window.magpie?.options?.set?.({ ...opts, pendingRefresh: { at: Date.now(), forceModels: true } })
      const fresh = await waitForFresh(before)
      if (fresh) render(globalThis.DOUBAO_OVERVIEW)
      else $('snap-time').textContent = '还在取数据，稍后再点一次'
    } catch (error) {
      $('snap-time').textContent = `刷新失败：${String(error?.message || error).slice(0, 30)}`
    } finally {
      document.querySelector('.page').classList.remove('refreshing')
      btn.classList.remove('busy')
    }
  })
}

function wireSettings() {
  const pop = $('settings-pop')
  const btn = $('settings-btn')
  btn.addEventListener('click', () => {
    const open = pop.hidden
    pop.hidden = !open
    btn.setAttribute('aria-expanded', String(open))
  })
  document.addEventListener('click', (event) => {
    if (pop.hidden) return
    if (pop.contains(event.target) || btn.contains(event.target)) return
    pop.hidden = true
    btn.setAttribute('aria-expanded', 'false')
  })

  $('set-hide-cli').addEventListener('change', (e) => {
    settings.hideCli = e.target.checked
    saveSettings()
    render(globalThis.DOUBAO_OVERVIEW)
  })
  $('set-merge-same').addEventListener('change', (e) => {
    settings.mergeSame = e.target.checked
    saveSettings()
    render(globalThis.DOUBAO_OVERVIEW)
  })
  for (const seg of document.querySelectorAll('.seg button')) {
    seg.addEventListener('click', () => {
      settings.view = seg.dataset.view
      for (const other of document.querySelectorAll('.seg button')) {
        other.setAttribute('aria-pressed', String(other === seg))
      }
      saveSettings()
      render(globalThis.DOUBAO_OVERVIEW)
    })
  }
}

// ---------------------------------------------------------------- 启动
async function main() {
  wireRefresh()
  wireSettings()
  startAutoSync()
  try {
    const snapshot = globalThis.DOUBAO_OVERVIEW
    if (!snapshot) throw new Error('没有快照')
    render(snapshot)
  } catch {
    $('tagline').textContent = '插件还没有写出快照 · 打开 magpie 的豆包工作页即可生成'
  }

  if (window.magpie?.ready) {
    const theme = await window.magpie.ready
    const apply = (t) => {
      document.documentElement.dataset.theme = t.dark ? 'dark' : 'light'
      document.documentElement.dataset.magpieTheme = '1'
    }
    apply(theme)
    window.magpie.onTheme?.(apply)
    try {
      readSettings(await window.magpie.options.get())
      render(globalThis.DOUBAO_OVERVIEW)
    } catch { /* 读不到按默认 */ }
  } else {
    const seg = document.querySelector('.seg')
    seg.hidden = true
    const btn = el('button', 'refresh', '深色')
    btn.type = 'button'
    btn.addEventListener('click', () => {
      const dark = document.documentElement.dataset.theme !== 'dark'
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      btn.textContent = dark ? '浅色' : '深色'
    })
    document.querySelector('.hero-r').append(btn)
  }
}

main()
