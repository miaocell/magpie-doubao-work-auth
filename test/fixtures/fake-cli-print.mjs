/**
 * 假 CLI：模拟 `doubao -C <dir> -p - --output-format text`。
 * 读 stdin 当提示词，分几块把回答吐到 stdout；FAKE_PRINT_FAIL=1 时以非零码退出。
 */
let input = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => { input += chunk })
process.stdin.on('end', async () => {
  if (process.env.FAKE_PRINT_FAIL === '1') {
    process.stderr.write('boom: 兜底通道故意失败\n')
    process.exit(3)
  }
  const answer = `收到：${input.trim().slice(0, 40)}`
  for (const piece of [answer.slice(0, 8), answer.slice(8, 20), answer.slice(20)]) {
    if (!piece) continue
    process.stdout.write(piece)
    await new Promise((resolve) => setTimeout(resolve, 20))
  }
})
