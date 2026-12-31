/**
 * ACP 会话表：会话键 → { acpSessionId }，落盘到插件数据目录。
 *
 * CLI 那边（`doubao acp serve`）的会话重启后还能用 session/load 捞回来，
 * 所以「会话键 → sessionId」这张表也值得存下来：magpie 重启之后，同一个
 * 对话再发消息，还能接到上次那个豆包会话上（issue #29 的追问）。
 *
 * 键由调用方给（`cliUid|会话|模型` 之类），这里只管存取和落盘。
 * 最多留 max 条，按插入顺序淘汰最旧的——丢了不要紧，下一轮查不到就新建一个会话。
 */
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

export const MAX_ACP_SESSIONS = 200

export function createAcpSessionStore(file, { max = MAX_ACP_SESSIONS } = {}) {
  const map = new Map()
  let loading = null

  function load() {
    if (!loading) {
      loading = (async () => {
        try {
          const data = JSON.parse(await readFile(file, 'utf8'))
          if (data && typeof data === 'object' && !Array.isArray(data)) {
            for (const [key, value] of Object.entries(data)) {
              if (key && value?.acpSessionId) {
                const entry = { acpSessionId: String(value.acpSessionId) }
                if (Number.isFinite(value.at)) entry.at = value.at
                if (value.cwd) entry.cwd = String(value.cwd)
                if (Array.isArray(value.sent)) entry.sent = value.sent.filter((x) => typeof x === 'string').slice(-8)
                map.set(key, entry)
              }
            }
          }
        } catch { /* 第一次运行没有文件，或者文件坏了：当空表 */ }
      })()
    }
    return loading
  }

  async function save() {
    try {
      await mkdir(dirname(file), { recursive: true })
      const temp = `${file}.${process.pid}.tmp`
      await writeFile(temp, JSON.stringify(Object.fromEntries(map)), 'utf8')
      await rename(temp, file)
    } catch { /* 落盘失败不影响内存里已经记下的 */ }
  }

  return {
    async get(key) {
      await load()
      return map.get(key)
    },
    async put(key, value) {
      await load()
      // 记下最后一次用到的时间：seed（第一轮的种子键）靠它判断还新不新鲜，
      // 太旧的别名不能把一段新对话接到几天前那条会话上。
      map.set(key, { ...value, at: Date.now() })
      if (map.size > max) {
        const oldest = map.keys().next().value
        if (oldest !== undefined) map.delete(oldest)
      }
      await save()
    },
    /** 测试用：看内存表 */
    _map: map,
  }
}
