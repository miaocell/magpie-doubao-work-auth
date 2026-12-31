/**
 * 本地预览概览页：不用进 magpie，直接起那个 127.0.0.1 服务，喂一份样例快照。
 *
 *   node tools/overview-preview.mjs           # 打开 http://127.0.0.1:3477/
 *   DOUBAO_OVERVIEW_PORT=3478 node tools/...  # 换端口
 *
 * 只是开发用，正式数据由插件自己在 magpie 里起同一个服务（见 index.mjs）。
 */
import { startOverviewServer } from '../lib/overview-server.mjs'
import { fileURLToPath } from 'node:url'

const pageDir = fileURLToPath(new URL('../page/', import.meta.url))
const port = Number(process.env.DOUBAO_OVERVIEW_PORT || 3477)

const demo = {
  at: Date.now(),
  accounts: [
    { uid: '9527', name: '9527…@163', channel: 'web', left: 128, total: 2000, gift: 0, daysLeft: 1, checkin: { done: true, streak: 7 } },
    { uid: '8842', name: '8842…@qq', channel: 'web', left: 1842, total: 2000, gift: 640, giftDays: 1, daysLeft: 9, checkin: { done: true, streak: 7 } },
    { uid: 'cli', name: '本机 CLI', channel: 'cli', left: 3860, total: 5000, gift: 0, daysLeft: 44 },
  ],
  totals: { left: 5830, gift: 640, giftDays: 1 },
  requests: [
    { at: Date.now() - 60_000, model: 'DeepSeek V4.1 Flash', chan: 'web', dur: 6200, ttft: 2900, res: 'ok', cost: null },
    { at: Date.now() - 180_000, model: '豆包 2.2 Turbo', chan: 'web', dur: 12400, ttft: 4100, res: 'ok', cost: null },
    { at: Date.now() - 240_000, model: 'GLM 5.4', chan: 'web', dur: 800, ttft: null, res: 'error', note: '429', cost: null },
    { at: Date.now() - 300_000, model: 'Kimi K3.2 Flash', chan: 'web', dur: 9100, ttft: 3300, res: 'ok', cost: null },
    { at: Date.now() - 420_000, model: 'DeepSeek V4.1 Flash', chan: 'cli', dur: 38500, ttft: 11200, res: 'ok', cost: null },
  ],
  hist: { edges: [0, 3, 6, 9, 12, 15, 18, 21], counts: [2, 1, 1, 0, 0, 0, 0, 1], overFrom: 12, median: 3.1, total: 5 },
  day: { requests: 5, ok: 4, error: 1 },
  acp: { sessions: 3, idleMs: 180000, hardMs: 600000, fallback: false },
  models: { total: 21, web: 18, cli: 3, minRate: 0.01, maxRate: 1.44 },
}

const server = await startOverviewServer({
  port,
  pageDir,
  snapshot: () => ({ ...demo, at: Date.now() }),
})

console.log(`概览页预览：${server.url}  (Ctrl+C 结束)`)
// 服务本身 unref 了，这里靠一个计时器把进程留住
setInterval(() => {}, 1000)
