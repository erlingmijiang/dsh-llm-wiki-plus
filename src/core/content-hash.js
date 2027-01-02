// 规范化内容哈希：换行、尾随空白、Unicode 形式归一后再 hash。
// 解决 verysync 同步后「内容相同但字节不同」的重复计算问题。

import crypto from 'node:crypto'
import fs from 'node:fs'

export function normalizeContent(text) {
  if (typeof text !== 'string') return ''
  return text
    .normalize('NFKC')
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t　]+$/g, '').replace(/\r+$/g, ''))
    .join('\n')
    .replace(/\n+$/g, '\n')
}

export function contentHash(text) {
  const norm = normalizeContent(text)
  return crypto.createHash('sha256').update(norm, 'utf8').digest('hex')
}

/** 给源文件计算身份哈希（内容 hash，与路径无关）。 */
export function sourceIdentity(text) {
  const norm = normalizeContent(text)
  const hash = crypto.createHash('sha256').update(norm, 'utf8').digest('hex')
  return {
    hash,
    length: norm.length,
    lines: norm.split('\n').length,
  }
}

/** 文件级内容哈希：二进制材料（如 PDF）用原始字节，避免按 UTF-8 误读。 */
export function fileContentHash(absPath) {
  const data = fs.readFileSync(absPath)
  return crypto.createHash('sha256').update(data).digest('hex')
}
