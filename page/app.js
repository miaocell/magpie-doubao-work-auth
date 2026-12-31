/**
 * 概览页：从插件的本机服务读快照，把页面画出来。
 *
 * 数据来源：GET /api/snapshot（lib/overview-server.mjs → lib/overview.mjs）。
 * 拿不到数据时（比如直接双击打开这个 HTML）退回一份演示数据，方便单独看样式。
 * 图表全部内联 SVG，不引第三方库。
 */

const $ = (id) => document.getElementById(id)
const el = (tag, cls, text) => {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text != null) node.textContent = text
  return node
}

const fmt = (n) => (Number.isFinite(n) ? n.toLocaleString('en-US') : '—')
const secs = (ms) => (Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : '—')
const hhmm = (at) => {
  const date = new Date(at)
  if (Number.isNaN(date.getTime())) return '—'
  return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`
}

/** 模型名 → 一个小色相的圆点。只做区分，不承载状态。 */
function toneOf(model) {
  const name = String(model)
  if (/DeepSeek/i.test(name)) return 'accent'
  if (/豆包|Doubao/i.test(name)) return 'green'
  if (/GLM/i.test(name)) return 'amber'
  if (/Kimi/i.test(name)) return 'accent-dim'
  if (/Qwen/i.test(name)) return 'amber-dim'
  return 'muted'
}

function toneColor(tone) {
  switch (tone) {
    case 'accent': return 'var(--accent)'
    case 'accent-dim': return 'color-mix(in srgb, var(--accent) 62%, var(--muted))'
    case 'green': return 'var(--green)'
    case 'amber': return 'var(--amber)'
    case 'amber-dim': return 'color-mix(in srgb, var(--amber) 70%, var(--muted))'
    default: return 'var(--muted)'
  }
}

/** 面积 + 折线的迷你图，viewBox 宽 100 高 26。没有数据时返回 null。 */
function sparkline(values, { width = 100, height = 26 } = {}) {
  if (!Array.isArray(values) || values.length < 2) return null
  const max = Math.max(...values, 1)
  const stepX = width / (values.length - 1)
  const pad = 2
  const pts = values.map((v, i) => [i * stepX, height - pad - (v / max) * (height - pad * 2)])
  const line = pts.map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ')
  const area = `${line} L${width},${height} L0,${height} Z`
  const [lx, ly] = pts[pts.length - 1]
  return `<svg class="spark" viewBox="0 0 ${width} ${height}" preserveAspectRatio="none" aria-hidden="true" focusable="false">
    <path class="area" d="${area}"></path>
    <path class="line" d="${line}" vector-effect="non-scaling-stroke"></path>
    <circle class="dot" cx="${lx.toFixed(1)}" cy="${ly.toFixed(1)}" r="1.8"></circle>
  </svg>`
}

function describeBurn(values) {
  if (!Array.isArray(values) || values.length < 2) return ''
  const first = values.slice(0, 4).reduce((a, b) => a + b, 0) / 4
  const last = values.slice(-4).reduce((a, b) => a + b, 0) / 4
  const ratio = last / Math.max(first, 0.001)
  const shape = ratio > 1.6 ? '明显上升' : ratio < 0.7 ? '在下降' : '基本平稳'
  return `最近 12 天消耗${shape}，今天 ${values[values.length - 1]} 分`
}

// ---------------------------------------------------------------- 四个总览格
function renderTotals(snapshot) {
  const totals = snapshot?.totals ?? {}
  const accounts = snapshot?.accounts ?? []
  const checkin = accounts.find((a) => a.checkin)?.checkin ?? null
  const hist = snapshot?.hist ?? null
  const day = snapshot?.day ?? null

  const left = Number.isFinite(totals.left) ? fmt(totals.left) : '—'
  $('t-left').textContent = left
  const giftBits = []
  if (Number.isFinite(totals.gift) && totals.gift > 0) {
    giftBits.push(`另有赠送 ${fmt(totals.gift)}`)
    if (Number.isFinite(totals.giftDays)) giftBits.push(totals.giftDays <= 1 ? '明天到期' : `剩 ${totals.giftDays} 天`)
  }
  if (Number.isFinite(totals.left)) {
    $('t-left-sub').textContent = giftBits.length ? giftBits.join('，') : `${accounts.length} 个账号`
  } else {
    // 一个能读的额度都没有：说清楚是没读到，而不是数字就是零
    $('t-left-sub').textContent = `没有可读的额度 · ${accounts.length} 个账号`
  }

  $('t-today').textContent = Number.isFinite(day?.requests) ? fmt(day.requests) : '—'
  $('t-today-sub').textContent = Number.isFinite(day?.error)
    ? `成功 ${fmt(day.ok)} · 异常 ${fmt(day.error)}`
    : '本进程内的请求'

  const p50 = hist?.median
  $('t-lat').textContent = Number.isFinite(p50) ? p50.toFixed(1) : '—'
  const slow = hist ? hist.counts.reduce((sum, c, i) => (hist.edges[i] >= hist.overFrom ? sum + c : sum), 0) : null
  $('t-lat-sub').textContent = hist && hist.total
    ? `样本 ${fmt(hist.total)} 次${Number.isFinite(slow) ? ` · 超 ${hist.overFrom}s ${fmt(slow)} 次` : ''}`
    : '还没有测到首字'

  if (checkin) {
    $('t-checkin').textContent = checkin.done ? '已签' : '未签'
    $('t-checkin').classList.toggle('ok', Boolean(checkin.done))
    $('t-checkin-sub').textContent = checkin.done
      ? (checkin.streak ? `连续 ${checkin.streak} 天` : '今天已经签过')
      : (Number.isFinite(checkin.points) ? `今天还没签 · 可领 ${checkin.points} 额度` : '今天还没签')
  } else {
    $('t-checkin').textContent = '—'
    $('t-checkin').classList.remove('ok')
    $('t-checkin-sub').textContent = '账号没报签到状态'
  }
}

/** 头像上的一个字：优先数字、再中文/字母；名字以 {{ 之类开头时退回「豆」。 */
function avatarLabel(account) {
  const source = `${account.name ?? ''} ${account.uid ?? ''}`
  const digits = source.match(/\d{2}/)
  if (digits) return digits[0]
  const word = source.match(/[一-龥A-Za-z]{1,2}/)
  if (word) return word[0].toUpperCase()
  return '豆'
}

// ---------------------------------------------------------------- 账号
function renderAccounts(snapshot) {
  const host = $('account-rows')
  host.textContent = ''
  const accounts = snapshot?.accounts ?? []
  $('acc-count').textContent = String(accounts.length)

  if (!accounts.length) {
    host.append(el('p', 'empty', '还没有账号。先在 magpie 里登录一次豆包工作。'))
    return
  }

  for (const account of accounts) {
    const left = Number.isFinite(account.left) ? account.left : null
    const total = Number.isFinite(account.total) ? account.total : null
    const ratio = Number.isFinite(left) && Number.isFinite(total) && total > 0 ? left / total : null
    const days = Number.isFinite(account.daysLeft) ? account.daysLeft : null
    const tight = days !== null && days <= 1
    const row = el('div', `acc${tight ? ' tight' : ''}`)

    const label = account.channel === 'cli' ? 'CLI' : avatarLabel(account)
    const av = el('span', `av${account.channel === 'cli' ? ' cli' : ''}`, label)
    av.setAttribute('aria-hidden', 'true')

    const who = el('div', 'who')
    const row1 = el('div', 'row1')
    row1.append(el('b', '', account.name || account.uid || '账号'))
    const pillText = account.channel === 'cli' ? 'ACP' : account.channel === 'feishu' ? '飞书' : '网页'
    row1.append(el('span', `pill${account.channel === 'cli' ? ' cli' : ''}`, pillText))

    const row2 = el('div', 'row2')
    if (Number.isFinite(account.gift) && account.gift > 0) {
      row2.append(el('span', '', `赠送 ${fmt(account.gift)}${Number.isFinite(account.giftDays) ? `（剩 ${account.giftDays} 天）` : ''}`))
    }
    if (account.checkin) {
      const c = account.checkin
      const text = c.done ? '今日已签' : (Number.isFinite(c.points) ? `今日未签 · 可领 ${c.points} 额度` : '今日未签')
      row2.append(el('span', c.done ? '' : 'warn', text))
    }
    if (tight && ratio !== null) row2.append(el('span', 'pct', `剩 ${Math.round(ratio * 100)}%`))
    if (account.note) row2.append(el('span', 'bad', account.note))
    if (!row2.childNodes.length) row2.append(el('span', '', account.channel === 'cli' ? '不走积分' : '额度未读取'))

    who.append(row1, row2)

    const spark = el('span', 'sparkwrap')
    const svg = sparkline(account.burn)
    if (svg) {
      spark.innerHTML = svg
      spark.setAttribute('role', 'img')
      spark.setAttribute('aria-label', describeBurn(account.burn))
    } else {
      spark.classList.add('empty')
      spark.setAttribute('aria-hidden', 'true')
      row.classList.add('no-spark')
    }

    const leftCell = el('span', 'left')
    leftCell.append(el('b', '', Number.isFinite(left) ? fmt(left) : '—'))
    leftCell.append(el('span', 'of', Number.isFinite(total) ? ` / ${fmt(total)}` : ''))
    if (ratio !== null) {
      const meter = el('span', 'meter')
      meter.setAttribute('aria-hidden', 'true')
      const fill = el('i')
      fill.style.width = `${Math.max(2, Math.round(ratio * 100))}%`
      meter.append(fill)
      leftCell.append(meter)
    }

    const eta = el('span', `eta${tight ? ' red' : ''}`, days === null ? '—' : tight ? '只够 1 天' : `可撑 ${days} 天`)

    row.append(av, who, spark, leftCell, eta)
    host.append(row)
  }
}

// ---------------------------------------------------------------- 请求流水
function renderRequests(snapshot) {
  const host = $('request-rows')
  host.textContent = ''
  const rows = Array.isArray(snapshot?.requests) ? snapshot.requests : []
  $('req-count').textContent = String(rows.length)

  // 扣分要不要显示：攒不到就不摆一列「—」
  const hasCost = rows.some((r) => Number.isFinite(r.cost))
  $('req-table').classList.toggle('no-cost', !hasCost)
  $('req-foot').textContent = hasCost
    ? '扣分按调用前后余额差值算，四舍五入到整数；只留本进程最近 100 条。'
    : '只留本进程最近 100 条；扣分要等接入逐次计量后再显示。'

  if (!rows.length) {
    host.append(el('p', 'empty', '这个进程里还没有请求记录。等有人用一次模型再回来看。'))
    return
  }

  for (const item of rows.slice(0, 10)) {
    const row = el('div', 'tr body')
    row.setAttribute('role', 'row')

    const time = el('time', '', hhmm(item.at))
    time.setAttribute('role', 'cell')

    const model = el('div', 'model')
    model.setAttribute('role', 'cell')
    const dot = el('i', 'dot')
    dot.style.background = toneColor(toneOf(item.model))
    dot.setAttribute('aria-hidden', 'true')
    model.append(dot, el('span', '', item.model || '未知模型'))

    const chanText = item.chan === 'cli' ? '本机' : '网页'
    const chan = el('span', `chan${item.chan === 'cli' ? ' cli' : ''}`, chanText)
    chan.setAttribute('role', 'cell')

    const cost = el('span', `r cost${Number.isFinite(item.cost) && item.cost > 0 ? ' plus' : ''}`,
      Number.isFinite(item.cost) ? (item.cost > 0 ? `+${item.cost}` : `−${Math.abs(item.cost)}`) : '—')
    cost.setAttribute('role', 'cell')

    const dur = el('span', 'r dur', secs(item.dur))
    const ttft = el('span', 'r ttft', secs(item.ttft))
    const res = el('span', `r res ${item.res === 'ok' ? 'ok' : 'warn'}`)
    if (item.res === 'ok') {
      res.setAttribute('aria-label', '成功')
      const ok = el('i', 'okdot')
      ok.setAttribute('aria-hidden', 'true')
      res.append(ok)
    } else {
      res.textContent = item.note || '失败'
    }

    for (const node of [dur, ttft, res]) node.setAttribute('role', 'cell')
    row.append(time, model, chan, cost, dur, ttft, res)
    host.append(row)
  }
}

// ---------------------------------------------------------------- 右栏
function renderSide(snapshot) {
  const run = $('run-kv')
  run.textContent = ''
  const acp = snapshot?.acp ?? {}
  const runRows = [
    ['ACP 会话', Number.isFinite(acp.sessions) ? `${acp.sessions} 条` : '—'],
    ['空闲阈值', Number.isFinite(acp.idleMs) ? `${Math.round(acp.idleMs / 1000)}s` : '—'],
    ['时长上限', Number.isFinite(acp.hardMs) ? `${Math.round(acp.hardMs / 1000)}s` : '—'],
    ['兜底', acp.fallback ? '开' : '关'],
  ]
  for (const [k, v] of runRows) {
    const row = el('div')
    row.append(el('dt', '', k))
    row.append(el('dd', v === '关' ? 'dim' : '', v))
    run.append(row)
  }

  const models = $('model-kv')
  models.textContent = ''
  const m = snapshot?.models ?? {}
  const modelRows = [
    ['可用', Number.isFinite(m.total) ? `${m.total} 个` : '—'],
    ['通道', Number.isFinite(m.web) && Number.isFinite(m.cli) ? `网页 ${m.web} · 本机 ${m.cli}` : '—'],
    ['倍率', Number.isFinite(m.minRate) && Number.isFinite(m.maxRate) ? `${m.minRate}x – ${m.maxRate}x` : '—'],
  ]
  for (const [k, v] of modelRows) {
    const row = el('div')
    row.append(el('dt', '', k))
    row.append(el('dd', v === '—' ? 'dim' : '', v))
    models.append(row)
  }

  // 首字分布
  const hist = snapshot?.hist
  const host = $('hist')
  host.textContent = ''
  const axis = $('hist-x')
  axis.textContent = ''
  if (hist && hist.total > 0) {
    const max = Math.max(...hist.counts, 1)
    hist.counts.forEach((count, i) => {
      const over = hist.edges[i] >= hist.overFrom
      const bucket = el('div', `b${over ? ' over' : ''}`)
      const bar = el('i')
      bar.style.height = `${Math.max(4, Math.round((count / max) * 100))}%`
      bucket.append(bar)
      const from = hist.edges[i]
      const to = hist.edges[i + 1]
      bucket.title = to ? `${count} 次 · ${from}–${to}s` : `${count} 次 · ${from}s 以上`
      host.append(bucket)
    })
    hist.edges.forEach((edge, i) => axis.append(el('span', '', i === hist.edges.length - 1 ? `${edge}s+` : `${edge}s`)))
    host.setAttribute('aria-label', `今日首字延迟分布：共 ${hist.total} 次，中位 ${hist.median?.toFixed(1)} 秒`)
    $('hist-foot').textContent = `中位 ${hist.median?.toFixed(1)}s · 共 ${hist.total} 次`
  } else {
    host.append(el('p', 'empty small', '还没有测到首字'))
    host.removeAttribute('aria-label')
    $('hist-foot').textContent = '等有请求之后再看'
  }
}

// ---------------------------------------------------------------- 取数
// 数据由插件写成同源的 data.js（页面在沙箱里没有网络，fetch 一律被 CSP 挡住）。
function readSnapshot() {
  const snapshot = globalThis.DOUBAO_OVERVIEW
  if (!snapshot || typeof snapshot !== 'object') throw new Error('没有快照')
  return snapshot
}

/**
 * 让插件重算一次（选项里留个 pendingRefresh，magpie 会带着新选项再调插件），
 * 然后等它把 data.js 重写出来。
 *
 * 不用 location.reload()：整页闪一下再等脚本，观感上就是「点了没反应」。这里直接
 * 重新加载那个同源脚本（沙箱里只有脚本能加载，fetch 是发不出去的），拿到新的
 * globalThis.DOUBAO_OVERVIEW 就原地重画。
 */
async function requestRefresh() {
  if (!window.magpie?.options?.set) throw new Error('这一版 magpie 没有页面选项接口')
  const before = globalThis.DOUBAO_OVERVIEW?.at ?? 0
  const opts = (await window.magpie.options.get()) ?? {}
  await window.magpie.options.set({ ...opts, pendingRefresh: { at: Date.now() } })
  return before
}

/** 加载一次 data.js（带 cache-busting），成功与否都收掉那个 script 标签。 */
function reloadData() {
  return new Promise((resolve) => {
    const tag = document.createElement('script')
    tag.src = `data.js?_=${Date.now()}`
    tag.onload = () => { tag.remove(); resolve(true) }
    tag.onerror = () => { tag.remove(); resolve(false) }
    document.head.append(tag)
  })
}

/** 轮询到快照时间戳变了为止；超时就返回 false，页面保持原样。 */
async function waitForFresh(before, { timeoutMs = 30_000, gap = 1_200 } = {}) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, gap))
    await reloadData()
    const at = globalThis.DOUBAO_OVERVIEW?.at ?? 0
    if (at > before) return true
  }
  return false
}

function demoSnapshot() {
  return {
    at: Date.now(),
    accounts: [
      { uid: '9527', name: '9527…@163', channel: 'web', left: 128, total: 2000, gift: 0, daysLeft: 1, checkin: { done: true, streak: 7 } },
      { uid: '8842', name: '8842…@qq', channel: 'web', left: 1842, total: 2000, gift: 640, giftDays: 1, daysLeft: 9, checkin: { done: true, streak: 7 } },
      { uid: 'cli', name: '本机 CLI', channel: 'cli', left: 3860, total: 5000, gift: 0, daysLeft: 44 },
    ],
    totals: { left: 5830, gift: 640, giftDays: 1 },
    requests: [
      { at: Date.now() - 60000, model: 'DeepSeek V4.1 Flash', chan: 'web', dur: 6200, ttft: 2900, res: 'ok' },
      { at: Date.now() - 180000, model: '豆包 2.2 Turbo', chan: 'web', dur: 12400, ttft: 4100, res: 'ok' },
      { at: Date.now() - 240000, model: 'GLM 5.4', chan: 'web', dur: 800, ttft: null, res: 'error', note: '429' },
      { at: Date.now() - 300000, model: 'Kimi K3.2 Flash', chan: 'web', dur: 9100, ttft: 3300, res: 'ok' },
      { at: Date.now() - 420000, model: 'DeepSeek V4.1 Flash', chan: 'cli', dur: 38500, ttft: 11200, res: 'ok' },
    ],
    hist: { edges: [0, 3, 6, 9, 12, 15, 18, 21], counts: [2, 1, 1, 0, 0, 0, 0, 1], overFrom: 12, median: 3.1, total: 5 },
    day: { requests: 5, ok: 4, error: 1 },
    acp: { sessions: 3, idleMs: 180000, hardMs: 600000, fallback: false },
    models: { total: 21, web: 18, cli: 3, minRate: 0.01, maxRate: 1.44 },
  }
}

function stamp(at) {
  const date = new Date(at ?? Date.now())
  const pad = (n) => String(n).padStart(2, '0')
  $('stamp').textContent = `${pad(date.getHours())}:${pad(date.getMinutes())} 更新`
}

/** 右栏「今日」与页头那句话：数字都来自快照的 day / models。 */
function renderDay(snapshot) {
  const day = snapshot?.day ?? {}
  $('d-req').textContent = Number.isFinite(day.requests) ? fmt(day.requests) : '—'
  $('d-ok').textContent = Number.isFinite(day.ok) ? fmt(day.ok) : '—'
  $('d-err').textContent = Number.isFinite(day.error) ? fmt(day.error) : '—'
  $('d-err').className = Number.isFinite(day.error) && day.error > 0 ? 'bad' : ''

  const accounts = snapshot?.accounts ?? []
  const models = snapshot?.models ?? {}
  const parts = [`${accounts.length} 个账号`]
  if (Number.isFinite(models.total)) parts.push(`${models.total} 个模型`)
  parts.push('网页与本机 CLI 两条通道')
  $('head-sub').textContent = parts.join(' · ')
}

function render(snapshot) {
  renderTotals(snapshot)
  renderDay(snapshot)
  renderAccounts(snapshot)
  renderRequests(snapshot)
  renderSide(snapshot)
  stamp(snapshot?.at)
}

function wire() {
  const btn = $('refresh')
  btn.addEventListener('click', async () => {
    if (btn.classList.contains('busy')) return
    btn.classList.add('busy')
    document.body.classList.add('refreshing')
    const stamp = $('stamp')
    const previous = stamp.textContent
    stamp.textContent = '刷新中…'
    try {
      const before = await requestRefresh()
      const fresh = await waitForFresh(before)
      if (fresh) {
        render(globalThis.DOUBAO_OVERVIEW)
      } else {
        stamp.textContent = '还在取额度，稍后再点一次'
        setTimeout(() => { stamp.textContent = previous }, 4000)
      }
    } catch (error) {
      stamp.textContent = `刷新失败：${String(error?.message || error).slice(0, 30)}`
    } finally {
      document.body.classList.remove('refreshing')
      btn.classList.remove('busy')
    }
  })
}

async function main() {
  wire()
  try {
    render(readSnapshot())
  } catch {
    // 没有 data.js（插件还没写过）、或直接双击打开这个文件：用演示数据，样式能看
    document.body.dataset.demo = '1'
    render(demoSnapshot())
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
    const btn = el('button', 'btn', '深色')
    btn.type = 'button'
    btn.addEventListener('click', () => {
      const dark = document.documentElement.dataset.theme !== 'dark'
      document.documentElement.dataset.theme = dark ? 'dark' : 'light'
      btn.textContent = dark ? '浅色' : '深色'
    })
    document.querySelector('.head-r').append(btn)
  }
}

main()
