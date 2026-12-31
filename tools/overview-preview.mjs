/**
 * 本地预览概览页：写一份样例 data.js，再用浏览器打开 page/index.html。
 *
 *   node tools/overview-preview.mjs
 *
 * 只是开发用；正式数据由插件自己写（见 index.mjs 的 writeOverview）。
 */
import { writeFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { snapshotScript } from '../lib/overview.mjs'

const target = fileURLToPath(new URL('../page/data.js', import.meta.url))

const demo = {
  at: Date.now(),
  accounts: [
    { uid: '9527', name: '9527…@163', channel: 'web', left: 128, total: 2000, gift: 0, daysLeft: 1, checkin: { done: true, streak: 7 } },
    { uid: '8842', name: '8842…@qq', channel: 'web', left: 1842, total: 2000, gift: 640, giftDays: 1, daysLeft: 9, checkin: { done: true, streak: 7 } },
    { uid: 'cli', name: '本机 CLI', channel: 'cli', left: 3860, total: 5000, gift: 0, daysLeft: 44 },
  ],
  totals: { left: 5830, gift: 640, giftDays: 1 },
  requests: [
    { at: Date.now() - 60_000, model: 'DeepSeek V4.1 Flash', chan: 'web', dur: 6200, ttft: 2900, res: 'ok' },
    { at: Date.now() - 180_000, model: '豆包 2.2 Turbo', chan: 'web', dur: 12400, ttft: 4100, res: 'ok' },
    { at: Date.now() - 240_000, model: 'GLM 5.4', chan: 'web', dur: 800, ttft: null, res: 'error', note: '429' },
    { at: Date.now() - 300_000, model: 'Kimi K3.2 Flash', chan: 'web', dur: 9100, ttft: 3300, res: 'ok' },
    { at: Date.now() - 420_000, model: 'DeepSeek V4.1 Flash', chan: 'cli', dur: 38500, ttft: 11200, res: 'ok' },
  ],
  hist: { edges: [0, 3, 6, 9, 12, 15, 18, 21], counts: [2, 1, 1, 0, 0, 0, 0, 1], overFrom: 12, median: 3.1, total: 5 },
  day: { requests: 5, ok: 4, error: 1 },
  acp: { sessions: 3, idleMs: 180000, hardMs: 600000, fallback: false },
  models: { total: 21, web: 18, cli: 3, minRate: 0.01, maxRate: 1.44 },
}

writeFileSync(target, snapshotScript(demo), 'utf8')
console.log(`已写 ${target}`)
console.log('直接打开 page/index.html 就能看；预览完记得删掉它（正式快照由插件自己写）。')
