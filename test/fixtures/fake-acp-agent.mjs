#!/usr/bin/env node
/**
 * 假的 `doubao acp serve`，只用来测 lib/acp.mjs 的协议层。
 *
 * 通过环境变量切换行为：
 *   FAKE_ACP_MODE=login   session/new 回「需要登录」
 *   FAKE_ACP_MODE=crash   initialize 之后立刻退出
 *   FAKE_ACP_MODE=slow    prompt 永不返回（测超时）
 *   默认                  正常应答
 *
 * 输出格式照真实 CLI：JSON-RPC 2.0，按行分隔。
 */
import { stdin, stdout } from 'node:process'
import { readFileSync, writeFileSync } from 'node:fs'

const mode = process.env.FAKE_ACP_MODE || 'normal'
let nextServerRequestId = 9000
const answered = new Map()

function send(object) {
  stdout.write(JSON.stringify(object) + '\n')
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params })
}

function askClient(method, params) {
  const id = nextServerRequestId++
  return new Promise((resolve) => {
    answered.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}

let buffer = ''
stdin.setEncoding('utf8')
stdin.on('data', async (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (!line) continue
    let message
    try { message = JSON.parse(line) } catch { continue }

    // 客户端对我们请求的回复
    if (message.id !== undefined && answered.has(message.id)) {
      const resolve = answered.get(message.id)
      answered.delete(message.id)
      resolve(message.result ?? message.error)
      continue
    }

    if (!message.method) continue
    const { id, method, params } = message

    if (method === 'initialize') {
      if (mode === 'initfail') {
        send({ jsonrpc: '2.0', id, error: { code: -32603, message: 'internal error: 服务不可用' } })
        continue
      }
      if (!params?.clientInfo?.name) {
        send({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Invalid params: Product name is required.' } })
        continue
      }
      send({
        jsonrpc: '2.0', id,
        result: {
          protocolVersion: 1,
          agentInfo: { name: 'fake-doubao', version: '0.0.0' },
          agentCapabilities: { loadSession: true, sessionCapabilities: { list: {} }, promptCapabilities: {} },
          authMethods: [],
        },
      })
      if (mode === 'crash') setTimeout(() => process.exit(1), 30)
      continue
    }

    if (method === 'session/new') {
      if (mode === 'login') {
        send({ jsonrpc: '2.0', id, error: { code: -32000, message: 'Authentication required: Run doubao login in a terminal and reconnect.' } })
        continue
      }
      const sessionId = 'fake-session-1'
      send({ jsonrpc: '2.0', id, result: { sessionId, modes: { currentModeId: 'default', availableModes: [{ id: 'default', name: 'Always ask' }] }, configOptions: [] } })
      notify('session/update', {
        sessionId,
        update: { sessionUpdate: 'available_commands_update', availableCommands: [{ name: 'init', description: 'x' }] },
      })
      continue
    }

    if (method === 'session/load') {
      // 只有存在过的会话才能 load 回来。真实 CLI 对不存在的 id 会报错，
      // 假 agent 也得照做，否则测不出「旧会话失效就新建」这条路径。
      if (params?.sessionId !== 'fake-session-1') {
        send({ jsonrpc: '2.0', id, error: { code: -32901, message: 'Session not found' } })
        continue
      }
      send({ jsonrpc: '2.0', id, result: { modes: { currentModeId: 'default', availableModes: [] }, configOptions: [] } })
      continue
    }

    if (method === 'session/prompt') {
      const text = params?.prompt?.[0]?.text ?? ''
      const sessionId = params.sessionId

      if (mode === 'slow') continue // 永不返回，测超时

      // 吐一大段没有换行的数据，模拟协议层出问题（正常消息都有换行）
      if (mode === 'huge') {
        stdout.write('x'.repeat(9 * 1024 * 1024))
        continue // 不响应，等着客户端自己断开
      }

      // 模拟「CLI 共享运行时断了」：第一次报 auth_unavailable，第二次正常。
      // 计数落在文件里，因为 chatAcp 重试会重启进程，进程内变量会丢。
      if (mode === 'gone') {
        const file = process.env.FAKE_GONE_COUNTER
        let count = 0
        try { count = Number(readFileSync(file, 'utf8')) || 0 } catch { count = 0 }
        count += 1
        try { writeFileSync(file, String(count)) } catch { /* 忽略 */ }
        if (count === 1) {
          send({
            jsonrpc: '2.0', id,
            error: {
              code: -32000,
              message: 'auth_unavailable: 运行时与共享服务断开连接，任务已停止。请重试',
            },
          })
          continue
        }
      }

      // 持续慢速输出：每 300ms 推一个字，共 8 个，用来验证「一直在出字就不该被
      // 空闲超时切断」。配合 idleMs=1000 跑：总时长 2.4 秒 > 1 秒空闲阈值，
      // 但因为没有超过 1 秒的静默，不该报超时。
      if (mode === 'dribble') {
        const pieces = ['一', '二', '三', '四', '五', '六', '七', '八']
        for (const piece of pieces) {
          notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } },
          })
          await new Promise((r) => setTimeout(r, 300))
        }
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        continue
      }

      // 提到「写」「write」就发一次授权请求，模拟 write 工具
      if (/写|write/i.test(text)) {
        const toolCallId = 'tc-1'
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call', toolCallId, title: 'Write', kind: 'edit',
            locations: [], status: 'in_progress',
          },
        })
        const decision = await askClient('session/request_permission', {
          sessionId,
          toolCall: {
            toolCallId, title: 'Write', kind: 'edit',
            rawInput: { content: 'FAKE', file_path: `${process.cwd()}/fake.txt` },
            locations: [{ path: `${process.cwd()}/fake.txt` }],
          },
          options: [
            { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
            { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
          ],
        })
        const approved = decision?.outcome?.outcome === 'selected'
        notify('session/update', {
          sessionId,
          update: {
            sessionUpdate: 'tool_call_update', toolCallId, title: 'Write', kind: 'edit',
            locations: [], status: approved ? 'completed' : 'failed',
            content: [{ type: 'content', content: { type: 'text', text: approved ? 'written' : 'rejected' } }],
          },
        })
        const reply = approved ? 'WRITE_OK' : 'WRITE_DENIED'
        for (const piece of [reply.slice(0, 4), reply.slice(4)]) {
          notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } },
          })
        }
        send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
        continue
      }

      // 普通回复：分两块推，验证流式
      for (const piece of ['你', '好']) {
        notify('session/update', {
          sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: piece } },
        })
      }
      send({ jsonrpc: '2.0', id, result: { stopReason: 'end_turn' } })
      continue
    }

    if (method === 'session/set_mode') {
      send({ jsonrpc: '2.0', id, result: {} })
      continue
    }

    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `unknown method ${method}` } })
  }
})

// 让进程别因为 stdin 关闭就立刻退出（真实 CLI 是常驻的）
process.stdin.resume()
