import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// 冷却会落盘到 cacheRoot()/challenges/，测试里指到临时目录，别碰真实账号的数据。
const sandbox = await mkdtemp(join(tmpdir(), 'challenge-test-'))
process.env.DOUBAO_WORK_CACHE = join(sandbox, 'cache')
after(() => rm(sandbox, { recursive: true, force: true }))

const { DesktopSession } = await import('../lib/session.mjs')

function fakeSession(uid = 'x') {
  const s = new DesktopSession({ uid })
  s.json = async () => ({})
  return s
}

test('noteChallenge 设置 5 分钟冷却', async () => {
  const s = fakeSession('u1')
  s.noteChallenge()
  assert.ok(s.challengeLeft() > 290_000)
  assert.equal(typeof s.probeChallenge, 'undefined', '不再用 launch 探测放行（会误判）')
  // 等落盘写完
  await new Promise((r) => setTimeout(r, 30))
})

test('冷却落盘：宿主重启（新会话对象）后冷却还在', async () => {
  const s = fakeSession('persist-uid')
  s.noteChallenge(120_000)
  await new Promise((r) => setTimeout(r, 30))
  const again = new DesktopSession({ uid: 'persist-uid' })
  await again.challengeReady
  assert.ok(again.challengeLeft() > 100_000, '落盘的冷却要读回来')
})

test('不同账号的冷却互不影响', async () => {
  const a = fakeSession('uid-a')
  a.noteChallenge(120_000)
  await new Promise((r) => setTimeout(r, 30))
  const b = new DesktopSession({ uid: 'uid-b' })
  await b.challengeReady
  assert.equal(b.challengeLeft(), 0)
})

test('没有 uid 的会话不落盘，也不会出错', async () => {
  const s = new DesktopSession({})
  s.noteChallenge()
  assert.ok(s.challengeLeft() > 0)
  await s.challengeReady
})
