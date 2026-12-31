/**
 * 豆包工作 · 概览页
 *
 * 数据来自插件写出的同源 data.js（沙箱里发不出网络请求）。
 * 页面只负责画：账号卡片、合计指标、倍率条。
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

// ---------------------------------------------------------------- 数字滚动
/**
 * 数字从旧值滚到新值。只在第一次渲染或值变大时滚，避免每次重画都跳一下。
 */
function countTo(node, value, { duration = 620 } = {}) {
  // 注意 Number(null) 是 0 不是 NaN：null 要走「没有数据」那支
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

// ---------------------------------------------------------------- 状态归类
/**
 * 每个账号算一个状态：
 *   ok        额度可读且宽裕
 *   tight     额度可读但撑不了两天
 *   unread    登录在、但没读到额度（免费体验、或上游没给）
 *   expired   登录态过期
 *   cli       本机 CLI 账号（不报积分）
 */
function stateOf(account) {
  if (account.channel === 'cli') return 'cli'
  if (account.note) return 'expired'
  if (Number.isFinite(account.daysLeft) && account.daysLeft <= 2) return 'tight'
  if (Number.isFinite(account.left)) return 'ok'
  return 'unread'
}

const CHANNEL_LABEL = { web: '网页', feishu: '飞书', cli: '本机 CLI' }
const STATE_LABEL = { ok: '正常', tight: '快用完', unread: '额度未读', expired: '需重登', cli: '本机' }

function avatarLabel(account) {
  if (account.channel === 'cli') return 'CLI'
  const name = String(account.name ?? '').trim()
  const digits = name.match(/\d{2}/)
  if (digits) return digits[0]
  const word = name.match(/[\u4e00-\u9fa5A-Za-z]/)
  return word ? word[0].toUpperCase() : '豆'
}

// ---------------------------------------------------------------- 顶部指标
function renderKpis(snapshot) {
  const accounts = snapshot?.accounts ?? []
  const totals = snapshot?.totals ?? {}
  const models = snapshot?.models ?? {}

  countTo($('kpi-left'), totals.left)
  $('kpi-left-sub').textContent = Number.isFinite(totals.left)
    ? (Number.isFinite(totals.total) ? `总量 ${fmt(totals.total)}` : `${accounts.length} 个账号`)
    : '没有可读的额度'

  const webCount = accounts.filter((a) => a.channel !== 'cli').length
  const cliCount = accounts.filter((a) => a.channel === 'cli').length
  countTo($('kpi-accounts'), accounts.length)
  $('kpi-accounts-sub').textContent = `网页 ${webCount} · 本机 ${cliCount}`

  if (Number.isFinite(totals.gift) && totals.gift > 0) {
    $('kpi-gift').textContent = Number.isFinite(totals.giftDays)
      ? (totals.giftDays <= 1 ? '明天' : `${totals.giftDays} 天后`)
      : '—'
    $('kpi-gift-sub').textContent = `赠送 ${fmt(totals.gift)} 额度`
  } else {
    $('kpi-gift').textContent = '—'
    $('kpi-gift-sub').textContent = '没有活动赠送'
  }

  countTo($('kpi-models'), models.total)
  $('kpi-models-sub').textContent = Number.isFinite(models.minRate)
    ? `倍率 ${models.minRate}x – ${models.maxRate}x`
    : '倍率未读到'

  const tagline = []
  if (accounts.length) tagline.push(`${accounts.length} 个账号`)
  if (Number.isFinite(models.total)) tagline.push(`${models.total} 个模型`)
  const bad = accounts.filter((a) => stateOf(a) === 'expired').length
  if (bad) tagline.push(`${bad} 个需要重新登录`)
  $('tagline').textContent = tagline.join(' · ') || '还没有账号'
}

// ---------------------------------------------------------------- 账号卡片
function row(label, value, cls) {
  const wrap = el('div', 'row')
  wrap.append(el('dt', '', label))
  const dd = el('dd', cls ?? '', value)
  wrap.append(dd)
  return wrap
}

function accountCard(account, index) {
  const state = stateOf(account)
  const card = el('article', `card${state === 'tight' ? ' tight' : state === 'expired' ? ' expired' : ''}`)
  card.style.animationDelay = `${Math.min(index, 8) * 40}ms`

  const head = el('div', 'card-head')
  const avatar = el('span', 'avatar', avatarLabel(account))
  avatar.setAttribute('aria-hidden', 'true')
  const id = el('div', 'card-id')
  id.append(el('b', 'card-name', account.name || account.uid || '账号'))
  const meta = [CHANNEL_LABEL[account.channel] ?? '网页']
  if (account.checkin?.done) meta.push('今日已签')
  else if (account.checkin) meta.push('今日未签')
  id.append(el('span', 'card-meta', meta.join(' · ')))
  const badge = el('span', `badge${state === 'tight' || state === 'expired' ? ' tight' : state === 'ok' ? '' : ' quiet'}`, STATE_LABEL[state])
  head.append(avatar, id, badge)

  const figure = el('div', 'card-figure')
  const hasLeft = Number.isFinite(account.left)
  figure.append(el('span', `figure${hasLeft ? '' : ' dash'}`, hasLeft ? fmt(account.left) : '—'))
  figure.append(el('span', 'figure-note',
    hasLeft && Number.isFinite(account.total) ? `/ ${fmt(account.total)}`
      : state === 'cli' ? '不占积分' : '额度未读取'))

  const foot = el('p', 'card-foot')
  if (state === 'cli') foot.textContent = '本机 CLI 账号 · 不占积分额度'
  else if (state === 'expired') foot.textContent = '登录态已过期，需要重新登录这个账号'
  else if (Number.isFinite(account.daysLeft)) foot.textContent = `按今天的用量估算，还能撑 ${account.daysLeft} 天`
  else foot.textContent = '账号没有报出额度明细'

  card.append(head, figure, foot)

  if (Number.isFinite(account.left) && Number.isFinite(account.total) && account.total > 0) {
    const meter = el('div', 'meter')
    const fill = el('i')
    fill.style.width = '0%'
    meter.append(fill)
    card.append(meter)
    // 下一帧再设宽度，让过渡跑起来
    requestAnimationFrame(() => {
      fill.style.width = `${Math.max(2, Math.round((account.left / account.total) * 100))}%`
    })
  }

  const rows = el('dl', 'rows')
  if (Number.isFinite(account.gift) && account.gift > 0) {
    rows.append(row('活动赠送', `${fmt(account.gift)}${Number.isFinite(account.giftDays) ? ` · ${account.giftDays <= 1 ? '明天到期' : `${account.giftDays} 天后到期`}` : ''}`, 'warn'))
  }
  if (account.checkin) {
    const c = account.checkin
    const text = c.done
      ? (Number.isFinite(c.streak) && c.streak > 0 ? `已签 · 连续 ${c.streak} 天` : '今日已签')
      : (Number.isFinite(c.points) ? `未签 · 可领 ${c.points} 额度` : '今日未签')
    rows.append(row('每日签到', text, c.done ? 'ok' : 'warn'))
  }
  if (Number.isFinite(account.daysLeft)) {
    rows.append(row('可撑天数', `${account.daysLeft} 天`, account.daysLeft <= 2 ? 'bad' : ''))
  }
  if (rows.childNodes.length) {
    rows.style.marginTop = 'auto'
    card.append(rows)
  }

  if (account.note) card.append(el('p', 'tip', account.note))
  return card
}

function renderAccounts(snapshot, filter = 'all') {
  const grid = $('account-grid')
  grid.textContent = ''
  const all = snapshot?.accounts ?? []
  const list = all
    .filter((a) => (filter === 'all' ? true : filter === 'cli' ? a.channel === 'cli' : a.channel !== 'cli'))
    .slice()
    .sort((a, b) => (a.daysLeft ?? Number.POSITIVE_INFINITY) - (b.daysLeft ?? Number.POSITIVE_INFINITY))

  $('acc-count').textContent = String(list.length)
  if (!list.length) {
    grid.append(el('p', 'empty-card', all.length ? '这个筛选下没有账号。' : '还没有账号。先在 magpie 里登录一次豆包工作。'))
    return
  }
  list.forEach((account, i) => grid.append(accountCard(account, i)))
}

// ---------------------------------------------------------------- 倍率条
function renderRates(snapshot) {
  const strip = $('rate-strip')
  strip.textContent = ''
  const rates = snapshot?.rates
  if (!Array.isArray(rates) || !rates.length) {
    strip.append(el('span', 'rate-chip', '还没有读到倍率（要等账号的模型菜单拉取成功）'))
    return
  }
  const sorted = rates.slice().sort((a, b) => (a.rate ?? 99) - (b.rate ?? 99))
  sorted.forEach((item, i) => {
    const chip = el('span', `rate-chip${item.chan === 'cli' ? ' cli' : ''}`)
    chip.style.animationDelay = `${Math.min(i, 12) * 26}ms`
    chip.append(el('span', 'n', item.name))
    chip.append(el('span', 'r', Number.isFinite(item.rate) ? `${item.rate}x` : '—'))
    strip.append(chip)
  })
}

// ---------------------------------------------------------------- 快照
function stamp(at) {
  const date = new Date(at ?? Date.now())
  const p = (n) => String(n).padStart(2, '0')
  $('snap-time').textContent = `${date.getFullYear()}/${p(date.getMonth() + 1)}/${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

function render(snapshot, filter) {
  renderKpis(snapshot)
  renderAccounts(snapshot, filter)
  renderRates(snapshot)
  stamp(snapshot?.at)
}

// ---------------------------------------------------------------- 筛选滑块
let currentFilter = 'all'
function wireSeg() {
  const buttons = [...document.querySelectorAll('.seg button')]
  const thumb = $('seg-thumb')
  const place = () => {
    const active = buttons.find((b) => b.getAttribute('aria-selected') === 'true') ?? buttons[0]
    if (!active) return
    thumb.style.width = `${active.offsetWidth}px`
    thumb.style.transform = `translateX(${active.offsetLeft - 3}px)`
  }
  for (const button of buttons) {
    button.addEventListener('click', () => {
      currentFilter = button.dataset.filter
      for (const other of buttons) other.setAttribute('aria-selected', String(other === button))
      place()
      renderAccounts(globalThis.DOUBAO_OVERVIEW, currentFilter)
    })
  }
  // 字体加载完宽度会变，窗口变化也跟着重算
  requestAnimationFrame(place)
  addEventListener('resize', place)
  document.fonts?.ready?.then(place).catch(() => {})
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

async function waitForFresh(before, { timeoutMs = 30_000, gap = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, gap))
    await reloadData()
    if ((globalThis.DOUBAO_OVERVIEW?.at ?? 0) > before) return true
  }
  return false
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
      await window.magpie?.options?.set?.({ ...opts, pendingRefresh: { at: Date.now() } })
      const fresh = await waitForFresh(before)
      if (fresh) {
        render(globalThis.DOUBAO_OVERVIEW, currentFilter)
      } else {
        $('snap-time').textContent = '还在取额度，稍后再点一次'
      }
    } catch (error) {
      $('snap-time').textContent = `刷新失败：${String(error?.message || error).slice(0, 30)}`
    } finally {
      document.querySelector('.page').classList.remove('refreshing')
      btn.classList.remove('busy')
    }
  })
}

// ---------------------------------------------------------------- 启动
async function main() {
  wireSeg()
  wireRefresh()
  try {
    const snapshot = globalThis.DOUBAO_OVERVIEW
    if (!snapshot) throw new Error('没有快照')
    render(snapshot, currentFilter)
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
    // magpie 那边可能在我们打开之前就写好了新快照：进来先对一次
    const at = globalThis.DOUBAO_OVERVIEW?.at
    if (at && Date.now() - at > 60_000) {
      const fresh = await reloadData()
      if (fresh) render(globalThis.DOUBAO_OVERVIEW, currentFilter)
    }
  } else {
    const btn = el('button', 'refresh', '深色')
    btn.type = 'button'
    btn.addEventListener('click', () => {
      const dark = document.documentElement.dataset.theme !== 'dark'
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      btn.textContent = dark ? '浅色' : '深色'
    })
    btn.style.marginLeft = '8px'
    document.querySelector('.hero-r').append(btn)
  }
}

main()
