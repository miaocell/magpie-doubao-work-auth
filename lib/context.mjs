/**
 * 会话复用以命中上游缓存。
 *
 * 之前每次请求都建新会话（conversation_id 为空、need_create_conversation 为 true），
 * 并把完整历史序列化成一条消息发过去。服务端两边都拿不到好处：
 *   - 每次都是新会话，上下文从零开始；
 *   - 历史每次都重发，缓存命中率永远是 0%。
 *
 * 实测网页版的做法（抓包 + 复现）：
 *   第一轮 need_create_conversation=true，拿到 conversation_id；
 *   第二轮传同一个 id、need_create_conversation=false、last_message_index 递增，
 *   只发新消息，历史由服务端保存。第二轮验证模型确实记得上一轮。
 *
 * 所以这里做的是：给「一段对话」算一个稳定的键，把 conversation_id 存下来复用。
 *
 * 键怎么算：用**除最后一条之外的全部消息**做 sha256。
 *   - 同一段历史继续聊 → 前缀不变 → 命中同一个会话，上游只算新增部分
 *   - 历史被改（编辑、重生成、换分支） → 前缀变了 → 键不同 → 开新会话
 *   - 新对话 → 前缀为空 → 键固定为空，走首次创建
 *
 * 为什么不复用「临时会话」那套清理逻辑：临时会话（conversation_type=3）是用完即删的，
 * 删了就没有上下文可复用。这里是长期会话，由 TTL + 数量上限收口。
 */
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, rename, unlink, writeFile, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { cacheRoot } from './paths.mjs'
import { trailingTurn } from './protocol.mjs'

/** 会话闲置超过这个时间就丢弃，避免无限堆积 */
const TTL_MS = 2 * 60 * 60_000
/** 每个账号最多保留多少条会话记录 */
const MAX_ENTRIES = 32


/**
 * 算会话键。
 *
 * @param {Array} messages 归一化后的对话消息（不含 system / developer）
 * @param {object} selected 选中的模型
 * @returns {{ key: string, prefixCount: number }}
 */
export function conversationKey(messages, selected) {
  // 本轮新增的消息（最后一条 assistant 之后的全部 user/tool 消息）不参与前缀
  const freshCount = trailingTurn(messages).length
  if (!freshCount) return { key: 'empty', prefixCount: 0 }
  const prefix = messages.slice(0, -freshCount)
  const shape = {
    // 换模型就得换会话：不同模型的上下文不通用
    model: `${selected.key}|${selected.modeId}|${selected.agentMode}`,
    // 工具定义变了也换：工具是会话级设定
    history: prefix.map((m) => [m.role, m.content, m.tool_calls ? m.tool_calls.length : 0]),
  }
  if (!prefix.length) return { key: 'empty', prefixCount: 0 }
  return {
    key: createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 32),
    prefixCount: prefix.length,
  }
}

/**
 * 算下一轮查询时用的会话键。
 *
 * 传入包含本轮回复的完整消息列表（不含 system / developer），
 * 下一轮客户端带着新问题发过来时，conversationKey 去掉最后一条后的前缀
 * 正好与这里一致。
 *
 * @param {Array} messages 包含本轮回复后的完整对话消息
 * @param {object} selected 选中的模型
 * @returns {{ key: string, prefixCount: number }}
 */
export function nextConversationKey(messages, selected) {
  if (!messages.length) return { key: 'empty', prefixCount: 0 }
  return conversationKey([...messages, { role: 'user', content: '' }], selected)
}

export class ConversationRegistry {
  constructor(session) {
    this.session = session
    this.dir = join(cacheRoot(), 'contexts', createHash('sha256').update(`${session.profile}:${session.uid}`).digest('hex'))
  }

  file(key) {
    return join(this.dir, `${key}.json`)
  }

  /** 读出这个键对应的会话记录，没有就返回 undefined */
  async get(key) {
    if (key === 'empty') return undefined
    try {
      const raw = await readFile(this.file(key), 'utf8')
      const record = JSON.parse(raw)
      if (!record?.conversationId) return undefined
      if (Date.now() - (record.updatedAt ?? 0) > TTL_MS) return undefined
      return record
    } catch (error) {
      // 文件不存在是正常的（第一次聊这个话题），静默返回。
      // 但**文件在、解析失败**说明缓存坏了——那种要清掉，
      // 否则每次请求都会读一个坏文件、每次都要失败一次。
      if (error?.code !== 'ENOENT') {
        await unlink(this.file(key)).catch(() => {})
        console.warn(`[doubao] 会话缓存损坏已丢弃（${key.slice(0, 8)}…）：${error.message}`)
      }
      return undefined
    }
  }

  /** 记下会话 id 与当前进度 */
  async put(key, record) {
    if (key === 'empty') return
    await mkdir(this.dir, { recursive: true, mode: 0o700 })
    const next = { ...record, updatedAt: Date.now() }
    const temp = `${this.file(key)}.${randomUUID()}.part`
    await writeFile(temp, JSON.stringify(next), { mode: 0o600 })
    await rename(temp, this.file(key))
  }

  /** 删除单个键对应的记录 */
  async delete(key) {
    if (!key || key === 'empty') return
    await unlink(this.file(key)).catch(() => {})
  }

  /**
   * 清掉过期和超量的记录。
   * 可选传 onEvict(record) 在删本地文件前通知调用方清理服务端会话。
   */
  async prune(onEvict = undefined) {
    let names
    try { names = await readdir(this.dir) }
    catch { return }
    const entries = []
    const now = Date.now()
    for (const name of names) {
      const path = join(this.dir, name)
      // 写一半被中断留下的 .part 文件：put() 里 writeFile 成功但 rename 失败时会有。
      // 它们永远不会被读到（get 只认 .json），不清就是纯垃圾。
      if (/\.part$/.test(name)) {
        await unlink(path).catch(() => {})
        continue
      }
      if (!/^[a-f0-9]{32}\.json$/.test(name)) continue
      try {
        const info = await stat(path)
        entries.push({ path, mtime: info.mtimeMs })
      } catch { /* 没了就算了 */ }
    }
    const expired = entries.filter((item) => now - item.mtime > TTL_MS)
    const alive = entries.filter((item) => now - item.mtime <= TTL_MS).sort((a, b) => b.mtime - a.mtime)
    const victims = [...expired, ...alive.slice(MAX_ENTRIES)]
    for (const item of victims) {
      if (onEvict) {
        try {
          const record = JSON.parse(await readFile(item.path, 'utf8'))
          if (record?.conversationId) await onEvict(record)
        } catch { /* 清理失败不挡本地删除 */ }
      }
      await unlink(item.path).catch(() => {})
    }
  }
}
