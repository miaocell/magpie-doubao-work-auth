#!/usr/bin/env node
/**
 * 生成 releases/<tag>.md。
 *
 * 正文来自 tools/release-notes.mjs，只放用户能感知的改动。
 * 实现细节在 CHANGELOG.md，安装方式在 README，都不在这里重复。
 */
import { writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { NOTES, THANKS, LATEST } from './release-notes.mjs'

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')

// 历史版本列表。
//
// 0.4.8~0.4.13 不在列表里：它们是同一天陆续发的，各自只修一处，
// 已合并进 0.5.0，发行页上不再单独保留。
// 0.4.0 也不在：11-19 当天版本号连改三次，最终落到 0.4.1，从未独立发布。
const TAGS = [
  '0.1.0', '0.2.0', '0.3.0', '0.3.1', '0.3.2', '0.3.3', '0.3.4',
  '0.4.1', '0.4.2', '0.4.3', '0.4.4', '0.4.5', '0.4.6', '0.4.7',
  '0.5.0', '0.5.1', '0.5.2', '0.5.3', '0.5.4', '0.5.5', '0.5.6', '0.5.7',
  '0.6.0-rc.1',
]

const dir = join(root, 'releases')
if (!existsSync(dir)) mkdirSync(dir)

let written = 0
for (const version of TAGS) {
  const items = NOTES[version]
  if (!items?.length) {
    console.error(`✖ ${version} 没有摘要`)
    continue
  }
  let body = items.map((t) => `- ${t}`).join('\n')

  // 致谢放在最后，和正文隔一行。之前只在 CHANGELOG 里写，
  // 发行页上根本看不到——等于没谢。
  const thanks = THANKS[version]
  if (thanks?.length) {
    body += `\n\n---\n\n感谢 ${thanks.join('、')}。`
  }

  writeFileSync(join(dir, `${version}.md`), body + '\n')
  written++
}

for (const v of Object.keys(NOTES)) {
  if (!TAGS.includes(v)) console.warn(`⚠ 摘要含 ${v}，但不在 TAGS 内`)
}

console.log(`写出 ${written} 份，最新 ${LATEST}`)
