/**
 * 豆包工作 · 概览页
 *
 * 数据来自插件写出的同源 data.js（沙箱里发不出网络请求）。
 * 三块内容：账号卡片、最近请求（重点看首字延迟）、模型倍率。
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

// ---------------------------------------------------------------- 数字滚动
function countTo(node, value, { duration = 620 } = {}) {
  // Number(null) 是 0 不是 NaN：null 要走「没有数据」那支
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
  const hist = snapshot?.hist ?? {}

  countTo($('kpi-left'), totals.left)
  $('kpi-left-sub').textContent = Number.isFinite(totals.left)
    ? (Number.isFinite(totals.total) ? `总量 ${fmt(totals.total)}` : `${accounts.length} 个账号`)
    : '没有可读的额度'

  // 过期的账号不收进这张大数字（卡片里也不给它位置），单独在副标题里说
  const alive = accounts.filter((a) => stateOf(a) !== 'expired')
  const dead = accounts.length - alive.length
  const cliCount = alive.filter((a) => a.channel === 'cli' || a.alsoCli).length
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
    // 小柱：按时间顺序取最近几次的首字，直观看出有没有越来越慢
    const recent = (snapshot.requests ?? []).filter((r) => Number.isFinite(r.ttft)).slice(0, 14).reverse()
    const max = Math.max(8000, ...recent.map((r) => r.ttft))
    for (const item of recent) {
      const bar = el('i')
      bar.style.height = `${Math.max(10, Math.round((item.ttft / max) * 100))}%`
      bar.style.animationDelay = `${60}ms`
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

// ---------------------------------------------------------------- 账号卡片
function row(label, value, cls) {
  const wrap = el('div', 'row')
  wrap.append(el('dt', '', label))
  wrap.append(el('dd', cls ?? '', value))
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
  if (account.alsoCli) meta.push('本机 CLI 也登了这个号')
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
  else if (hasLeft) foot.textContent = '还没有今天的用量，算不出能撑几天'
  else foot.textContent = '账号没有报出额度明细'

  card.append(head, figure, foot)

  if (Number.isFinite(account.left) && Number.isFinite(account.total) && account.total > 0) {
    const meter = el('div', 'meter')
    const fill = el('i')
    fill.style.width = '0%'
    meter.append(fill)
    card.append(meter)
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

function renderAccounts(snapshot) {
  const grid = $('account-grid')
  grid.textContent = ''
  const all = (snapshot?.accounts ?? [])
    .slice()
    .sort((a, b) => (a.daysLeft ?? Number.POSITIVE_INFINITY) - (b.daysLeft ?? Number.POSITIVE_INFINITY))
  // 登录态过期的账号单独收在底部一句话里：它们还在 magpie 的账号列表里，
  // 但用户平时看到的就是这么一列「已失效」，不该占掉整张卡片的位置。
  const alive = all.filter((a) => stateOf(a) !== 'expired')
  const dead = all.filter((a) => stateOf(a) === 'expired')

  $('acc-count').textContent = String(alive.length)
  if (!alive.length && !dead.length) {
    grid.append(el('p', 'empty-card', '还没有账号。先在 magpie 里登录一次豆包工作。'))
    return
  }
  alive.forEach((account, i) => grid.append(accountCard(account, i)))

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

// ---------------------------------------------------------------- 倍率
function renderRates(snapshot) {
  const host = $('rates')
  host.textContent = ''
  const rates = snapshot?.rates
  if (!Array.isArray(rates) || !rates.length) {
    host.append(el('p', 'empty-card', '还没有读到倍率，要等某个账号的模型菜单拉取成功。'))
    return
  }
  const sorted = rates.slice().sort((a, b) => (a.rate ?? 99) - (b.rate ?? 99))
  sorted.forEach((item, i) => {
    const chip = el('span', `rate${item.chan === 'cli' ? ' cli' : ''}${item.rate === 0 ? ' free' : ''}`)
    chip.style.animationDelay = `${Math.min(i, 20) * 18}ms`
    const name = el('span', 'n', item.name)
    name.title = item.name
    chip.append(name)
    chip.append(el('span', 'r', Number.isFinite(item.rate) ? (item.rate === 0 ? '免费' : `${item.rate}x`) : '—'))
    host.append(chip)
  })
}

// ---------------------------------------------------------------- 快照
function stamp(at) {
  const date = new Date(at ?? Date.now())
  const p = (n) => String(n).padStart(2, '0')
  $('snap-time').textContent = `${date.getFullYear()}/${p(date.getMonth() + 1)}/${p(date.getDate())} ${p(date.getHours())}:${p(date.getMinutes())}:${p(date.getSeconds())}`
}

function render(snapshot) {
  renderKpis(snapshot)
  renderAccounts(snapshot)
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

async function waitForFresh(before, { timeoutMs = 40_000, gap = 1000 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, gap))
    await reloadData()
    if ((globalThis.DOUBAO_OVERVIEW?.at ?? 0) > before) return true
  }
  return false
}

/**
 * 自动同步：插件一拿到新额度/签到状态就会重写 data.js，页面这边定时去「读」一下
 * 那个同源脚本——本机文件，不是网络请求，很便宜。读到新时间戳就重画，
 * 不用人点刷新；签到完、额度变了都能自己出现。
 */
function startAutoSync() {
  const every = 15_000
  setInterval(async () => {
    const before = globalThis.DOUBAO_OVERVIEW?.at ?? 0
    await reloadData()
    const after = globalThis.DOUBAO_OVERVIEW?.at ?? 0
    if (after > before) render(globalThis.DOUBAO_OVERVIEW)
  }, every)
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

// ---------------------------------------------------------------- 启动
async function main() {
  wireRefresh()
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
  } else {
    const btn = el('button', 'refresh', '深色')
    btn.type = 'button'
    btn.addEventListener('click', () => {
      const dark = document.documentElement.dataset.theme !== 'dark'
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      btn.textContent = dark ? '浅色' : '深色'
    })
    btn.style.marginLeft = 'auto'
    document.querySelector('.snapshot').append(btn)
  }
}

main()
