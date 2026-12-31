/**
 * 最近的请求流水（进程内，环形，最多 100 条）。
 *
 * 给概览页的「最近请求」用：谁调了什么模型、走哪条通道、花了多久、成没成。
 * 只在内存里——重启清零，和页面上的说法一致（「只留本进程最近 100 条」）。
 */
export const MAX_ENTRIES = 100

export function createLedger({ max = MAX_ENTRIES } = {}) {
  const items = []
  return {
    record(entry) {
      const row = {
        at: Date.now(),
        model: String(entry?.model ?? ''),
        chan: entry?.chan === 'cli' ? 'cli' : 'web',
        dur: Number.isFinite(entry?.dur) ? entry.dur : null,
        ttft: Number.isFinite(entry?.ttft) ? entry.ttft : null,
        cost: Number.isFinite(entry?.cost) ? entry.cost : null,
        res: entry?.res === 'ok' ? 'ok' : 'error',
        ...(entry?.note ? { note: String(entry.note).slice(0, 40) } : {}),
      }
      items.push(row)
      if (items.length > max) items.splice(0, items.length - max)
      return row
    },
    list() {
      return items.slice()
    },
    clear() {
      items.length = 0
    },
  }
}

/** 全进程共用一份：chat / acp-chat 写，概览服务读。 */
export const ledger = createLedger()
