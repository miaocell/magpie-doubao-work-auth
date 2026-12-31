/**
 * 概览页的本机服务（127.0.0.1，只监听回环）。
 *
 * 为什么不是把页面直接交给 magpie 的 page 机制：那个沙箱的 CSP 是
 * `connect-src 'none'`，页面连自己的 `fetch('/api/…')` 都发不出去；
 * 数据要跟着插件进程走，就只好自己起一个小服务把页面和接口都端出去。
 * `magpie.page` 里的入口（page/entry.html）只负责把窗口里的 frame 导航到这里。
 */
import { createServer } from 'node:http'
import { readFile } from 'node:fs/promises'
import { extname, join, normalize, sep } from 'node:path'

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
}

// 页面只从自己这个地址拿东西；允许被 magpie 的窗口（桌面 wails://、web 的 http）框住。
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data:",
  "connect-src 'self'",
  "frame-ancestors * wails: http://wails.localhost https://wails.localhost",
].join('; ')

/**
 * @param {object} opts
 * @param {number} opts.port
 * @param {string} opts.pageDir   页面文件所在目录
 * @param {() => Promise<object>|object} opts.snapshot  返回页面上用的一份数据
 * @param {() => Promise<void>|void} [opts.onRefresh]   点「刷新」时先做的事（比如清额度缓存）
 * @returns {Promise<{ port: number, url: string, close: () => Promise<void> }>}
 */
export function startOverviewServer({ port = 3477, pageDir, snapshot, onRefresh, host = '127.0.0.1' }) {
  // 去掉结尾的分隔符：fileURLToPath 给的目录带斜杠，拼 root + sep 会变成两个
  // 目录路径可能带结尾分隔符（fileURLToPath 给的带）：统一成「目录 + 分隔符」再比
  const root = normalize(pageDir)
  const rootPrefix = root.endsWith(sep) ? root : root + sep

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${host}:${port}`)
      const path = decodeURIComponent(url.pathname)

      if (path === '/api/snapshot' && req.method === 'GET') {
        const data = await snapshot()
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(data))
        return
      }
      if (path === '/api/refresh' && req.method === 'POST') {
        try { await onRefresh?.() } catch { /* 刷不动的账户自己会在快照里显示错误 */ }
        const data = await snapshot()
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        res.end(JSON.stringify(data))
        return
      }

      let rel = path === '/' ? '/index.html' : path
      const file = normalize(join(root, rel))
      if (!file.startsWith(rootPrefix)) { res.writeHead(403); res.end(); return }
      let body
      try { body = await readFile(file) } catch { res.writeHead(404); res.end('not found'); return }
      res.writeHead(200, {
        'content-type': MIME[extname(file)] ?? 'application/octet-stream',
        'content-security-policy': CSP,
        'referrer-policy': 'no-referrer',
        'cache-control': 'no-cache',
      })
      res.end(body)
    } catch (error) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(String(error?.message || error))
    }
  })

  return new Promise((resolve, reject) => {
    server.once('error', reject)
    // 不因为这个服务让进程一直活着：插件宿主本来就在跑，服务跟着它的生命周期走；
    // 测试和 CLI 里 import 插件时不该被一个监听端口拖住不退出。
    server.unref?.()
    server.listen(port, host, () => {
      const address = server.address()
      resolve({
        port: address.port,
        url: `http://${host}:${address.port}/`,
        close: () => new Promise((done) => server.close(() => done())),
      })
    })
  })
}
