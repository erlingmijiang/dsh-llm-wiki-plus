// P0 基线测试台：准备分层抽样测试库、运行黄金问题并输出机器可读报告。
// 不写死本机路径；原始 Obsidian 库只读。样本清单 scripts/fixtures/p0-light-selection.json。
//
// 判定口径（与 docs/P0_TEST_PLAN.zh.md 一致）：
// - source 组正例 = 「找到该源文档的任一知识派生物」（实体页/断言/摘要页，证据链指向该源）；
// - claim 组正例 = 精确命中指定断言；多个 expect 条件须同时满足（AND）；
// - 摘要页经 frontmatter source 映射回原始源路径；
// - MRR 门槛为 MRR@5（仅 rank≤5 计 RR），另报 MRR@10 供参考；
// - 证据门槛要求非零覆盖：checkedClaims/hashChecked/locatorChecked 均须 >0；
// - 哈希比较只认 64 位全等或 16 位前缀全等，不接受任意前缀；
// - 深查须四模板齐全且逐条验证证据可回溯；
// - 运行前复核语料快照哈希，不一致即中止。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { fileURLToPath } from 'node:url'
import { openVault } from '../src/core/lib.js'
import { sourceIdentity } from '../src/core/content-hash.js'
import { findEvidenceSource } from '../src/core/source-layout.js'
import { buildShadowRoutes, compareRankings, weightedRRF } from '../src/core/retrieval-fusion.js'
import { deepQuery } from '../src/core/query-templates.js'
import { chunkSource } from '../src/core/ingest-pipeline.js'
import { searchRawEvidence } from '../src/core/raw-search.js'
import { registerQuestion, ledgerSummary } from '../src/core/question-ledger.js'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const command = args[0]
function arg(name, fallback = null) {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : fallback
}
function sha256(buf) { return crypto.createHash('sha256').update(buf).digest('hex') }
function pct(values, p) {
  if (!values.length) return 0
  const a = [...values].sort((x, y) => x - y)
  return a[Math.min(a.length - 1, Math.ceil((p / 100) * a.length) - 1)]
}
function round(n, digits = 3) { return Number((n ?? 0).toFixed(digits)) }
function normSrc(vault, p) {
  if (!p) return null
  return findEvidenceSource(vault, p) ?? String(p).replace(/\\/g, '/').replace(/^\.\//, '')
}
/** 哈希匹配：64 位全等，或 16 位与 actual 前 16 位全等。拒绝任意长度前缀。 */
function hashMatches(evHash, actual) {
  if (!evHash || !actual) return false
  if (evHash.length === 64) return evHash === actual
  if (evHash.length === 16) return evHash === actual.slice(0, 16)
  return false
}
const CHUNK_LOC = /^chunk:(\d+(?:,\d+)*)$/

async function prepare() {
  const source = arg('source')
  const vault = arg('vault')
  if (!source || !vault) throw new Error('prepare 需要 --source <原始库> --vault <独立测试库>')
  const srcAbs = path.resolve(source)
  const vaultAbs = path.resolve(vault)
  if (srcAbs === vaultAbs || vaultAbs.startsWith(srcAbs + path.sep)) {
    throw new Error('测试库必须独立于原始库（原始库只读）：vault 不能等于 source 或位于 source 内')
  }
  const claimsDir = path.join(vaultAbs, '.wiki', 'claims')
  if (fs.existsSync(claimsDir) && fs.readdirSync(claimsDir).length) {
    throw new Error('目标测试库已有断言数据：请换一个全新空目录，避免跨轮污染（成本/质量/存储都会失真）')
  }
  const selectionPath = path.join(ROOT, 'scripts/fixtures/p0-light-selection.json')
  const selected = JSON.parse(fs.readFileSync(selectionPath, 'utf8'))
  const wiki = openVault(vaultAbs, { autoInit: true })
  const manifest = []
  for (const item of selected) {
    const full = path.join(srcAbs, ...item.path.split('/'))
    if (!fs.existsSync(full)) throw new Error(`样本不存在：${item.path}`)
    const buf = fs.readFileSync(full)
    const targetRel = `notes/${item.path}`
    const target = path.join(vaultAbs, ...targetRel.split('/'))
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.copyFileSync(full, target)
    manifest.push({ path: targetRel, bytes: buf.length, sha256: sha256(buf), domain: item.domain })
  }
  const out = {
    schema: 1,
    createdAt: new Date().toISOString(),
    source: srcAbs,
    vault: vaultAbs,
    files: manifest,
    totalBytes: manifest.reduce((n, x) => n + x.bytes, 0),
    snapshotSha256: sha256(JSON.stringify(manifest.map((x) => [x.path, x.sha256]))),
  }
  fs.mkdirSync(path.join(vaultAbs, '.wiki', 'benchmark'), { recursive: true })
  fs.writeFileSync(path.join(vaultAbs, '.wiki', 'benchmark', 'corpus-manifest.json'), JSON.stringify(out, null, 2))
  console.log(JSON.stringify({ ok: true, vault: vaultAbs, files: manifest.length, bytes: out.totalBytes, snapshotSha256: out.snapshotSha256, initialized: wiki.isInitialized() }, null, 2))
}

/** 摘要页路径 → frontmatter source 映射（摘要页是源文档的合法知识派生物）。 */
function buildDigestMap(vault) {
  const map = new Map()
  const dir = path.join(vault, 'wiki', 'digests')
  if (!fs.existsSync(dir)) return map
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.md')) continue
    const text = fs.readFileSync(path.join(dir, f), 'utf8')
    const m = /^source:\s*(.+)$/m.exec(text)
    if (m) map.set(`wiki/digests/${f}`, m[1].trim())
  }
  return map
}

/** 单条命中是否满足黄金期望。多个 expect 条件 AND；source 比较先归一化。 */
function matchGolden(hit, q, vault, claimMap, entityIdsBySource, digestMap) {
  const doc = hit.doc
  const ref = doc.ref ?? {}
  const expect = q.expect ?? {}
  const checks = []
  if (expect.claim) checks.push(ref.claim === expect.claim)
  if (expect.entity) checks.push(ref.entity === expect.entity)
  if (expect.path) checks.push(ref.path === expect.path)
  if (expect.titleIncludes) {
    const hay = `${doc.title}\n${doc.body ?? doc.snippet ?? ''}`.toLowerCase()
    checks.push(hay.includes(expect.titleIncludes.toLowerCase()))
  }
  if (expect.source) {
    const want = normSrc(vault, expect.source)
    let ok = false
    if (ref.path) {
      if (normSrc(vault, ref.path) === want) ok = true
      const digestSrc = digestMap.get(ref.path)
      if (digestSrc && normSrc(vault, digestSrc) === want) ok = true
    }
    if (!ok && ref.claim) {
      const c = claimMap.get(ref.claim)
      ok = (c?.ev ?? []).some((e) => normSrc(vault, e.src) === want)
    }
    if (!ok && ref.entity) ok = entityIdsBySource.get(want)?.has(ref.entity) ?? false
    checks.push(ok)
  }
  return checks.length > 0 && checks.every(Boolean)
}

async function run() {
  const vault = arg('vault', path.join(ROOT, '.p0-benchmark', 'vault'))
  const goldenPath = arg('golden', path.join(ROOT, 'scripts', 'fixtures', 'p0-light-golden.json'))
  const wiki = openVault(vault, { autoInit: false })

  // 快照复核：当前 notes 必须与 manifest 完全一致，否则中止（防 stale 语料/索引）
  const corpus = JSON.parse(fs.readFileSync(path.join(vault, '.wiki', 'benchmark', 'corpus-manifest.json'), 'utf8'))
  for (const f of corpus.files) {
    const full = path.join(vault, ...f.path.split('/'))
    if (!fs.existsSync(full)) throw new Error(`快照复核失败：缺文件 ${f.path}`)
    const buf = fs.readFileSync(full)
    if (buf.length !== f.bytes || sha256(buf) !== f.sha256) throw new Error(`快照复核失败：内容已变化 ${f.path}`)
  }

  // 索引按当前代码重建（确定性、零 LLM）：保证测的是现行索引结构，而非历史残留
  const rebuildStart = performance.now()
  await wiki.rebuildIndex()
  const rebuildMs = round(performance.now() - rebuildStart)
  const idx = wiki.loadSearchIndex()
  const golden = JSON.parse(fs.readFileSync(goldenPath, 'utf8'))
  const claims = await wiki.allClaims()
  const claimMap = new Map(claims.map((c) => [c.id, c]))
  const digestMap = buildDigestMap(vault)
  // 源 → 参与该源断言的实体集合（entity 命中判定用）
  const entityIdsBySource = new Map()
  for (const c of claims) {
    for (const e of c.ev ?? []) {
      const src = normSrc(vault, e.src)
      if (!src) continue
      if (!entityIdsBySource.has(src)) entityIdsBySource.set(src, new Set())
      entityIdsBySource.get(src).add(c.s)
      if (typeof c.o === 'string' && c.o.startsWith('ent_')) entityIdsBySource.get(src).add(c.o)
    }
  }

  const results = []
  const shadowResults = []
  const posLatencies = []
  for (const q of golden.queries.filter((x) => x.kind === 'search')) {
    const negative = q.expect?.none === true
    let rawHits = []
    let elapsed = 0
    try {
      const started = performance.now()
      rawHits = idx.search(q.query, { limit: 10 })
      elapsed = performance.now() - started
    } catch (err) {
      results.push({ id: q.id, group: q.group ?? (negative ? 'negative' : 'source'), query: q.query, rank: 0, passed: false, negative, error: err.message, hitCount: 0, hits: [], elapsedMs: 0 })
      continue
    }
    if (!negative) posLatencies.push(elapsed)
    const hits = rawHits.map((h) => ({ kind: h.doc.kind, title: h.doc.title, ref: h.doc.ref ?? {}, score: round(h.score, 4) }))
    let rank = 0
    for (let i = 0; i < rawHits.length; i++) {
      if (matchGolden(rawHits[i], q, vault, claimMap, entityIdsBySource, digestMap)) { rank = i + 1; break }
    }
    const maxRank = q.maxRank ?? 5
    const expectedKnowledgePresent = q.expect?.source
      ? [...claimMap.values()].some((c) => (c.ev ?? []).some((e) => normSrc(vault, e.src) === normSrc(vault, q.expect.source)))
      : null
    const passed = negative ? rawHits.length === 0 : rank > 0 && rank <= maxRank
    // P1.5：只计算 shadow RRF 对照；rawHits 仍是唯一正式结果，不改变默认搜索。
    try {
      const routes = buildShadowRoutes({ index: idx, query: q.query, limit: 10 })
      const fused = weightedRRF(routes, { limit: 10 })
      const comparison = compareRankings(rawHits, fused, (hit) => matchGolden(hit, q, vault, claimMap, entityIdsBySource, digestMap))
      shadowResults.push({ id: q.id, query: q.query, negative, ...comparison })
    } catch (error) {
      shadowResults.push({ id: q.id, query: q.query, negative, shadow: true, not_default: true, error: error.message })
    }
    results.push({
      id: q.id, group: q.group ?? (negative ? 'negative' : 'source'), query: q.query,
      rank, passed, negative, expectedKnowledgePresent,
      failureKind: !negative && !passed ? (expectedKnowledgePresent === false ? 'coverage' : 'retrieval') : null,
      hitCount: rawHits.length, hits: hits.slice(0, 10), elapsedMs: round(elapsed),
    })
  }
  const positives = results.filter((r) => !r.negative)
  const negatives = results.filter((r) => r.negative)
  const rrAt = (k) => positives.reduce((n, r) => n + (r.rank && r.rank <= k ? 1 / r.rank : 0), 0) / Math.max(positives.length, 1)
  const byGroup = {}
  for (const group of [...new Set(positives.map((r) => r.group))]) {
    const rows = positives.filter((r) => r.group === group)
    byGroup[group] = {
      total: rows.length,
      hitAt1: rows.filter((r) => r.rank === 1).length / Math.max(rows.length, 1),
      hitAt3: rows.filter((r) => r.rank > 0 && r.rank <= 3).length / Math.max(rows.length, 1),
      hitAt5: rows.filter((r) => r.rank > 0 && r.rank <= 5).length / Math.max(rows.length, 1),
      mrrAt5: rows.reduce((n, r) => n + (r.rank && r.rank <= 5 ? 1 / r.rank : 0), 0) / Math.max(rows.length, 1),
    }
  }
  const presentRows = positives.filter((r) => r.expectedKnowledgePresent === true)
  const metric = {
    total: results.length,
    positive: positives.length,
    negative: negatives.length,
    hitAt1: positives.filter((r) => r.rank === 1).length / Math.max(positives.length, 1),
    hitAt3: positives.filter((r) => r.rank > 0 && r.rank <= 3).length / Math.max(positives.length, 1),
    hitAt5: positives.filter((r) => r.rank > 0 && r.rank <= 5).length / Math.max(positives.length, 1),
    mrrAt5: rrAt(5),
    mrrAt10: rrAt(10),
    noResultRate: positives.filter((r) => !r.hitCount).length / Math.max(positives.length, 1),
    negativeFailedQueries: negatives.filter((r) => !r.passed).length,
    negativeFalseHits: negatives.reduce((n, r) => n + r.hitCount, 0),
    coverage: {
      sourceQueries: positives.filter((r) => r.expectedKnowledgePresent !== null).length,
      present: presentRows.length,
      absent: positives.filter((r) => r.expectedKnowledgePresent === false).length,
      retrievalMissWhenPresent: presentRows.filter((r) => !r.passed).length,
      hitAt5WhenPresent: presentRows.filter((r) => r.rank > 0 && r.rank <= 5).length / Math.max(presentRows.length, 1),
    },
    latencyMs: {
      positive: { p50: round(pct(posLatencies, 50)), p95: round(pct(posLatencies, 95)), max: round(Math.max(...posLatencies, 0)) },
    },
    byGroup,
  }

  const shadowPositives = shadowResults.filter((r) => !r.negative && !r.error && r.evaluated)
  const shadowAvg = (side, key) => shadowPositives.reduce((sum, r) => sum + (r[side]?.[key] ?? 0), 0) / Math.max(shadowPositives.length, 1)
  const shadowBaselineMatches = shadowResults.every((r) => {
    if (r.error || r.shadow !== true || r.not_default !== true) return false
    const formal = results.find((item) => item.id === r.id)
    return formal && r.baseline?.firstRelevantRank === formal.rank
  })
  const p15 = {
    shadowRrf: {
      queries: shadowResults.length,
      evaluated: shadowPositives.length,
      errors: shadowResults.filter((r) => r.error).length,
      baselineMatches: shadowBaselineMatches,
      baseline: { hitAt1: shadowAvg('baseline', 'hitAt1'), hitAt5: shadowAvg('baseline', 'hitAt5'), mrrAt5: shadowAvg('baseline', 'mrrAt5') },
      fused: { hitAt1: shadowAvg('fused', 'hitAt1'), hitAt5: shadowAvg('fused', 'hitAt5'), mrrAt5: shadowAvg('fused', 'mrrAt5') },
      delta: { hitAt1: shadowAvg('fused', 'hitAt1') - shadowAvg('baseline', 'hitAt1'), hitAt5: shadowAvg('fused', 'hitAt5') - shadowAvg('baseline', 'hitAt5'), mrrAt5: shadowAvg('fused', 'mrrAt5') - shadowAvg('baseline', 'mrrAt5') },
      negativeBaselineFalseHits: shadowResults.filter((r) => r.negative).reduce((sum, r) => sum + (r.baseline?.ids?.length ?? 0), 0),
      negativeFusedFalseHits: shadowResults.filter((r) => r.negative).reduce((sum, r) => sum + (r.fused?.ids?.length ?? 0), 0),
      defaultSearchChanged: false,
      comparisons: shadowResults,
    },
  }

  // 证据结构保真：当前、非推导断言；要求非零覆盖；缺证据/缺哈希计为失败。
  const evidence = {
    totalClaims: claims.length, currentClaims: 0, checkedClaims: 0,
    totalEvidence: 0, sourceExists: 0, hashChecked: 0, hashMatches: 0,
    locatorChecked: 0, locatorValid: 0, nonChunkLocators: 0,
    missingEvidence: 0, missingHash: 0, failures: [],
  }
  for (const c of claims) {
    if (!['asserted', 'contested'].includes(c.status)) continue
    evidence.currentClaims++
    if (c.derived) continue
    evidence.checkedClaims++
    if (!(c.ev ?? []).length) { evidence.missingEvidence++; evidence.failures.push({ claim: c.id, type: 'missing_evidence' }); continue }
    for (const ev of c.ev ?? []) {
      evidence.totalEvidence++
      const resolved = findEvidenceSource(vault, ev.src)
      if (!resolved) { evidence.failures.push({ claim: c.id, type: 'source_missing', src: ev.src }); continue }
      evidence.sourceExists++
      let actual = null
      try { actual = sourceIdentity(fs.readFileSync(path.join(vault, resolved), 'utf8')).hash } catch (err) {
        evidence.failures.push({ claim: c.id, type: 'read_error', src: ev.src, error: err.message })
        continue
      }
      if (ev.hash) {
        evidence.hashChecked++
        if (hashMatches(ev.hash, actual)) evidence.hashMatches++
        else evidence.failures.push({ claim: c.id, type: 'hash_mismatch', src: ev.src, expected: ev.hash, actual: actual.slice(0, 16) })
      } else {
        evidence.missingHash++
        evidence.failures.push({ claim: c.id, type: 'missing_hash', src: ev.src })
      }
      const loc = ev.locator ?? ev.loc
      if (loc) {
        const m = CHUNK_LOC.exec(String(loc))
        if (m) {
          evidence.locatorChecked++
          try {
            const chunks = chunkSource(fs.readFileSync(path.join(vault, resolved), 'utf8')).chunks
            const valid = m[1].split(',').every((n) => { const i = Number(n); return Number.isInteger(i) && i >= 0 && i < chunks.length })
            if (valid) evidence.locatorValid++
            else evidence.failures.push({ claim: c.id, type: 'locator_invalid', src: ev.src, loc })
          } catch (err) {
            evidence.failures.push({ claim: c.id, type: 'locator_read_error', src: ev.src, error: err.message })
          }
        } else {
          // 非 chunk 定位（L 行号/§节/quote）由 lint 的统一逻辑负责；此处只报数量，不假装已验证
          evidence.nonChunkLocators++
        }
      }
    }
  }

  // 深查：四模板齐全；逐模板计数 + 证据回溯校验；单条异常不中止整份报告。
  const deep = []
  for (const q of golden.deep ?? []) {
    try {
      const started = performance.now()
      const result = await deepQuery(wiki, q)
      let count = 0
      let evidenceRefs = []
      if (q.template === 'impact' || q.template === 'history') {
        count = result.items?.length ?? 0
        evidenceRefs = (result.items ?? []).flatMap((x) => x.evidence ?? [])
      } else if (q.template === 'dispute') {
        count = (result.items?.length ?? 0) + (result.disputeEdges?.length ?? 0)
        evidenceRefs = [
          ...(result.items ?? []).flatMap((x) => (x.positions ?? []).flatMap((p) => p.evidence ?? [])),
          ...(result.disputeEdges ?? []).flatMap((x) => x.evidence ?? []),
        ]
      } else if (q.template === 'gap') {
        count = (result.emptyClasses?.length ?? 0) + (result.isolatedEntities?.length ?? 0) + (result.noEvidenceCount ?? 0) + (result.lowConfClaims?.length ?? 0)
      }
      let evidenceOk = true
      for (const ev of evidenceRefs) {
        const resolved = findEvidenceSource(vault, ev.src)
        if (!resolved) { evidenceOk = false; break }
        if (ev.hash) {
          try {
            const actual = sourceIdentity(fs.readFileSync(path.join(vault, resolved), 'utf8')).hash
            if (!hashMatches(ev.hash, actual)) { evidenceOk = false; break }
          } catch { evidenceOk = false; break }
        }
      }
      const passed = !result.error && evidenceOk && count >= (q.minItems ?? 0) && (!q.expectSeed || result.seed?.id === q.expectSeed)
      deep.push({ id: q.id, template: q.template, seed: q.seed ?? null, passed, count, evidenceChecked: evidenceRefs.length, evidenceOk, answer: result.answer ?? null, error: result.error ?? null, elapsedMs: round(performance.now() - started) })
    } catch (err) {
      deep.push({ id: q.id, template: q.template, passed: false, error: err.message })
    }
  }
  const deepTemplates = new Set(deep.map((d) => d.template))
  const deepCoverageOk = ['impact', 'history', 'dispute', 'gap'].every((t) => deepTemplates.has(t))

  // 存储开销：可重建物 = wiki/ + sources/ + 搜索索引；claims/entities/ontology 是真相，不计。
  function sizeDir(rel, filter = null) {
    const root = path.join(vault, rel)
    if (!fs.existsSync(root)) return 0
    let total = 0
    const walk = (dir) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name)
        if (e.isDirectory()) walk(full)
        else if (!filter || filter(full)) total += fs.statSync(full).size
      }
    }
    walk(root)
    return total
  }
  const wikiBytes = sizeDir('wiki')
  const sourcesBytes = sizeDir('sources')
  const searchIndexBytes = sizeDir('.wiki', (f) => path.basename(f) === 'search-index.json')
  const storage = {
    corpusBytes: corpus.totalBytes,
    wikiPagesBytes: wikiBytes,
    sourcesBytes,
    searchIndexBytes,
    rebuildableBytes: wikiBytes + sourcesBytes + searchIndexBytes,
  }
  storage.rebuildableRatio = round(storage.rebuildableBytes / Math.max(corpus.totalBytes, 1), 4)

  // ── P1 能力门槛 ──────────────────────────────────────────────
  // A 索引瘦身：落盘必须是 v4（只持久化页面派生物；断言/实体文档加载时从真相现算）
  const idxJson = JSON.parse(fs.readFileSync(path.join(vault, '.wiki', 'search-index.json'), 'utf8'))
  const indexCompact = idxJson.v === 4 && Array.isArray(idxJson.pages) && idxJson.pages.every((d) => String(d[0]).startsWith('page:'))

  // C 原文旁路：标记齐全 + 硬预算 + 只读（notes/sources 快照前后一致）
  const evidenceSrcs = new Set()
  for (const c of claims) for (const e of c.ev ?? []) if (e?.src) evidenceSrcs.add(e.src)
  function corpusTreeHash() {
    const files = []
    for (const rel of ['notes', 'sources']) {
      const root = path.join(vault, rel)
      if (!fs.existsSync(root)) continue
      const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, e.name)
          if (e.isDirectory()) walk(full)
          else files.push([path.relative(vault, full), sha256(fs.readFileSync(full))])
        }
      }
      walk(root)
    }
    return sha256(JSON.stringify(files.sort()))
  }
  const treeBefore = corpusTreeHash()
  const raw = searchRawEvidence(vault, 'BM25 原理', { evidenceSrcs })
  const rawMarked = raw.hits.length > 0 && raw.hits.every((h) => h.not_claim_truth === true && typeof h.ingested === 'boolean' && h.snippet.length <= 300)
  const rawBudgetOk = raw.budget.charsReturned <= 4000 && raw.budget.filesScanned <= 600 && raw.hits.length <= 5
  const rawReadOnly = corpusTreeHash() === treeBefore
  const rawBypassOk = rawMarked && rawBudgetOk && rawReadOnly

  // B 缺口台账：登记基准问题 → 原子要求 ≥2、覆盖逐条、摘要计数一致
  const benchQuestion = 'KV Cache 的原理与优化方法'
  const lq = await registerQuestion(wiki, { text: benchQuestion, source: 'benchmark' })
  const ls = ledgerSummary(vault)
  const ledgerOk = lq.requirements.length >= 2
    && lq.coverage.length === lq.requirements.length
    && lq.coverage.every((c) => ['covered', 'partial', 'missing'].includes(c.status))
    && Array.isArray(lq.actions)
    && ls.total >= 1 && ls.requirements >= lq.requirements.length
  const p1 = {
    indexCompact,
    indexRebuildMs: rebuildMs,
    rawBypass: { ok: rawBypassOk, hits: raw.hits.length, marked: rawMarked, budgetOk: rawBudgetOk, readOnly: rawReadOnly, budget: raw.budget },
    questionLedger: { ok: ledgerOk, questionId: lq.id, requirements: lq.requirements.length, coverage: lq.coverage.map((c) => ({ text: c.text, status: c.status })), actions: lq.actions.length, summary: { total: ls.total, open: ls.open, missing: ls.missing, partial: ls.partial } },
  }

  // 成本台账：坏行计数（不静默）；建库成本（ingest_*）与全部成本分开。
  const costFile = path.join(vault, '.wiki', 'cost-ledger.jsonl')
  const cost = { operations: {}, ingest: { calls: 0, promptTokens: 0, completionTokens: 0, durationMs: 0, failures: 0 }, llmCalls: 0, promptTokens: 0, completionTokens: 0, durationMs: 0, failures: 0, badLines: 0, models: {} }
  if (fs.existsSync(costFile)) {
    for (const line of fs.readFileSync(costFile, 'utf8').split(/\r?\n/)) {
      if (!line.trim()) continue
      let rec
      try { rec = JSON.parse(line) } catch { cost.badLines++; continue }
      cost.llmCalls++
      cost.promptTokens += rec.promptTokens ?? 0
      cost.completionTokens += rec.completionTokens ?? 0
      cost.durationMs += rec.durationMs ?? 0
      if (rec.success === false) cost.failures++
      const modelKey = `${rec.provider ?? '?'}/${rec.model ?? '?'}`
      cost.models[modelKey] = (cost.models[modelKey] ?? 0) + 1
      const op = rec.operation ?? 'unknown'
      cost.operations[op] ??= { calls: 0, promptTokens: 0, completionTokens: 0, durationMs: 0, failures: 0 }
      const o = cost.operations[op]
      o.calls++
      o.promptTokens += rec.promptTokens ?? 0
      o.completionTokens += rec.completionTokens ?? 0
      o.durationMs += rec.durationMs ?? 0
      if (rec.success === false) o.failures++
      if (op.startsWith('ingest_')) {
        cost.ingest.calls++
        cost.ingest.promptTokens += rec.promptTokens ?? 0
        cost.ingest.completionTokens += rec.completionTokens ?? 0
        cost.ingest.durationMs += rec.durationMs ?? 0
        if (rec.success === false) cost.ingest.failures++
      }
    }
  }

  const gates = {
    hitAt5: metric.hitAt5 >= 0.85,
    mrrAt5: metric.mrrAt5 >= 0.70,
    negative: negatives.length > 0 && metric.negativeFailedQueries === 0,
    evidenceCoverage: evidence.checkedClaims > 0 && evidence.totalEvidence > 0 && evidence.hashChecked > 0 && evidence.locatorChecked > 0,
    evidenceSource: evidence.sourceExists === evidence.totalEvidence && evidence.missingEvidence === 0,
    evidenceHash: evidence.hashChecked === evidence.hashMatches && evidence.missingHash === 0,
    locator: evidence.locatorChecked === evidence.locatorValid,
    latency: metric.latencyMs.positive.p95 <= 250,
    deepCoverage: deepCoverageOk,
    deep: deep.length > 0 && deep.every((x) => x.passed),
    costLedgerIntact: cost.badLines === 0,
    // P1 新增门槛
    storageRatio: storage.rebuildableRatio < 3.0,
    indexCompact: p1.indexCompact,
    rawBypass: p1.rawBypass.ok,
    questionLedger: p1.questionLedger.ok,
    // P1.5：shadow 必须完整可评估且基线逐问一致；不要求为了上线而改善指标。
    shadowRrf: p15.shadowRrf.queries === results.length && p15.shadowRrf.errors === 0 && p15.shadowRrf.baselineMatches,
  }
  const ont = wiki.readOntology()
  const report = {
    schema: 4,
    generatedAt: new Date().toISOString(),
    vault,
    snapshot: { sha256: corpus.snapshotSha256, files: corpus.files.length, bytes: corpus.totalBytes, verified: true },
    index: { docs: idx.docs.size, claims: claims.length, entities: Object.keys(wiki.entities()).length, ontologyVersion: ont?.version ?? null, format: idxJson.v ?? 1, rebuildMs },
    metric,
    evidence,
    deep,
    storage,
    p1,
    p15,
    cost,
    gates,
    passed: Object.values(gates).every(Boolean),
    queries: results,
  }
  const outPath = arg('out', path.join(vault, '.wiki', 'benchmark', 'p0-report.json'))
  fs.mkdirSync(path.dirname(outPath), { recursive: true })
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2))
  console.log(JSON.stringify({ ok: true, passed: report.passed, metric, gates, evidence: { ...evidence, failures: evidence.failures.slice(0, 10) }, deep, cost: { ingest: cost.ingest, badLines: cost.badLines, models: cost.models }, storage, p1, p15: { shadowRrf: { ...p15.shadowRrf, comparisons: undefined } }, outPath }, null, 2))
}

export { hashMatches, matchGolden, buildDigestMap, CHUNK_LOC }

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
if (isMain) {
  if (command === 'prepare') await prepare()
  else if (command === 'run') await run()
  else throw new Error('用法：prepare --source ... --vault ... | run --vault ... --golden ... [--out ...]')
}
