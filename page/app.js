/**
 * 概览页的数据与绘制。
 *
 * 数据现在是写死的常量。接进 magpie 后换两个来源：
 *   - 额度 / 签到 / 倍率 / 会话：插件宿主把快照写进插件选项，页面用 magpie.options.get() 读
 *   - 主题：桥接脚本把宿主主题写成 --magpie-* 变量，并置 data-magpie-theme
 * 图表一律内联 SVG，不引第三方库。
 */

const DATA = {
  accounts: [
    {
      id: '9527', name: '9527…@163', channel: 'web',
      left: 128, total: 2000, today: 540, gift: 0,
      burn: [120, 180, 140, 260, 210, 330, 290, 380, 430, 400, 470, 540],
    },
    {
      id: '8842', name: '8842…@qq', channel: 'web',
      left: 1842, total: 2000, today: 212, gift: 640, giftDays: 1,
      burn: [60, 72, 45, 88, 64, 96, 70, 104, 82, 90, 76, 212],
    },
    {
      id: 'cli', name: '本机 CLI', channel: 'cli',
      left: 3860, total: 5000, today: 88, gift: 0,
      burn: [42, 60, 38, 74, 52, 88, 66, 92, 70, 58, 80, 88],
    },
  ],
  requests: [
    { at: '14:31', model: 'DeepSeek V4.1 Flash', tone: 'accent', chan: 'web', cost: -2, dur: '6.2s', ttft: '2.9s', res: 'ok' },
    { at: '14:28', model: '豆包 2.2 Turbo', tone: 'green', chan: 'web', cost: -9, dur: '12.4s', ttft: '4.1s', res: 'ok' },
    { at: '14:26', model: 'GLM 5.4', tone: 'amber', chan: 'web', cost: 0, dur: '0.8s', ttft: '—', res: 'warn', note: '429', skip: true },
    { at: '14:26', model: 'GLM 5.4', tone: 'amber', chan: 'web', cost: -34, dur: '21.7s', ttft: '9.8s', res: 'ok' },
    { at: '14:22', model: '每日签到', tone: 'muted', chan: 'browser', cost: 200, dur: '4.5s', ttft: '—', res: 'ok', event: true },
    { at: '14:19', model: 'Kimi K3.2 Flash', tone: 'accent-dim', chan: 'web', cost: -6, dur: '9.1s', ttft: '3.3s', res: 'ok' },
    { at: '14:15', model: 'DeepSeek V4.1 Flash', tone: 'accent', chan: 'cli', cost: -3, dur: '38.5s', ttft: '11.2s', res: 'ok' },
    { at: '14:11', model: '豆包 2.2 Turbo', tone: 'green', chan: 'cli', cost: -11, dur: '44.0s', ttft: '6.7s', res: 'ok' },
    { at: '14:05', model: '豆包 2.1 Lite', tone: 'green', chan: 'web', cost: -1, dur: '3.4s', ttft: '1.8s', res: 'ok' },
    { at: '13:58', model: 'Qwen 4 Max', tone: 'amber-dim', chan: 'web', cost: -19, dur: '15.3s', ttft: '5.5s', res: 'tight', note: '额度紧' },
  ],
  // 首字延迟直方图：每档 3 秒，最后一档 21s+
  hist: { edges: [0, 3, 6, 9, 12, 15, 18, 21], counts: [34, 46, 30, 16, 10, 5, 3, 4], overFrom: 12 },
  run: [
    ['ACP 会话', '3 条'],
    ['空闲阈值', '180s'],
    ['时长上限', '600s'],
    ['并发', '1 · 排队 0'],
    ['兜底', '关'],
    ['今日风控', '3 次 · 均已重试', 'bad'],
  ],
  models: [
    ['可用', '21 个 · 网页 18 / 本机 3'],
    ['倍率', '0.01x – 1.44x'],
    ['上下文', '256K – 300K'],
  ],
}

const $ = (id) => document.getElementById(id)
const el = (tag, cls, text) => {
  const node = document.createElement(tag)
  if (cls) node.className = cls
  if (text != null) node.textContent = text
  return node
}

/** 还能撑几天：按今天的扣分速度算，不足 1 天算 1 天。 */
function daysLeftOf(account) {
  if (!account.today) return Infinity
  return Math.max(1, Math.round(account.left / account.today))
}

/** 面积 + 折线的迷你图，viewBox 宽 100 高 26。 */
function sparkline(values, { width = 100, height = 26 } = {}) {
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

/** 用一句话把曲线形状讲给读屏：只讲趋势和今天。 */
function describeBurn(values) {
  const first = values.slice(0, 4).reduce((a, b) => a + b, 0) / 4
  const last = values.slice(-4).reduce((a, b) => a + b, 0) / 4
  const ratio = last / Math.max(first, 0.001)
  const shape = ratio > 1.6 ? '明显上升' : ratio < 0.7 ? '在下降' : '基本平稳'
  return `最近 12 天消耗${shape}，今天 ${values[values.length - 1]} 分`
}

const fmt = (n) => n.toLocaleString('en-US')

function renderAccounts() {
  const host = $('account-rows')
  host.textContent = ''
  for (const account of DATA.accounts) {
    const days = daysLeftOf(account)
    const tight = days <= 1
    const row = el('div', `acc${tight ? ' tight' : ''}`)

    const av = el('span', `av${account.channel === 'cli' ? ' cli' : ''}`, account.channel === 'cli' ? 'CLI' : account.id.slice(0, 2))
    av.setAttribute('aria-hidden', 'true')

    const who = el('div', 'who')
    const row1 = el('div', 'row1')
    row1.append(el('b', '', account.name))
    row1.append(el('span', `pill${account.channel === 'cli' ? ' cli' : ''}`, account.channel === 'cli' ? 'ACP' : '网页'))

    const row2 = el('div', 'row2')
    row2.append(el('span', '', `今日 −${account.today}`))
    if (account.gift) row2.append(el('span', '', `赠送 ${account.gift}${account.giftDays ? `（剩 ${account.giftDays} 天）` : ''}`))
    if (tight) row2.append(el('span', 'pct', `剩 ${Math.round((account.left / account.total) * 100)}%`))

    const meter = el('span', 'meter')
    meter.setAttribute('aria-hidden', 'true')
    const fill = el('i')
    fill.style.width = `${Math.max(2, Math.round((account.left / account.total) * 100))}%`
    meter.append(fill)

    who.append(row1, row2)

    const spark = el('span', 'sparkwrap')
    spark.innerHTML = sparkline(account.burn)
    spark.setAttribute('role', 'img')
    spark.setAttribute('aria-label', describeBurn(account.burn))

    const left = el('span', 'left')
    left.append(el('b', '', fmt(account.left)))
    left.append(el('span', 'of', ` / ${fmt(account.total)}`))

    const eta = el('span', `eta${tight ? ' red' : ''}`, tight ? '只够 1 天' : `可撑 ${days} 天`)

    row.append(av, who, spark, left, eta, meter)
    host.append(row)
  }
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

function renderRequests() {
  const host = $('request-rows')
  host.textContent = ''
  for (const item of DATA.requests) {
    const row = el('div', `tr body${item.skip ? ' skip' : ''}${item.event ? ' event' : ''}`)
    row.setAttribute('role', 'row')

    const time = el('time', '', item.at)
    time.setAttribute('role', 'cell')

    const model = el('div', 'model')
    model.setAttribute('role', 'cell')
    const dot = el('i', 'dot')
    dot.style.background = toneColor(item.tone)
    dot.setAttribute('aria-hidden', 'true')
    model.append(dot, el('span', '', item.model))

    const chan = el('span', `chan${item.chan === 'cli' ? ' cli' : ''}`, item.chan === 'cli' ? '本机' : item.chan === 'browser' ? '无头' : '网页')
    chan.setAttribute('role', 'cell')

    const cost = el('span', `r cost${item.cost > 0 ? ' plus' : ''}`, item.cost > 0 ? `+${item.cost}` : item.cost === 0 ? '0' : `−${Math.abs(item.cost)}`)
    cost.setAttribute('role', 'cell')

    const dur = el('span', 'r dur', item.dur)
    const ttft = el('span', 'r ttft', item.ttft)
    const res = el('span', `r res ${item.res}`)
    if (item.note) res.textContent = item.note
    else if (item.res === 'ok') {
      res.setAttribute('aria-label', '成功')
      const dot = el('i', 'okdot')
      dot.setAttribute('aria-hidden', 'true')
      res.append(dot)
    } else res.textContent = item.res

    for (const node of [dur, ttft, res]) node.setAttribute('role', 'cell')
    row.append(time, model, chan, cost, dur, ttft, res)
    host.append(row)
  }
}

function renderSide() {
  const run = $('run-kv')
  run.textContent = ''
  for (const [k, v, cls] of DATA.run) {
    const row = el('div')
    row.append(el('dt', '', k))
    row.append(el('dd', cls === 'bad' ? 'bad' : cls === 'dim' ? 'dim' : '', v))
    run.append(row)
  }

  const models = $('model-kv')
  models.textContent = ''
  for (const [k, v] of DATA.models) {
    const row = el('div')
    row.append(el('dt', '', k))
    row.append(el('dd', '', v))
    models.append(row)
  }

  const hist = $('hist')
  hist.textContent = ''
  const { edges, counts, overFrom } = DATA.hist
  const max = Math.max(...counts)
  counts.forEach((count, i) => {
    const over = edges[i] >= overFrom
    const bucket = el('div', `b${over ? ' over' : ''}`)
    const bar = el('i')
    bar.style.height = `${Math.max(4, Math.round((count / max) * 100))}%`
    bucket.append(bar)
    const from = edges[i]
    const to = edges[i + 1]
    bucket.title = to ? `${count} 次 · ${from}–${to}s` : `${count} 次 · ${from}s 以上`
    hist.append(bucket)
  })

  const axis = $('hist-x')
  axis.textContent = ''
  edges.forEach((edge, i) => axis.append(el('span', '', i === edges.length - 1 ? `${edge}s+` : `${edge}s`)))

  const overCount = counts.reduce((sum, count, i) => (edges[i] >= overFrom ? sum + count : sum), 0)
  const total = counts.reduce((a, b) => a + b, 0)
  $('hist-foot').textContent = `中位 3.1s · 超过 ${overFrom}s 的 ${overCount} 次（${Math.round((overCount / total) * 100)}%）`
}

function stamp() {
  const now = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  $('stamp').textContent = `${pad(now.getHours())}:${pad(now.getMinutes())} 更新`
}

function renderAll() {
  renderAccounts()
  renderRequests()
  renderSide()
}

function wire() {
  const btn = $('refresh')
  btn.addEventListener('click', () => {
    btn.classList.add('busy')
    document.body.classList.add('refreshing')
    setTimeout(() => {
      document.body.classList.remove('refreshing')
      btn.classList.remove('busy')
      renderAll()
      stamp()
    }, 480)
  })
}

async function main() {
  renderAll()
  wire()
  stamp()

  if (window.magpie?.ready) {
    // 在 magpie 里：桥接已经把 --magpie-* 写进根节点；这里只把深浅记下来（兜底用）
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
