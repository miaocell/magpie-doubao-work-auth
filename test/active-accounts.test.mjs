import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createActiveAccounts } from '../lib/active-accounts.mjs'

test('在用账号：记过才知道，重启后还在，过期的自然消失', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'active-'))
  const file = join(dir, 'active.json')
  try {
    let clock = 1_000_000
    const store = createActiveAccounts(file, { now: () => clock, maxAgeMs: 1000 })
    assert.equal(store.has('a'), false)
    store.touch('a')
    assert.equal(store.has('a'), true)

    // 换一个实例模拟重启：从文件读回来
    const again = createActiveAccounts(file, { now: () => clock, maxAgeMs: 1000 })
    assert.equal(again.has('a'), true, '重启后仍然记得')

    // 超过 maxAge 就不再算
    clock += 5000
    const later = createActiveAccounts(file, { now: () => clock, maxAgeMs: 1000 })
    assert.equal(later.has('a'), false, '太久没被用过的账号不该继续列')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
