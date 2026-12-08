import { test } from 'node:test'
import assert from 'node:assert/strict'

/**
 * 「从豆包工作客户端读取」只在 Windows 上有。
 *
 * 这条约束值得单独测：lib/desktop.mjs 的 masterKey() 无条件读
 * Local State 的 os_crypt.encrypted_key，再交给 lib/dpapi.mjs 用
 * CryptUnprotectData 解——那是 Windows 的 Chromium 布局。macOS 的
 * Chromium 把 Safe Storage 密钥放钥匙串，解密换成 PBKDF2-SHA1 + AES-128-CBC，
 * 完全是另一套（issue #31）。以前入口在 macOS 上也显示，点进去必然失败。
 */

/** 复刻 index.mjs 里的过滤逻辑 */
function visibleMethods(platform, methods) {
  return methods.filter((method) => {
    if (platform === 'linux') return !method.keyless
    if (platform !== 'win32') return !method.desktop
    return true
  })
}

const METHODS = [
  { label: 'paste', keyless: false },
  { label: 'browser', keyless: true },
  { label: 'desktop', keyless: true, desktop: true },
]

test('Windows 上三条入口都在', () => {
  assert.deepEqual(
    visibleMethods('win32', METHODS).map((m) => m.label),
    ['paste', 'browser', 'desktop'],
  )
})

test('macOS 上隐藏「从客户端读取」，浏览器登录仍可用', () => {
  const labels = visibleMethods('darwin', METHODS).map((m) => m.label)
  assert.deepEqual(labels, ['paste', 'browser'])
  assert.ok(!labels.includes('desktop'), 'macOS 上 DPAPI 路径不存在，这个入口不该出现')
})

test('Linux 上只留粘贴 Cookie', () => {
  assert.deepEqual(visibleMethods('linux', METHODS).map((m) => m.label), ['paste'])
})
