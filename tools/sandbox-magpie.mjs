#!/usr/bin/env node
/**
 * magpie 沙箱：按 magpie 源码的约定调用插件，验证真实链路。
 *
 * 保真依据（读的是 yetone/magpie 源码，不是猜的）：
 *
 *   1. 插件是一个 ESM 模块，default 导出 async 函数，返回
 *      { config, auth, provider, tool, hooks? }
 *      （internal/plugin/host.js: infoOf / hooks）
 *
 *   2. config 钩子被调一次，参数是可写的 cfg 对象
 *
 *   3. auth.loader(getAuth) 返回 { baseURL, apiKey, headers, fetch }
 *      （host.js 的 load()：只认这几个字段，fetch 必须是个函数）
 *
 *   4. fetch 的调用形式（host.js 的 fetchAs，逐行对齐）：
 *        const res = await f(url, {
 *          method, headers: new Headers(...), body, signal,
 *        })
 *      url = loader 给的 baseURL + 路径（plugins.go 的 url 构造）
 *
 *   5. 请求头里带着 magpie 注入的这些（plugins.go 的常量）：
 *        x-magpie-work-dir   工作目录，**url.PathEscape 编码**（workdir.go）
 *        x-magpie-work-git   "yes" / "no"
 *        x-magpie-fallback   "1"（测试时）
 *      这些都进 Headers 原样交给插件；host.js 不解码，插件自己解。
 *
 *   6. body 是 AI SDK 构造的字符串（OpenAI chat completions 形状）
 *
 * 这个沙箱不模拟 magpie 的 Go 侧进程管理，只模拟它对插件的调用约定——
 * 而那正是插件唯一能看到的东西。
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadAccount } from '../lib/vault.mjs'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✖'} ${name}${detail ? `  ${detail}` : ''}`)
}

/** Go 的 url.PathEscape 等价实现（magpie 用这个编码 work-dir） */
function goPathEscape(s) {
  // unreserved = ALPHA / DIGIT / "-" / "." / "_" / "~"
  const unreserved = /[A-Za-z0-9\-._~]/
  let out = ''
  for (const byte of Buffer.from(s, 'utf8')) {
    const ch = String.fromCharCode(byte)
    if (byte < 0x80 && unreserved.test(ch)) out += ch
    else out += '%' + byte.toString(16).toUpperCase().padStart(2, '0')
  }
  return out
}

// ─────────────────────────── 1. 加载插件（magpie 的 import 方式）
console.log('【1】加载插件')
const mod = await import('../index.mjs')
const plugin = await mod.default({})
check('default 导出是 async 函数并返回对象', plugin && typeof plugin === 'object')
check('有 config 钩子', typeof plugin.config === 'function')
check('有 auth.loader', typeof plugin.auth?.loader === 'function')
check('有 provider.models', typeof plugin.provider?.models === 'function')
check('auth.provider 与 provider.id 一致', plugin.auth?.provider === plugin.provider?.id)

// ─────────────────────────── 2. config 钩子
console.log('\n【2】config 钩子')
const cfg = {}
await plugin.config(cfg)
const prov = cfg.provider?.[plugin.provider.id]
check('config 写入了 provider', Boolean(prov), JSON.stringify(Object.keys(cfg.provider ?? {})))
check('provider 有 name/npm/api', Boolean(prov?.name && prov?.npm && prov?.api))
check('有占位模型（未登录时列表可见）', Object.keys(prov?.models ?? {}).length > 0,
  Object.keys(prov?.models ?? {}).join(','))

// ─────────────────────────── 3. 真实账号 + 模型列表
console.log('\n【3】provider.models（真实账号）')
const account = await loadAccount(process.env.PROBE_UID || '682170992561171')
const auth = {
  type: 'api',
  key: JSON.stringify({ version: 1, uid: account.uid, source: 'browser-login', bot: account.bot }),
}
const models = await plugin.provider.models(prov, { auth })
const acpIds = Object.keys(models).filter((id) => id.startsWith('acp-'))
check('模型列表非空', Object.keys(models).length > 0, `共 ${Object.keys(models).length} 个`)
check('包含 ACP 模型', acpIds.length > 0, `共 ${acpIds.length} 个`)
const acpShape = models[acpIds[0]]
check('ACP 模型字段完整（id/providerID/api/cost/limit/capabilities）',
  Boolean(acpShape?.id && acpShape?.providerID && acpShape?.api && acpShape?.cost && acpShape?.limit && acpShape?.capabilities))
check('ACP 模型声明 toolcall=false（工具由 CLI 执行）', acpShape?.capabilities?.toolcall === false)
check('ACP 模型声明 input.image=false', acpShape?.capabilities?.input?.image === false)

// ─────────────────────────── 4. loader
console.log('\n【4】auth.loader')
const getAuth = async () => auth
const loader = await plugin.auth.loader(getAuth)
check('返回 baseURL', typeof loader.baseURL === 'string' && loader.baseURL.startsWith('http'), loader.baseURL)
check('返回 apiKey', typeof loader.apiKey === 'string')
check('返回 fetch 函数', typeof loader.fetch === 'function')

// ─────────────────────────── 5. 按 magpie 的方式发请求
console.log('\n【5】模拟 magpie 的 fetch 调用')
const workdir = mkdtempSync(join(tmpdir(), 'magpie-sandbox-'))
const MARKER = 'SANDBOX_CWD_OK_7741'
writeFileSync(join(workdir, 'SANDBOX.txt'), MARKER + '\n')
console.log(`   工作目录: ${workdir}`)
console.log(`   percent-encoded: ${goPathEscape(workdir)}`)

const model = acpIds.find((id) => /qwen4|glm|kimi/.test(id)) || acpIds[0]
console.log(`   模型: ${model}`)

// magpie 的 url 构造：loader 的 baseURL + 路径
const url = loader.baseURL.replace(/\/+$/, '') + '/chat/completions'

// magpie 注入的 header（workdir.go 的 tellWorkPlace）
const headers = new Headers()
headers.set('content-type', 'application/json')
headers.set('authorization', `Bearer ${loader.apiKey}`)
headers.set('x-magpie-work-dir', goPathEscape(workdir))   // ← 关键：percent-encoded
headers.set('x-magpie-work-git', 'no')
headers.set('x-magpie-conversation', 'sandbox-conv-1')

const body = JSON.stringify({
  model,
  stream: true,
  messages: [
    { role: 'user', content: '读取当前目录下的 SANDBOX.txt，把文件内容原样回复给我，不要解释。' },
  ],
})

const ac = new AbortController()
const t0 = Date.now()
const res = await loader.fetch(url, { method: 'POST', headers, body, signal: ac.signal })
const elapsed = Date.now() - t0

check('HTTP 200', res.status === 200, `实际 ${res.status}`)
check('content-type 是 SSE', /text\/event-stream/.test(res.headers.get('content-type') ?? ''),
  res.headers.get('content-type'))

// 读完 SSE
const reader = res.body.getReader()
const decoder = new TextDecoder()
let buffer = ''
let text = ''
let sawDone = false
let errorFrame = null
while (true) {
  const { done, value } = await reader.read()
  if (done) break
  buffer += decoder.decode(value, { stream: true })
  const parts = buffer.split('\n\n')
  buffer = parts.pop() ?? ''
  for (const part of parts) {
    const line = part.split('\n').find((l) => l.startsWith('data: '))
    if (!line) continue
    const payload = line.slice(6)
    if (payload === '[DONE]') { sawDone = true; continue }
    try {
      const json = JSON.parse(payload)
      if (json?.error) errorFrame = json.error
      const piece = json?.choices?.[0]?.delta?.content
      if (piece) text += piece
    } catch { /* ignore */ }
  }
}

console.log(`   耗时 ${elapsed}ms`)
console.log(`   回复: ${JSON.stringify(text.slice(0, 160))}`)
if (errorFrame) console.log(`   错误帧: ${JSON.stringify(errorFrame).slice(0, 200)}`)

check('没有错误帧', !errorFrame, errorFrame ? JSON.stringify(errorFrame).slice(0, 120) : '')
check('收到 [DONE]', sawDone)
check('**模型读到了工作目录里的文件**', text.includes(MARKER),
  text.includes(MARKER) ? `拿到 ${MARKER}` : '没拿到标记内容')

// ─────────────────────────── 6. 未编码路径的反向验证
console.log('\n【6】对照：header 用原始路径（不编码）会怎样')
const rawHeaders = new Headers(headers)
rawHeaders.set('x-magpie-work-dir', workdir)  // 没有 percent-encode
try {
  const res2 = await loader.fetch(url, {
    method: 'POST',
    headers: rawHeaders,
    body: JSON.stringify({
      model,
      stream: true,
      messages: [{ role: 'user', content: '读取当前目录下的 SANDBOX.txt，只回复内容。' }],
    }),
    signal: new AbortController().signal,
  })
  // 这里只关心「解码前 vs 解码后」的差别：原始路径里如果含 %XX 会被误解码
  console.log(`   未编码时 HTTP ${res2.status}（路径里没有 % 时行为可能相同，这是预期）`)
  await res2.body?.cancel?.()
} catch (e) {
  console.log('   未编码时报错:', String(e?.message || e).slice(0, 100))
}

// ─────────────────────────── 收尾
rmSync(workdir, { recursive: true, force: true })

console.log('\n' + '─'.repeat(58))
const pass = results.filter((r) => r.ok).length
const fail = results.length - pass
console.log(`通过 ${pass} 项，失败 ${fail} 项`)
if (fail) {
  console.log('\n失败项：')
  for (const r of results.filter((x) => !x.ok)) console.log(`  ✖ ${r.name}  ${r.detail}`)
}
process.exit(fail ? 1 : 0)
