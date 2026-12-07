#!/usr/bin/env node
/**
 * 真 magpie 端到端验证：直接打 magpie 的 HTTP 网关，走完整链路。
 *
 *   magpie 网关 → provider 路由 → 插件 fetch → ACP → 豆包 CLI → 读本地文件
 *   magpie 网关 → provider 路由 → 插件 fetch → 网页反代 → 豆包云端
 *
 * 为什么不用模拟：模拟只能覆盖「插件与 magpie 的交互面」，覆盖不了 magpie
 * 自己的中间层。这次就靠它发现了两件事——
 *
 *   1. work-dir header 的值是 percent-encoded 的（源码注释写明 decodeURIComponent）
 *   2. magpie 不是读 agent 传的 header，而是从**对话正文**里解析工作目录
 *      （internal/gateway/workdir.go 的 workPlace），认这几种写法：
 *        Claude Code  「Primary working directory: /x」
 *        Codex        <environment_context><cwd>/x</cwd>
 *        OpenCode     <env>…Working directory: /x…</env>
 *        Pi           <cwd>/x</cwd> 或「Current working directory: /x」
 *      没写就压根不设 header，插件只能退回自己的 cwd。
 *
 * 用法：
 *   node tools/e2e-magpie.mjs                 跑全部
 *   node tools/e2e-magpie.mjs --acp           只跑 ACP 那条路
 *   node tools/e2e-magpie.mjs --web           只跑网页那条路
 *   MAGPIE_BASE=http://127.0.0.1:3425 MAGPIE_KEY=magpie ...
 */
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const BASE = process.env.MAGPIE_BASE || 'http://127.0.0.1:3425'
const KEY = process.env.MAGPIE_KEY || 'magpie'
const only = process.argv.includes('--acp') ? 'acp'
  : process.argv.includes('--web') ? 'web'
  : 'both'

const results = []
function check(name, ok, detail = '') {
  results.push({ name, ok, detail })
  console.log(`${ok ? '✓' : '✖'} ${name}${detail ? `  ${detail}` : ''}`)
  return ok
}

async function listModels() {
  const res = await fetch(`${BASE}/v1/models`, { headers: { authorization: `Bearer ${KEY}` } })
  if (!res.ok) throw new Error(`列模型失败 HTTP ${res.status}`)
  const json = await res.json()
  return (json.data ?? []).map((m) => m.id)
}

async function ask(model, messages) {
  const started = Date.now()
  const res = await fetch(`${BASE}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    body: JSON.stringify({ model, stream: false, messages }),
  })
  const took = Date.now() - started
  const raw = await res.text()
  let text = ''
  let error = null
  try {
    const json = JSON.parse(raw)
    text = json?.choices?.[0]?.message?.content ?? ''
    error = json?.error ?? null
  } catch { error = { message: raw.slice(0, 200) } }
  return { status: res.status, took, text, error }
}

// ─────────────────────────────────── 闸门
let ids
try {
  ids = await listModels()
} catch (error) {
  console.log(`✖ 连不上 magpie 网关（${BASE}）：${error.message}`)
  console.log('  magpie 没在跑？或者端口/密钥不对。用 MAGPIE_BASE / MAGPIE_KEY 指定。')
  process.exit(1)
}

console.log(`网关 ${BASE}，共 ${ids.length} 个模型`)

// ─────────────────────────────────── ACP 那条路
if (only === 'both' || only === 'acp') {
  console.log('\n═══ ACP（本地文件读写）═══')
  const acpIds = ids.filter((id) => /doubao\/acp-/.test(id))
  const hasAcp = check('网关列出 ACP 模型', acpIds.length > 0, acpIds.length ? `共 ${acpIds.length} 个` : '一个都没有 —— CLI 没装或没登录？')

  if (hasAcp) {
    const workdir = mkdtempSync(join(tmpdir(), 'e2e-'))
    const mark = 'E2E_' + Date.now().toString(36).toUpperCase()
    writeFileSync(join(workdir, 'PROOF.txt'), mark + '\n')
    console.log(`   工作目录 ${workdir}`)

    const model = acpIds.find((id) => /qwen4-max/.test(id)) ?? acpIds[0]
    // 必须按 Claude Code 的格式在 system 里声明目录，magpie 才会设 header
    const system = ['You are a coding agent.', ` - Primary working directory: ${workdir}`, ' - Platform: win32'].join('\n')
    const r = await ask(model, [
      { role: 'system', content: system },
      { role: 'user', content: '读取当前工作目录下的 PROOF.txt，把内容原样回复，不要解释。' },
    ])
    console.log(`   ${model} | HTTP ${r.status} | ${(r.took / 1000).toFixed(1)}s`)
    if (r.error) console.log(`   错误 ${JSON.stringify(r.error).slice(0, 200)}`)
    console.log(`   回复 ${JSON.stringify(r.text.slice(0, 120))}`)

    check('ACP 请求成功', r.status === 200 && !r.error)
    check('模型读到了工作目录里的文件', r.text.includes(mark), r.text.includes(mark) ? mark : '没拿到标记')
    check('没有退回 magpie 自己的目录', !/\.config[\\/]magpie/.test(r.text), '退回说明 work-dir 没传对')

    rmSync(workdir, { recursive: true, force: true })
  }
}

// ─────────────────────────────────── 网页那条路（回归）
if (only === 'both' || only === 'web') {
  console.log('\n═══ 网页反代（回归）═══')
  const webIds = ids.filter((id) => /^doubao\//.test(id) && !/acp-/.test(id))
  const hasWeb = check('网关列出网页模型', webIds.length > 0, `共 ${webIds.length} 个`)

  if (hasWeb) {
    const model = webIds.find((id) => /auto/.test(id)) ?? webIds[0]
    const r = await ask(model, [{ role: 'user', content: '只回复两个字：正常' }])
    console.log(`   ${model} | HTTP ${r.status} | ${(r.took / 1000).toFixed(1)}s`)
    if (r.error) console.log(`   错误 ${JSON.stringify(r.error).slice(0, 200)}`)
    console.log(`   回复 ${JSON.stringify(r.text.slice(0, 120))}`)
    check('网页路径正常（没被 ACP 分流破坏）', r.status === 200 && !r.error && r.text.length > 0)
  }
}

// ─────────────────────────────────── 汇总
console.log('\n' + '─'.repeat(56))
const pass = results.filter((r) => r.ok).length
const fail = results.length - pass
console.log(`通过 ${pass} / ${results.length}`)
if (fail) {
  console.log('\n失败项：')
  for (const r of results.filter((x) => !x.ok)) console.log(`  ✖ ${r.name}  ${r.detail}`)
}
process.exit(fail ? 1 : 0)
