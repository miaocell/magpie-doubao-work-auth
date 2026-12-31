import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { promptFromHistory, streamPrint } from '../lib/cli-print.mjs'

const here = dirname(fileURLToPath(import.meta.url))
const fakeExe = process.execPath
const fakeArgs = [join(here, 'fixtures', 'fake-cli-print.mjs')]

test('promptFromHistory：把多轮压成一段，system 不进正文', () => {
  const prompt = promptFromHistory([
    { role: 'system', content: '你是助手' },
    { role: 'user', content: '第一问' },
    { role: 'assistant', content: '答一' },
    { role: 'user', content: [{ type: 'text', text: '第二问' }] },
  ])
  assert.equal(prompt, '用户：第一问\n\n助手：答一\n\n用户：第二问')
  assert.ok(!prompt.includes('你是助手'))
  assert.equal(promptFromHistory(undefined), '')
})

test('streamPrint：stdout 分块吐出来，拼起来就是完整回答', async () => {
  let text = ''
  for await (const piece of streamPrint({ exe: fakeExe, args: fakeArgs, cwd: tmpdir(), prompt: '你好世界' })) {
    text += piece
  }
  assert.equal(text, '收到：你好世界')
})

test('streamPrint：非零退出码抛 acp_print_failed，带上 stderr', async () => {
  const prev = process.env.FAKE_PRINT_FAIL
  process.env.FAKE_PRINT_FAIL = '1'
  try {
    let error = null
    try {
      for await (const _ of streamPrint({ exe: fakeExe, args: fakeArgs, cwd: tmpdir(), prompt: 'x' })) { /* drain */ }
    } catch (cause) { error = cause }
    assert.ok(error, '应该抛错')
    assert.equal(error.code, 'acp_print_failed')
    assert.match(error.message, /兜底通道故意失败/)
  } finally {
    if (prev === undefined) delete process.env.FAKE_PRINT_FAIL
    else process.env.FAKE_PRINT_FAIL = prev
  }
})

test('streamPrint：超时抛 acp_print_timeout（进程会一直挂着的那种）', async () => {
  // 用 node 自己跑一个永不退出的脚本
  const hang = join(here, 'fixtures', 'fake-cli-print-hang.mjs')
  let error = null
  try {
    for await (const _ of streamPrint({ exe: fakeExe, args: [hang], cwd: tmpdir(), prompt: 'x', timeoutMs: 120 })) { /* drain */ }
  } catch (cause) { error = cause }
  assert.ok(error, '应该超时抛错')
  assert.equal(error.code, 'acp_print_timeout')
})
