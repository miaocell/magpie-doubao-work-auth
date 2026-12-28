/**
 * 登录方式在这台机器上能不能用。
 *
 * 之前是按 `keyless` 判断的，但 `keyless` 的意思是「不用粘贴 Cookie」，不是
 * 「Windows / macOS 专有」——0.6.0-rc.3.1 新加的「从本机豆包 CLI 账号添加」
 * 只是不碰网页，被那条判断连坐，Linux 上直接不显示（#55）。
 * 所以按能力标记：
 *   cli     —— 只依赖本机 doubao CLI，三个平台都能用
 *   desktop —— 读豆包工作客户端，靠 DPAPI 解密，只有 Windows 能
 *   其它 keyless —— 开浏览器抓 Cookie，Windows / macOS 能，Linux 那条 CDP 路我们没验过
 */
export function loginMethodAllowed(method, platform = process.platform) {
  if (platform === 'linux') return !method?.keyless || method?.cli === true
  if (platform !== 'win32') return !method?.desktop
  return true
}
