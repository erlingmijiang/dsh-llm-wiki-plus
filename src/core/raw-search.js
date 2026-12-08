// P1-C：未摄入证据旁路（LENS 式）。
// 断言检索不足时，只读检索 notes/ 与 sources/（含旧 raw/sources/）原文，给研究线索。
// 铁律：
// 1. 结果显式标记 not_claim_truth —— 原文未经断言闸门校验，不是库内真相；
// 2. 硬预算：扫描文件数 / 单文件读取量 / 返回条数 / 摘要字符总量 / 时间，全部可配且强制；
// 3. 绝不写库、绝不自动升格为断言；要成为知识必须走摄入 + 审阅。

import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { vaultPaths } from './store.js'
import { SearchIndex, makeDoc, tokenize } from './search-index.js'
import { ledgerSourceIndexSync } from './ingest-ledger.js'

export const RAW_BUDGET = Object.freeze({
  maxFiles: 600,        // 最多扫描多少个 .md 文件
  maxFileChars: 20000,  // 单文件最多读多少字符
  maxResults: 5,        // 最多返回几条命中
  maxSnippetChars: 300, // 单条摘要上限
  maxTotalChars: 4000,  // 所有摘要合计字符上限
  timeBudgetMs: 1500,   // 扫描时间预算（文件间检查）
})

export const RAW_DISCLAIMER = '原文旁路证据：未经断言闸门校验，不是库内真相（not_claim_truth）。仅供研究线索；摄入并经审阅后才能成为断言。'

/** 有界读取：大文件只读头部，避免整文件进内存。 */
function readHead(full, maxChars) {
  const st = fs.statSync(full)
  if (st.size <= maxChars * 3) return fs.readFileSync(full, 'utf8').slice(0, maxChars)
  const fd = fs.openSync(full, 'r')
  try {
    const buf = Buffer.alloc(maxChars * 3)
    const n = fs.readSync(fd, buf, 0, buf.length, 0)
    return buf.slice(0, n).toString('utf8').slice(0, maxChars)
  } finally {
    fs.closeSync(fd)
  }
}

/** 摘要窗口：折叠空白后，定位任一查询词的首次出现，取前后窗口。 */
export function bestWindow(body, query, maxChars) {
  const flat = String(body ?? '').replace(/\s+/g, ' ').trim()
  const lower = flat.toLowerCase()
  let at = -1
  for (const t of tokenize(query)) {
    const i = lower.indexOf(t.toLowerCase())
    if (i >= 0 && (at < 0 || i < at)) at = i
  }
  const half = Math.floor(maxChars / 2)
  const start = at > half ? at - half : 0
  return flat.slice(start, start + maxChars)
}

/** 只读检索原文证据。
 *  @param vaultRoot 库根
 *  @param query 查询串
 *  @param opts 预算覆盖 + includeNotes/includeSources + evidenceSrcs（调用方传入的断言证据 src 集合，判 notes 是否已摄入）
 *  @returns {hits, budget, disclaimer}；hits 每条带 ingested / not_claim_truth 标记
 */
export function searchRawEvidence(vaultRoot, query, opts = {}) {
  const budget = { ...RAW_BUDGET, ...opts }
  const t0 = Date.now()
  const P = vaultPaths(vaultRoot)
  const idx = new SearchIndex()
  let filesScanned = 0
  let truncated = false
  let stop = false

  const roots = []
  if (opts.includeNotes !== false) roots.push(P.notes)
  if (opts.includeSources !== false) {
    roots.push(P.sources)
    roots.push(P.rawSources) // 旧库兼容
  }

  // P2-7 查询侧缓存复用：候选只约束扫描范围，内容永远重读当前磁盘（绝不复用旧文本）。
  const headHashes = new Map()
  const seen = new Set()
  const ingestFile = (full) => {
    if (filesScanned >= budget.maxFiles || Date.now() - t0 > budget.timeBudgetMs) {
      stop = true
      truncated = true
      return false
    }
    let text = ''
    try { text = readHead(full, budget.maxFileChars) } catch { return false }
    filesScanned++
    const rel = path.relative(vaultRoot, full).replace(/\\/g, '/')
    seen.add(rel)
    headHashes.set(rel, createHash('sha256').update(text).digest('hex').slice(0, 16))
    const title = (text.match(/^#\s+(.+)$/m) ?? [])[1] ?? path.basename(full).replace(/\.md$/, '')
    idx.add(makeDoc({ id: `raw:${rel}`, kind: 'raw', title, body: text, ref: { path: rel } }))
    return true
  }
  // 候选路径必须落在 notes/sources（含旧 raw/sources）内，防缓存注入越界读取。
  const allowedRoots = roots.map((r) => path.resolve(r).replace(/\\/g, '/'))
  const resolveCandidate = (rel) => {
    if (typeof rel !== 'string' || !rel.endsWith('.md')) return null
    const full = path.resolve(vaultRoot, rel)
    const norm = full.replace(/\\/g, '/')
    if (!allowedRoots.some((r) => norm === r || norm.startsWith(r + '/'))) return null
    try { if (!fs.statSync(full).isFile()) return null } catch { return null }
    return full
  }

  let mode = 'full'
  let candidateFallback = false
  const candidateFiles = Array.isArray(opts.candidateFiles) ? opts.candidateFiles : null
  const priorFiles = Array.isArray(opts.priorFiles) ? opts.priorFiles : null
  if (candidateFiles) {
    // hard reuse：只扫候选文件；全部失效说明缓存过期，退回全量扫描。
    mode = 'candidates'
    let valid = 0
    for (const rel of candidateFiles) {
      if (stop) break
      const full = resolveCandidate(rel)
      if (full && ingestFile(full)) valid++
    }
    if (!valid) { mode = 'full'; candidateFallback = true }
  } else if (priorFiles) {
    // soft prior：先读候选，再继续全量走盘；召回不因缓存缩水。
    mode = 'prior'
    for (const rel of priorFiles) {
      if (stop) break
      const full = resolveCandidate(rel)
      if (full) ingestFile(full)
    }
  }

  if (mode !== 'candidates') {
    for (const root of roots) {
      if (stop || !fs.existsSync(root)) continue
      const walk = (dir) => {
        if (stop) return
        let entries
        try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
        for (const ent of entries) {
          if (stop) return
          if (ent.name.startsWith('.')) continue
          const full = path.join(dir, ent.name)
          if (ent.isDirectory()) { walk(full); continue }
          if (!ent.isFile() || !ent.name.endsWith('.md')) continue
          const rel = path.relative(vaultRoot, full).replace(/\\/g, '/')
          if (seen.has(rel)) continue
          ingestFile(full)
        }
      }
      walk(root)
    }
  }

  const hits = idx.search(query, { limit: budget.maxResults })
  // ingested 判定：sources 走摄入台账；notes 走调用方给的断言证据集合
  const ledger = ledgerSourceIndexSync(vaultRoot)
  const evSrcs = opts.evidenceSrcs instanceof Set ? opts.evidenceSrcs : new Set()
  const out = []
  let chars = 0
  for (const h of hits) {
    const rel = h.doc.ref.path
    const snippet = bestWindow(h.doc.body, query, budget.maxSnippetChars)
    if (chars + snippet.length > budget.maxTotalChars) {
      truncated = true
      break
    }
    chars += snippet.length
    const rec = ledger.get(rel)
    const ingested = rec ? rec.lastClaims > 0 : evSrcs.has(rel)
    out.push({
      path: rel,
      title: h.doc.title,
      score: Number(h.score.toFixed(2)),
      snippet,
      ingested,
      not_claim_truth: true,
      headHash: headHashes.get(rel) ?? null,
    })
  }
  return {
    hits: out,
    budget: {
      filesScanned,
      truncated,
      elapsedMs: Date.now() - t0,
      charsReturned: chars,
      maxResults: budget.maxResults,
      maxTotalChars: budget.maxTotalChars,
      mode,
      candidateFallback,
    },
    disclaimer: RAW_DISCLAIMER,
  }
}