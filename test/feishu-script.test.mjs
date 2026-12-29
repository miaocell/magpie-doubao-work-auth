import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { _internal } from '../lib/feishu.mjs'

test('卷影副本脚本写成 .ps1 时带 UTF-8 BOM：中文用户名路径不被 PowerShell 5.1 读乱', () => {
  // 没有 BOM 的 .ps1，Windows PowerShell 5.1 会按系统 ANSI（中文系统 GBK）解码，
  // 路径里的中文就变成乱码、找不到源文件。加 BOM 后一定按 UTF-8 读。
  const source = 'C:\\Users\\张三\\AppData\\Roaming\\LarkShell\\aha\\users\\133c\\profile_explorer\\Network\\Cookies'
  const destination = join(tmpdir(), '快照', 'Cookies-abcd')
  const script = _internal.ps1WithBom(_internal.vssScript(source, destination))
  assert.equal(script.charCodeAt(0), 0xfeff)

  const dir = mkdtempSync(join(tmpdir(), 'feishu-bom-'))
  const file = join(dir, 'vss.ps1')
  writeFileSync(file, script, 'utf8')
  const raw = readFileSync(file)
  assert.deepEqual([...raw.subarray(0, 3)], [0xef, 0xbb, 0xbf], '文件开头应为 UTF-8 BOM')
  assert.ok(raw.toString('utf8').includes('张三'), '中文路径原样保留')
  assert.ok(raw.toString('utf8').includes('ClientAccessible'), '还是卷影副本脚本')
})

test('卷影脚本里路径的单引号会转义，路径不会把脚本截断', () => {
  const script = _internal.vssScript("C:\\Users\\o'brien\\Cookies", 'C:\\tmp\\out')
  assert.ok(script.includes("C:\\Users\\o''brien\\Cookies"))
})

test('票据打分：passport_access_token 最高，重复的同名 Cookie 只算一次', () => {
  const score = _internal.ticketScore([
    { name: 'passport_access_token', value: 'x' },
    { name: 'passport_access_token', value: 'y' },
    { name: 'ttwid', value: 'z' },
  ])
  assert.equal(score, 120)
})
