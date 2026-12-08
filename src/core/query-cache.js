// P2-7：查询侧证据复用缓存（可重建派生物，删除无副作用）。
// 铁律：
// 1. 只缓存「源文本位置 / 候选文件 / 证据位置 / 查询改写」，绝不缓存最终事实答案；
//    写入含 answer / finalAnswer / 结论 类字段直接拒绝（schema 守卫，读盘时同样校验）。
// 2. hard key 绑定：规范化查询 + 源哈希集合 + claims revision + 本体版本 + 模型/prompt 版本；
//    完全同 key 才 hard reuse。任一绑定变化 → key 自然失效，无需主动清理。
// 3. 语义近似只作 soft prior：同版本绑定下按 token 重叠找近似 key，
//    返回 soft:true 标记，调用方必须重读当前原文验证后才能使用。
// 4. 风格对齐 extraction-cache.js：内容寻址、原子写、损坏降级 miss。
// 落盘 .wiki/cache/queries/；容量上限按 lastUsedAt 做 LRU 淘汰。

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { stableStringify } from './extraction-cache.js'
import { tokenize } from './search-index.js'

const CACHE_SCHEMA = 1
const CACHE_PARTS = ['.wiki', 'cache', 'queries']

/** 默认容量上限：超出按 lastUsedAt 最旧淘汰。 */
export const QUERY_CACHE_MAX_ENTRIES = 500
/** soft prior 的最低 token Jaccard 相似度；低于它不作近似推荐。 */
export const SOFT_MIN_SIMILARITY = 0.5

/** entry 顶层白名单：只允许证据定位类字段。 */
const ENTRY_FIELDS = new Set(['rewrittenQuery', 'candidates', 'evidenceLocs', 'stats'])

/**
 * 规范化查询：全角转半角、全角空格转普通空格、空白折叠、trim、小写。
 * 中文字符不受影响（toLowerCase 对 CJK 是恒等变换）。
 */
export function normalizeQuery(q) {
  let s = String(q ?? '')
  // 全角 ASCII（！～）→ 半角（!~）
  s = s.replace(/[！-～]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
  // 全角空格 → 普通空格，再折叠所有空白
  s = s.replace(/　/g, ' ')
  s = s.replace(/\s+/g, ' ').trim().toLowerCase()
  return s
}

/** 源哈希集合规范化：去重 + 排序，保证「集合」语义与顺序无关。 */
function normalizeSourceHashes(sourceHashes) {
  const list = (sourceHashes ?? []).map((h) => String(h))
  return [...new Set(list)].sort()
}

/**
 * hard reuse 缓存键：stableStringify + sha256。
 * 任一绑定字段（查询 / 源哈希集合 / claimsHash / ontologyVersion / model / promptVersion）
 * 变化都会得到不同 key；缺省字段按 null 参与哈希，保证确定性。
 */
export function queryCacheKey({ query, sourceHashes, claimsHash, ontologyVersion, model, promptVersion }) {
  const canonical = stableStringify({
    schema: CACHE_SCHEMA,
    query: normalizeQuery(query),
    sourceHashes: normalizeSourceHashes(sourceHashes),
    claimsHash: claimsHash ?? null,
    ontologyVersion: ontologyVersion ?? null,
    model: model ?? null,
    promptVersion: promptVersion ?? null,
  })
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex')
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 答案类字段判定：英文 answer/finalAnswer/conclusion 变体 + 中文「答案 / 结论」。 */
function isAnswerLikeKey(key) {
  const k = String(key).toLowerCase().replace(/[_\-\s]/g, '')
  if (/^(final)?answers?$/.test(k)) return true
  if (/^conclusions?$/.test(k)) return true
  if (k.includes('答案') || k.includes('结论')) return true
  return false
}

/** 递归扫描：任何层级出现答案类字段都拒绝（缓存只存证据位置，不存事实结论）。 */
function assertNoAnswerFields(value) {
  if (Array.isArray(value)) {
    for (const item of value) assertNoAnswerFields(item)
    return
  }
  if (!isRecord(value)) return
  for (const key of Object.keys(value)) {
    if (isAnswerLikeKey(key)) {
      throw new TypeError(`QueryCache: 答案类字段 "${key}" 不允许缓存（只缓存证据位置，不缓存最终答案）`)
    }
    assertNoAnswerFields(value[key])
  }
}

/** 校验 entry 形状；非法直接抛 TypeError。返回规范化后的 entry（补默认值）。 */
function validateEntry(entry) {
  if (!isRecord(entry)) {
    throw new TypeError('QueryCache: entry 必须是对象')
  }
  for (const key of Object.keys(entry)) {
    if (!ENTRY_FIELDS.has(key)) {
      throw new TypeError(`QueryCache: entry 不允许字段 "${key}"（只允许 rewrittenQuery/candidates/evidenceLocs/stats）`)
    }
  }
  assertNoAnswerFields(entry)

  if (Object.hasOwn(entry, 'rewrittenQuery') && typeof entry.rewrittenQuery !== 'string') {
    throw new TypeError('QueryCache: rewrittenQuery 必须是字符串')
  }
  const candidates = entry.candidates ?? []
  if (!Array.isArray(candidates)) {
    throw new TypeError('QueryCache: candidates 必须是数组')
  }
  for (const c of candidates) {
    if (!isRecord(c) || typeof c.path !== 'string' || typeof c.srcHash !== 'string') {
      throw new TypeError('QueryCache: candidate 必须含字符串 path 与 srcHash')
    }
    if (Object.hasOwn(c, 'locator') && c.locator !== null && typeof c.locator !== 'string') {
      throw new TypeError('QueryCache: candidate.locator 必须是字符串或 null')
    }
    for (const field of ['charStart', 'charEnd']) {
      if (Object.hasOwn(c, field) && (!Number.isInteger(c[field]) || c[field] < 0)) {
        throw new TypeError(`QueryCache: candidate.${field} 必须是非负整数`)
      }
    }
    if (Number.isInteger(c.charStart) && Number.isInteger(c.charEnd) && c.charStart > c.charEnd) {
      throw new TypeError('QueryCache: candidate.charStart 不能大于 charEnd')
    }
  }
  const evidenceLocs = entry.evidenceLocs ?? []
  if (!Array.isArray(evidenceLocs)) {
    throw new TypeError('QueryCache: evidenceLocs 必须是数组')
  }
  for (const loc of evidenceLocs) {
    if (!isRecord(loc) && typeof loc !== 'string') {
      throw new TypeError('QueryCache: evidenceLocs 每项必须是对象或字符串')
    }
  }
  if (Object.hasOwn(entry, 'stats') && !isRecord(entry.stats)) {
    throw new TypeError('QueryCache: stats 必须是对象')
  }
  // 拒绝嵌套 Error / 函数 / undefined / 循环引用等非 JSON 数据。
  stableStringify(entry)
  return entry
}

/** 读盘记录的基础形状校验（损坏 / 篡改一律降级）。 */
function recordShapeOk(record, key) {
  return isRecord(record)
    && record.schema === CACHE_SCHEMA
    && record.key === key
    && typeof record.createdAt === 'string'
    && typeof record.lastUsedAt === 'string'
    && Object.hasOwn(record, 'entry')
}

/** entry 读盘校验：形状非法或含答案字段都按损坏处理，不抛出。 */
function entryReadable(entry) {
  try {
    validateEntry(entry)
    return true
  } catch {
    return false
  }
}

/** 集合相等（已规范化排序去重后逐项比较）。 */
function sameHashes(a, b) {
  if (a.length !== b.length) return false
  return a.every((h, i) => h === b[i])
}

export class QueryCache {
  /**
   * @param vaultRoot 库根
   * @param opts maxEntries 容量上限（默认 500）；softMinSimilarity soft 阈值（默认 0.5）
   */
  constructor(vaultRoot, { maxEntries = QUERY_CACHE_MAX_ENTRIES, softMinSimilarity = SOFT_MIN_SIMILARITY } = {}) {
    this.directory = path.resolve(vaultRoot, ...CACHE_PARTS)
    this.maxEntries = maxEntries
    this.softMinSimilarity = softMinSimilarity
  }

  pathFor(key) {
    return path.join(this.directory, `${key}.json`)
  }

  /** 原子写：临时文件 + rename，失败尽力清理临时文件，不掩盖原始错误。 */
  #writeAtomic(key, record) {
    const filePath = this.pathFor(key)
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
      try {
        fs.unlinkSync(temporaryPath)
      } catch {
        // rename 成功后临时文件已不存在；清理失败不掩盖写入异常。
      }
    }
    return filePath
  }

  /**
   * hard reuse 读取：完全同 key 才命中。
   * @returns {status:'hit', entry} | {status:'miss', key, reason}
   * 命中时刷新 lastUsedAt（LRU 依据；刷新失败不影响命中）。
   */
  get(key) {
    const filePath = this.pathFor(key)
    let text
    try {
      text = fs.readFileSync(filePath, 'utf8')
    } catch (error) {
      return { status: 'miss', key, reason: error?.code === 'ENOENT' ? 'not_found' : 'read_failed' }
    }
    let record
    try {
      record = JSON.parse(text)
    } catch {
      return { status: 'miss', key, reason: 'invalid_json' }
    }
    if (!recordShapeOk(record, key)) {
      return { status: 'miss', key, reason: 'invalid_shape' }
    }
    if (!entryReadable(record.entry)) {
      return { status: 'miss', key, reason: 'invalid_value' }
    }
    // 刷新 LRU 时间戳（尽力而为：写失败仍返回命中）。
    try {
      record.lastUsedAt = new Date().toISOString()
      this.#writeAtomic(key, record)
    } catch {
      // 缓存是派生物，刷新失败不影响本次复用。
    }
    return { status: 'hit', entry: record.entry }
  }

  /**
   * 写入缓存条目。entry 只允许 { rewrittenQuery, candidates, evidenceLocs, stats }；
   * 任何层级出现答案类字段直接抛 TypeError。
   * @param key queryCacheKey 产出的 64 位 hex
   * @param entry 证据定位条目
   * @param meta 可选绑定元信息 { query, sourceHashes, claimsHash, ontologyVersion }；
   *             提供后该条目才参与 softMatch（hard key 本身已绑定全部版本，meta 只供近似检索）。
   */
  put(key, entry, meta = {}) {
    if (typeof key !== 'string' || !/^[a-f0-9]{64}$/.test(key)) {
      throw new TypeError('QueryCache: key 必须是 queryCacheKey 产出的 64 位 hex')
    }
    const validated = validateEntry(entry)
    const now = new Date().toISOString()
    const hasBinding = meta != null && (meta.query != null || meta.claimsHash != null || meta.ontologyVersion != null || meta.sourceHashes != null)
    const record = {
      schema: CACHE_SCHEMA,
      key,
      createdAt: now,
      lastUsedAt: now,
      // softMatch 依据：规范化查询 + 版本绑定；未提供 meta 的条目不参与 soft。
      query: hasBinding ? normalizeQuery(meta.query ?? '') : null,
      binding: hasBinding
        ? {
            sourceHashes: normalizeSourceHashes(meta.sourceHashes),
            claimsHash: meta.claimsHash ?? null,
            ontologyVersion: meta.ontologyVersion ?? null,
          }
        : null,
      entry: validated,
    }
    const filePath = this.#writeAtomic(key, record)
    this.#evict(key)
    return { key, path: filePath }
  }

  /**
   * soft prior：同版本绑定（源哈希集合 + claimsHash + ontologyVersion 完全一致）下，
   * 按规范化查询的 token Jaccard 重叠找最相近条目。
   * 版本不同绝不 soft；返回 soft:true，调用方必须重读当前原文验证。
   * @returns {status:'soft', soft:true, key, entry, similarity} | {status:'miss', reason}
   */
  softMatch(query, { sourceHashes, claimsHash, ontologyVersion } = {}) {
    const norm = normalizeQuery(query)
    const queryTokens = new Set(tokenize(norm))
    if (queryTokens.size === 0) return { status: 'miss', reason: 'empty_query' }

    const wantedHashes = normalizeSourceHashes(sourceHashes)
    const wantedClaims = claimsHash ?? null
    const wantedOntology = ontologyVersion ?? null

    let files
    try {
      files = fs.readdirSync(this.directory)
    } catch {
      return { status: 'miss', reason: 'not_found' }
    }

    let best = null
    for (const name of files) {
      if (!name.endsWith('.json')) continue
      let record
      try {
        record = JSON.parse(fs.readFileSync(path.join(this.directory, name), 'utf8'))
      } catch {
        continue // 损坏文件直接跳过
      }
      const key = name.slice(0, -'.json'.length)
      if (!recordShapeOk(record, key)) continue
      if (!record.binding || typeof record.query !== 'string') continue
      // 版本绑定必须完全一致：任一不同绝不 soft。
      if (record.binding.claimsHash !== wantedClaims) continue
      if (record.binding.ontologyVersion !== wantedOntology) continue
      if (!sameHashes(record.binding.sourceHashes, wantedHashes)) continue
      if (!entryReadable(record.entry)) continue

      const entryTokens = new Set(tokenize(record.query))
      if (entryTokens.size === 0) continue
      let inter = 0
      for (const t of queryTokens) if (entryTokens.has(t)) inter++
      const union = queryTokens.size + entryTokens.size - inter
      const similarity = union > 0 ? inter / union : 0
      if (similarity < this.softMinSimilarity) continue
      if (!best || similarity > best.similarity) {
        best = { status: 'soft', soft: true, key, entry: record.entry, similarity }
      }
    }
    return best ?? { status: 'miss', reason: 'no_similar' }
  }

  /** LRU 淘汰：超过容量上限时按 lastUsedAt 最旧删除；刚写入的 key 永不淘汰。 */
  #evict(protectedKey) {
    let files
    try {
      files = fs.readdirSync(this.directory).filter((n) => n.endsWith('.json'))
    } catch {
      return
    }
    if (files.length <= this.maxEntries) return
    const rows = []
    for (const name of files) {
      const key = name.slice(0, -'.json'.length)
      if (key === protectedKey) continue
      let lastUsedAt = ''
      let createdAt = ''
      try {
        const record = JSON.parse(fs.readFileSync(path.join(this.directory, name), 'utf8'))
        if (isRecord(record)) {
          lastUsedAt = typeof record.lastUsedAt === 'string' ? record.lastUsedAt : ''
          createdAt = typeof record.createdAt === 'string' ? record.createdAt : ''
        }
      } catch {
        // 损坏文件视为最旧，优先清理。
      }
      rows.push({ name, lastUsedAt, createdAt, key })
    }
    // 时间戳升序；同毫秒按 createdAt、key 决出确定性顺序。
    rows.sort((a, b) =>
      a.lastUsedAt.localeCompare(b.lastUsedAt)
      || a.createdAt.localeCompare(b.createdAt)
      || a.key.localeCompare(b.key))
    const excess = files.length - this.maxEntries
    for (const row of rows.slice(0, excess)) {
      try {
        fs.unlinkSync(path.join(this.directory, row.name))
      } catch {
        // 淘汰失败不影响写入结果；下次写入再试。
      }
    }
  }
}