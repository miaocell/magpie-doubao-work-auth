import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAcpSessionStore } from '../lib/acp-session-store.mjs'

test('acp 会话表落盘：新实例（重启）能读回上次记的会话 id（#29 追问）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-store-test-'))
  const file = join(dir, 'acp-sessions.json')
  try {
    const first = createAcpSessionStore(file)
    await first.put('uid-a|session:s1|acp-x', { acpSessionId: 'fake-session-1' })
    await first.put('uid-a|/dir|acp-y', { acpSessionId: 'fake-session-2', cwd: '/dir' })

    const second = createAcpSessionStore(file)
    assert.equal((await second.get('uid-a|session:s1|acp-x'))?.acpSessionId, 'fake-session-1')
    assert.equal((await second.get('uid-a|/dir|acp-y'))?.acpSessionId, 'fake-session-2')
    assert.equal((await second.get('uid-a|/dir|acp-y'))?.cwd, '/dir', '工作目录要随会话表一起落盘')
    assert.equal(await second.get('没记过的键'), undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('acp 会话表：超过上限时按插入顺序淘汰最旧的', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-store-test-'))
  const file = join(dir, 'acp-sessions.json')
  try {
    const store = createAcpSessionStore(file, { max: 2 })
    await store.put('a', { acpSessionId: 'sa' })
    await store.put('b', { acpSessionId: 'sb' })
    await store.put('c', { acpSessionId: 'sc' })
    assert.equal(await store.get('a'), undefined)
    assert.equal((await store.get('b'))?.acpSessionId, 'sb')
    assert.equal((await store.get('c'))?.acpSessionId, 'sc')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('acp 会话表：文件不存在或坏了就当空表，不抛', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'acp-store-test-'))
  const file = join(dir, 'acp-sessions.json')
  try {
    const fresh = createAcpSessionStore(file)
    assert.equal(await fresh.get('x'), undefined)

    await writeFile(file, '{not json', 'utf8')
    const broken = createAcpSessionStore(file)
    assert.equal(await broken.get('x'), undefined, '坏文件不能把插件弄崩')
    await broken.put('k', { acpSessionId: 's' })
    const saved = JSON.parse(await readFile(file, 'utf8'))
    assert.equal(saved.k.acpSessionId, 's')
    assert.equal(typeof saved.k.at, 'number', '要记下最后一次用到的时间，seed 别名靠它判断新鲜度')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
