// 内容寻址的摄入缓存：输入只参与哈希，不落盘；缓存值按用途校验形状。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const INGEST_PROMPT_VERSION = '2026-12-03.p16.1'

const CACHE_SCHEMA = 1
const CACHE_PARTS = ['.wiki', 'cache', 'extractions']

/**
 * 确定性 JSON 序列化：对象键递归排序，数组顺序保持不变。
 * 仅接受可安全缓存的 JSON 数据；循环引用及不可序列化值会给出清晰错误。
 */
export function stableStringify(value) {
  const ancestors = new WeakSet()

  function serialize(current) {
    if (current === null) return 'null'

    const type = typeof current
    if (type === 'string' || type === 'boolean') return JSON.stringify(current)
    if (type === 'number') {
      if (!Number.isFinite(current)) {
        throw new TypeError('stableStringify: non-finite numbers are not supported')
      }
      return JSON.stringify(current)
    }
    if (type === 'undefined' || type === 'function' || type === 'symbol') {
      throw new TypeError(`stableStringify: ${type} is not supported`)
    }
    if (type === 'bigint') {
      throw new TypeError('stableStringify: bigint is not supported')
    }
    if (current instanceof Error) {
      throw new TypeError('stableStringify: Error objects are not supported')
    }
    if (ancestors.has(current)) {
      throw new TypeError('stableStringify: circular reference detected')
    }

    ancestors.add(current)
    try {
      if (Array.isArray(current)) {
        return `[${current.map((item) => serialize(item)).join(',')}]`
      }
      const entries = Object.keys(current)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${serialize(current[key])}`)
      return `{${entries.join(',')}}`
    } finally {
      ancestors.delete(current)
    }
  }

  return serialize(value)
}

/** 返回输入内容的 SHA-256 hex；原始输入不会成为路径或缓存内容。 */
export function extractionCacheKey(input) {
  const canonical = stableStringify({ schema: 1, ...input })
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function valueMatchesKind(value, kind) {
  if (!isRecord(value) || value instanceof Error) return false
  if (kind === 'outline') return typeof value.outline === 'string'
  if (kind === 'extract') return Array.isArray(value.claims)
  if (kind === 'consolidate') {
    return Array.isArray(value.claims) && typeof value.digest === 'string'
  }
  return true
}

function assertCacheableValue(value, kind) {
  if (!valueMatchesKind(value, kind)) {
    if (value === undefined || typeof value === 'function' || value instanceof Error) {
      throw new TypeError('ExtractionCache: Error, function, and undefined values cannot be cached')
    }
    if (kind === 'outline') {
      throw new TypeError('ExtractionCache: outline values must be objects with a string outline')
    }
    if (kind === 'extract') {
      throw new TypeError('ExtractionCache: extract values must be objects with a claims array')
    }
    if (kind === 'consolidate') {
      throw new TypeError('ExtractionCache: consolidate values must have a claims array and a string digest')
    }
    throw new TypeError('ExtractionCache: cached values must be objects')
  }
  // 同时拒绝嵌套的 Error、函数、undefined、循环引用及其他非 JSON 数据。
  stableStringify(value)
}

export class ExtractionCache {
  constructor(vaultRoot) {
    this.directory = path.resolve(vaultRoot, ...CACHE_PARTS)
  }

  pathFor(key) {
    return path.join(this.directory, `${key}.json`)
  }

  get(input, { kind } = {}) {
    const key = extractionCacheKey(input)
    const normalizedKind = kind ?? null
    const filePath = this.pathFor(key)
    let text

    try {
      text = fs.readFileSync(filePath, 'utf8')
    } catch (error) {
      return {
        hit: false,
        key,
        reason: error?.code === 'ENOENT' ? 'not_found' : 'read_failed',
      }
    }

    let record
    try {
      record = JSON.parse(text)
    } catch {
      return { hit: false, key, reason: 'invalid_json' }
    }

    if (
      !isRecord(record)
      || record.schema !== CACHE_SCHEMA
      || typeof record.key !== 'string'
      || !Object.hasOwn(record, 'kind')
      || typeof record.createdAt !== 'string'
      || !Object.hasOwn(record, 'value')
    ) {
      return { hit: false, key, reason: 'invalid_shape' }
    }
    if (record.key !== key) return { hit: false, key, reason: 'key_mismatch' }
    if (record.kind !== normalizedKind) return { hit: false, key, reason: 'kind_mismatch' }
    if (!valueMatchesKind(record.value, normalizedKind)) {
      return { hit: false, key, reason: 'invalid_value' }
    }

    return { hit: true, key, value: record.value }
  }

  set(input, value, { kind } = {}) {
    const normalizedKind = kind ?? null
    assertCacheableValue(value, normalizedKind)
    const key = extractionCacheKey(input)
    const filePath = this.pathFor(key)
    const record = {
      schema: CACHE_SCHEMA,
      key,
      kind: normalizedKind,
      createdAt: new Date().toISOString(),
      value,
    }
    const contents = `${stableStringify(record)}\n`

    fs.mkdirSync(this.directory, { recursive: true })
    const temporaryPath = path.join(
      this.directory,
      `.${key}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`,
    )

    try {
      fs.writeFileSync(temporaryPath, contents, { encoding: 'utf8', flag: 'wx', mode: 0o600 })
      fs.renameSync(temporaryPath, filePath)
    } finally {
      // rename 成功后临时路径已不存在；失败时尽力清理，不掩盖原始错误。
      try {
        fs.unlinkSync(temporaryPath)
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          // 清理失败不应掩盖写入异常；成功 rename 后也没有需要报告的写失败。
        }
      }
    }

    return { key, path: filePath }
  }
}
