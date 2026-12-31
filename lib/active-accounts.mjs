/**
 * 「magpie 最近真的在用哪些账号」。
 *
 * 为什么需要这份记录：保管库里可能有历史遗留的账号（换过 provider id、
 * 早期测试留下的），magpie 早就不再用它们了。概览页要是照保管库全列，
 * 用户会看到一堆自己没在用的账号，还会以为插件在乱登。
 *
 * 所以只认一件事：magpie 调过这个账号（auth 里的 uid）。调过的记下来，
 * 落一份到数据目录，重启后仍然知道。超过 maxAgeMs 没被调过的自然地不再出现。
 */
import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs'
import { dirname } from 'node:path'

const MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000

export function createActiveAccounts(file, { maxAgeMs = MAX_AGE_MS, now = () => Date.now() } = {}) {
  let map = null

  function load() {
    if (map) return map
    map = new Map()
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8'))
      const at = now()
      for (const [uid, seen] of Object.entries(raw ?? {})) {
        if (typeof seen === 'number' && at - seen < maxAgeMs) map.set(uid, seen)
      }
    } catch { /* 没有或不认识就当空表 */ }
    return map
  }

  function save() {
    try {
      mkdirSync(dirname(file), { recursive: true })
      const tmp = `${file}.tmp`
      writeFileSync(tmp, JSON.stringify(Object.fromEntries(load()), null, 0), 'utf8')
      renameSync(tmp, file)
    } catch { /* 存不下不影响本次会话 */ }
  }

  return {
    /** magpie 用到了一个账号：记下来（同一毫秒内的重复调用只写一次盘）。 */
    touch(uid) {
      const id = String(uid ?? '').trim()
      if (!id) return
      const map2 = load()
      const at = now()
      const prev = map2.get(id)
      map2.set(id, at)
      // 十分钟内不重复写盘：usage 轮询很频繁
      if (!prev || at - prev > 10 * 60 * 1000) save()
    },
    has(uid) {
      return load().has(String(uid ?? '').trim())
    },
    list() {
      return [...load().keys()]
    },
    get size() {
      return load().size
    },
  }
}
