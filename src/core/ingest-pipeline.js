// 摄入流水线：大纲遍 → 抽取遍 → 冲突检测 → 落库。
// 断点续传、内容哈希、分块预算。

import fs from 'node:fs'
import path from 'node:path'
import { ulid } from './ulid.js'
import { sourceIdentity, contentHash } from './content-hash.js'
import { ExtractionCache, INGEST_PROMPT_VERSION, stableStringify } from './extraction-cache.js'
import { vaultPaths, appendJsonl, readJsonl } from './store.js'
import { ledgerAppend, LEDGER_OPS, sourceStatus, claimsOfSource, isSourceSettled } from './ingest-ledger.js'
import { recordCost } from './cost-ledger.js'
import { findEvidenceSource } from './source-layout.js'
import { resolveEntityRef, deriveRelations } from './relation-rules.js'
import { isNoiseEntityName } from './entity-noise.js'
import { pickEntityType } from './entity-typing.js'
import { buildDocumentTree, sectionMapFromTree } from './document-tree.js'
import { alignClaimEvidence } from './evidence-alignment.js'
import { normalizeDigestLinks } from './digest-links.js'
import { isPdfSource, isScrollSource, evidencePageNumbers } from './page-source.js'

// ── 默认预算（每源）───────────────────────────────────────────
export const DEFAULT_BUDGET = Object.freeze({
  maxSourceChars: 200_000,       // 超过则截断（防长文爆 token）
  chunkTargetChars: 6_000,       // 每块目标字数
  chunkOverlapChars: 400,        // 块间重叠
  maxChunksPerSource: 40,        // 硬上限
  maxClaimsPerChunk: 12,         // 单块断言上限
  headingAlignChars: 1_500,      // 块尾向后对齐到下一个标题的最大距离（避免拦腰切段）
  consolidateThreshold: 24,      // 合并后超过该条数才触发模型压缩遍
  maxClaimsPerSource: 60,        // 单源落库断言硬上限（压缩后仍超则按置信度截断）
})

// ── 进度文件 ─────────────────────────────────────────────────
/** 证据路径归一：同时兼容 sources/<hash>/ 与旧 raw/sources。 */
function normalizeEvidenceSrc(vaultRoot, src, fallback) {
  if (typeof src !== 'string' || !src.trim()) return fallback
  return findEvidenceSource(vaultRoot, src) ?? src.trim().replace(/^\.\//, '')
}

function progressPath(vaultRoot, sourceRel) {
  const safe = sourceRel.replace(/[\\/:*?"<>|]/g, '_')
  // Windows MAX_PATH≈260：超长源路径拍平后创建文件会 ENOENT（读长路径可行、创建不行）。
  // 长名改用内容哈希短名；短名保持原样，兼容既有断点文件。
  const name = safe.length > 120 ? `h_${contentHash(sourceRel).slice(0, 32)}` : safe
  return path.join(vaultPaths(vaultRoot).ingestProgress, `${name}.json`)
}

export function readProgress(vaultRoot, sourceRel) {
  const p = progressPath(vaultRoot, sourceRel)
  if (!fs.existsSync(p)) return null
  return JSON.parse(fs.readFileSync(p, 'utf8'))
}

export function writeProgress(vaultRoot, sourceRel, data) {
  const p = progressPath(vaultRoot, sourceRel)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify({ ...data, updatedAt: new Date().toISOString() }, null, 2), 'utf8')
}

// ── 分块 ─────────────────────────────────────────────────────
export function chunkSource(text, budget = DEFAULT_BUDGET) {
  const truncated = text.length > budget.maxSourceChars
    ? text.slice(0, budget.maxSourceChars)
    : text
  const chunks = []
  let start = 0
  const target = budget.chunkTargetChars
  const overlap = budget.chunkOverlapChars
  const align = budget.headingAlignChars ?? 0
  while (start < truncated.length && chunks.length < budget.maxChunksPerSource) {
    let end = Math.min(start + target, truncated.length)
    // 块尾尽量落在下一个 markdown 标题前，避免把一节拦腰切断（长论文友好）
    if (align > 0 && end < truncated.length) {
      const window = truncated.slice(end, end + align)
      const m = /\n#{1,6}\s/.exec(window)
      if (m) end = end + m.index + 1
    }
    chunks.push({
      index: chunks.length,
      start,
      end,
      text: truncated.slice(start, end),
    })
    if (end >= truncated.length) break
    start = end - overlap
  }
  return { chunks, truncated: text.length > truncated.length }
}

/** 分页源按页切块：块带 page 字段，块不跨 PDF 页，证据可直接定位页码。 */
export function chunkPagedSource(text, pageMap, budget = DEFAULT_BUDGET) {
  const chunks = []
  let truncated = false
  for (const page of pageMap ?? []) {
    if (chunks.length >= budget.maxChunksPerSource) { truncated = true; break }
    const pageText = text.slice(page.start, page.end)
    const pageChunked = chunkSource(pageText, budget)
    if (pageChunked.truncated) truncated = true
    for (const item of pageChunked.chunks) {
      if (chunks.length >= budget.maxChunksPerSource) { truncated = true; break }
      chunks.push({
        index: chunks.length,
        start: page.start + item.start,
        end: page.start + item.end,
        text: item.text,
        page: page.page,
      })
    }
  }
  return { chunks, truncated }
}

/** 全文标题地图：给大纲遍看整篇结构（而不是只看前 8000 字）。 */
export function sectionMap(text, limit = 60) {
  const out = []
  const lines = String(text ?? '').split(/\r?\n/)
  for (let i = 0; i < lines.length && out.length < limit; i++) {
    const m = /^(#{1,6})\s+(.*)$/.exec(lines[i])
    if (m) out.push(`${m[1]} ${m[2].trim().slice(0, 80)} (L${i + 1})`)
  }
  return out
}

/** 跨块合并去重：同 (s,p,o) 合并证据与置信度，保留出现块号。压缩遍的输入。 */
export function mergeClaims(claims) {
  const map = new Map()
  for (const c of claims ?? []) {
    if (!c?.s || !c?.p || c.o === undefined) continue
    const oKey = typeof c.o === 'string' ? c.o : JSON.stringify(c.o)
    const key = `${c.s}|${c.p}|${oKey}`
    const prev = map.get(key)
    if (!prev) {
      map.set(key, { ...c, ev: [...(c.ev ?? [])], _chunks: c._chunk !== undefined ? [c._chunk] : [] })
      continue
    }
    prev.conf = Math.max(prev.conf ?? 0, c.conf ?? 0)
    for (const e of c.ev ?? []) {
      if (!prev.ev.some((x) => x.src === e.src && x.loc === e.loc)) prev.ev.push(e)
    }
    if (c._chunk !== undefined && !prev._chunks.includes(c._chunk)) prev._chunks.push(c._chunk)
    if ((c.conf ?? 0) > (prev.conf ?? 0)) prev.status = c.status ?? prev.status
  }
  return [...map.values()]
}

// ── 摄入主流程 ────────────────────────────────────────────────
/**
 * 摄入一个源文件。
 * @param wiki       Wiki 实例
 * @param sourceRel  相对 vault 的源路径，如 sources/<hash>/foo.md 或旧 raw/sources/foo.md
 * @param opts.llm   LLM 调用函数：async ({phase, source, chunk, outline, priorClaims}) => {outline?, claims?}
 *                   由调用方注入；M1 不内置具体模型。
 * @param opts.budget 预算覆盖
 * @param opts.resume 是否从断点续跑（默认 true）
 */
export async function ingestSource(wiki, sourceRel, opts) {
  const { llm, budget = DEFAULT_BUDGET, resume = true, onProgress = null } = opts
  const report = (pct, phase, extra = {}) => {
    try { onProgress?.({ percent: Math.max(0, Math.min(100, Math.round(pct))), phase, ...extra }) } catch { /* 进度回调不能影响摄入 */ }
  }
  if (typeof llm !== 'function') {
    throw new Error('ingestSource 需要 opts.llm 函数（大纲 + 抽取两遍）')
  }
  const vaultRoot = wiki.vaultRoot
  // P1-D：本体类清单传给抽取遍，让模型给新建实体附类型提示（s_class/o_class）
  const ontClasses = Object.keys(wiki.readOntology()?.classes ?? {})
  const fullPath = path.join(vaultRoot, sourceRel)
  if (!fs.existsSync(fullPath)) throw new Error(`源不存在：${sourceRel}`)
  const text = typeof opts.text === 'string'
    ? opts.text
    : (() => {
        if (isPdfSource(sourceRel)) throw new Error('PDF 摄入需要宿主先提取文本层/页面图')
        if (isScrollSource(sourceRel)) throw new Error('Scrollcase 摄入需要宿主先提取内嵌 article.md')
        return fs.readFileSync(fullPath, 'utf8')
      })()
  const identity = opts.identity ?? sourceIdentity(text)
  const pageMap = Array.isArray(opts.pageMap) ? opts.pageMap : null
  const documentTree = opts.documentTree ?? buildDocumentTree(text)
  const cache = opts.cache === false ? null : (opts.cache ?? new ExtractionCache(vaultRoot))
  const cacheStats = { enabled: Boolean(cache), hits: 0, misses: 0, writes: 0, errors: 0, avoidedLlmCalls: 0, savedTokens: 0 }
  const promptVersion = opts.promptVersion ?? INGEST_PROMPT_VERSION
  const ontologyHash = contentHash(stableStringify(wiki.readOntology() ?? {}))
  const cacheBase = {
    promptVersion,
    ontologyHash,
    provider: opts.provider ?? 'unknown',
    model: opts.model ?? 'unknown',
  }
  const callWithCache = async (phase, args, keyDetails) => {
    if (!cache) return llm(args)
    const keyInput = { ...cacheBase, phase, ...keyDetails }
    try {
      const cached = cache.get(keyInput, { kind: phase })
      if (cached.hit) {
        cacheStats.hits++
        cacheStats.avoidedLlmCalls++
        cacheStats.savedTokens += (cached.value.promptTokens ?? 0) + (cached.value.completionTokens ?? 0)
        const value = JSON.parse(JSON.stringify(cached.value))
        // 同内容跨路径复用时，证据路径重定向到本次源；内容/hash/引文不变。
        if (Array.isArray(value.claims)) {
          value.claims = value.claims.map((claim) => ({
            ...claim,
            ev: Array.isArray(claim.ev) ? claim.ev.map((e) => ({ ...e, src: sourceRel })) : claim.ev,
          }))
        }
        return { ...value, cacheHit: true }
      }
      cacheStats.misses++
    } catch {
      cacheStats.errors++
      cacheStats.misses++
    }
    const result = await llm(args)
    try {
      cache.set(keyInput, result, { kind: phase })
      cacheStats.writes++
    } catch {
      // 缓存永远只是可重建派生物；写失败不得阻断真实摄入。
      cacheStats.errors++
    }
    return result
  }
  report(2, '读取源文件')

  // 1. 同一性检查：口径与摄入清单完全一致（isSourceSettled）——内容哈希未变，
  //    且上次摄入确实产出过断言（新写入或复用的都算）。上次 0 条断言的“完成”
  //    不算完成，勾选后会真正重跑；历史 claim_linked 累计不再当作已完成依据。
  const last = await sourceStatus(vaultRoot, sourceRel)
  if (!opts.force && isSourceSettled(last, identity.hash)) {
    report(100, '内容未变化，已跳过')
    return {
      status: 'skipped',
      reason: '内容未变化（规范化哈希一致）',
      hash: identity.hash,
      llmCalls: 0,
      claims: 0,
    }
  }

  // 2. 断点：若之前有过中断，从断点续跑
  let progress = resume ? readProgress(vaultRoot, sourceRel) : null
  if (progress && progress.hash !== identity.hash) {
    // 源变了，旧断点作废
    progress = null
  }

  const chunked = pageMap ? chunkPagedSource(text, pageMap, budget) : chunkSource(text, budget)
  // P2：笔记同步只传变化的段落块；普通摄入仍使用完整分块结果。
  const chunks = Array.isArray(opts.chunks) ? opts.chunks : chunked.chunks
  const truncated = chunked.truncated

  // 3. 第一遍：大纲（若无断点或断点无大纲）
  let outline = opts.outline !== undefined ? opts.outline : (progress?.outline ?? null)
  let llmCalls = 0
  if (!outline) {
    report(8, '生成大纲')
    const start = Date.now()
    const sectionHints = pageMap?.length
      ? [...sectionMapFromTree(documentTree), ...pageMap.map((page) => `PDF p.${page.page}`)]
      : sectionMapFromTree(documentTree)
    const r = await callWithCache('outline', {
      phase: 'outline',
      source: { rel: sourceRel, hash: identity.hash, length: identity.length, text: text.slice(0, 8000), sections: sectionHints },
      chunk: null,
      outline: null,
      priorClaims: [],
    }, {
      sourceHash: identity.hash,
      previewHash: contentHash(text.slice(0, 8000)),
      sections: sectionHints,
    })
    outline = r.outline ?? ''
    if (!r.cacheHit) llmCalls++
    if (!r.cacheHit) recordCost(vaultRoot, {
      operation: 'ingest_outline',
      source: sourceRel,
      model: opts.model ?? 'unknown',
      promptTokens: r.promptTokens ?? 0,
      completionTokens: r.completionTokens ?? 0,
      durationMs: Date.now() - start,
      metadata: { sourceLength: identity.length },
    })
  }

  // 4. 第二遍：逐块抽取
  const completedThrough = progress?.completedThrough ?? -1
  const analyses = progress?.analyses ?? []
  // 续跑：已落断点的块不会再进循环，必须从 analyses 恢复已抽断言，否则
  // 最终 consolidate 会只剩续跑后的新块（全部已完成时甚至变成 0 条断言）。
  const newClaims = analyses.flatMap((a) => (a?.claims ?? []).map((c) => ({ ...c, _chunk: a.index })))
  let failed = null
  let lastExtractRaw = ''
  let lastSeenTypes = null
  let lastExtractDiagnostics = null

  for (let i = completedThrough + 1; i < chunks.length; i++) {
    const chunk = chunks[i]
    let r
    const start = Date.now()
    // 图片随块走：只有落在本块字符区间内的图片才随本次抽取发送（多模态模型）。
    const chunkImages = (Array.isArray(opts.images) ? opts.images : [])
      .filter((img) => img && Number.isFinite(img.index) && img.index >= chunk.start && img.index < chunk.end)
      .map((img) => img.ref)
    report(10 + (78 * i) / Math.max(chunks.length, 1), `抽取第 ${i + 1}/${chunks.length} 块`)
    try {
      r = await callWithCache('extract', {
        phase: 'extract',
        source: { rel: sourceRel, hash: identity.hash },
        chunk: { index: chunk.index, start: chunk.start, end: chunk.end, text: chunk.text, page: chunk.page },
        outline,
        classes: ontClasses,
        priorClaims: newClaims,
        images: chunkImages,
      }, {
        sourceHash: identity.hash,
        chunkHash: contentHash(chunk.text),
        chunkStart: chunk.start,
        chunkEnd: chunk.end,
        outlineHash: contentHash(outline),
        classes: [...ontClasses].sort(),
        priorClaims: newClaims.slice(0, 10).map((c) => ({ s: c.s, p: c.p, o: c.o, conf: c.conf ?? null })),
        media: chunkImages.map((ref) => ref?.attachmentId ?? null),
      })
      if (!r.cacheHit) llmCalls++
      lastExtractRaw = r.raw ?? lastExtractRaw
      lastSeenTypes = r.seenTypes ?? lastSeenTypes
      lastExtractDiagnostics = r.diagnostics ?? lastExtractDiagnostics
      if (!r.cacheHit) recordCost(vaultRoot, {
        operation: 'ingest_extract',
        source: sourceRel,
        model: opts.model ?? 'unknown',
        promptTokens: r.promptTokens ?? 0,
        completionTokens: r.completionTokens ?? 0,
        durationMs: Date.now() - start,
        metadata: { chunkIndex: i, chunkLength: chunk.text.length, sourceLength: identity.length },
      })
    } catch (err) {
      if (err?.code === 'SYNC_CANCELLED' || opts.signal?.aborted) throw err
      recordCost(vaultRoot, {
        operation: 'ingest_extract',
        source: sourceRel,
        model: opts.model ?? 'unknown',
        durationMs: Date.now() - start,
        success: false,
        error: err.message,
        metadata: { chunkIndex: i },
      })
      failed = { chunk: i, error: err.message }
      report(10 + (78 * i) / Math.max(chunks.length, 1), `第 ${i + 1} 块失败`)
      break
    }

    const chunkClaims = (r.claims ?? []).slice(0, budget.maxClaimsPerChunk)
    analyses.push({ index: i, claims: chunkClaims })
    newClaims.push(...chunkClaims.map((c) => ({ ...c, _chunk: i })))

    // 写断点
    writeProgress(vaultRoot, sourceRel, {
      sourceIdentity: sourceRel,
      hash: identity.hash,
      sourceLength: identity.length,
      chunkTotal: chunks.length,
      completedThrough: i,
      outline,
      analyses,
      truncated,
    })
    report(10 + (78 * (i + 1)) / Math.max(chunks.length, 1), `完成第 ${i + 1}/${chunks.length} 块`)
  }

  // 5. 失败：记录并返回（已写断点，可续跑）
  if (failed) {
    ledgerAppend(vaultRoot, LEDGER_OPS.SOURCE_STALE, {
      src: sourceRel,
      hash: identity.hash,
      reason: `chunk ${failed.chunk} 失败：${failed.error}`,
    })
    return {
      status: 'failed',
      failedChunk: failed.chunk,
      error: failed.error,
      llmCalls,
      cache: { ...cacheStats },
      claims: newClaims.length,
      resumeFrom: failed.chunk,
    }
  }

  // 5.5 二阶段提炼与压缩：跨块合并去重 →（超阈值）模型压缩遍 → 单源上限 → 摘要页。
  // 长篇论文不再把每块原始断言直接堆进库：先合并同 (s,p,o)，再让模型压缩冗余、产出摘要。
  report(88, '合并与压缩')
  if (opts.signal?.aborted) {
    const error = new Error('同步已停止（当前模型请求已取消）')
    error.code = 'SYNC_CANCELLED'
    throw error
  }
  let consolidated = mergeClaims(newClaims)
  let digest = ''
  const claimKeyOf = (c) => `${c.s}|${c.p}|${typeof c.o === 'string' ? c.o : JSON.stringify(c.o)}`
  if (consolidated.length > (budget.consolidateThreshold ?? 24)) {
    const start = Date.now()
    try {
      const r = await callWithCache('consolidate', {
        phase: 'consolidate',
        source: { rel: sourceRel, hash: identity.hash, length: identity.length },
        chunk: null,
        outline,
        priorClaims: consolidated,
      }, {
        sourceHash: identity.hash,
        outlineHash: contentHash(outline),
        mergedClaims: consolidated,
      })
      if (!r.cacheHit) llmCalls++
      if (!r.cacheHit) recordCost(vaultRoot, {
        operation: 'ingest_consolidate',
        source: sourceRel,
        model: opts.model ?? 'unknown',
        promptTokens: r.promptTokens ?? 0,
        completionTokens: r.completionTokens ?? 0,
        durationMs: Date.now() - start,
        metadata: { mergedClaims: consolidated.length },
      })
      const compressed = (Array.isArray(r.claims) ? r.claims : []).filter((c) => c && c.s && c.p && c.o !== undefined)
      if (compressed.length) {
        const evMap = new Map(consolidated.map((c) => [claimKeyOf(c), c]))
        consolidated = compressed.map((c) => {
          const base = evMap.get(claimKeyOf(c))
          return {
            ...c,
            conf: typeof c.conf === 'number' ? c.conf : (base?.conf ?? 0.7),
            ev: (Array.isArray(c.ev) && c.ev.length) ? c.ev : (base?.ev ?? []),
            // P1-D：压缩遍不改写 s/p/o，类型提示按原断言回填，不依赖模型保留
            s_class: c.s_class ?? base?.s_class,
            o_class: c.o_class ?? base?.o_class,
            _chunks: base?._chunks ?? [],
          }
        })
        digest = String(r.digest ?? '')
      }
    } catch (err) {
      if (err?.code === 'SYNC_CANCELLED' || opts.signal?.aborted) throw err
      recordCost(vaultRoot, {
        operation: 'ingest_consolidate',
        source: sourceRel,
        model: opts.model ?? 'unknown',
        durationMs: Date.now() - start,
        success: false,
        error: err.message,
      })
      // 输出被截断属于模型输出不完整，不能静默回退并标记成功，必须显式失败。
      if (err?.code === 'LLM_OUTPUT_TRUNCATED') throw err
      // 压缩失败不阻断摄入：退回确定性合并版
    }
  }
  if (consolidated.length > (budget.maxClaimsPerSource ?? 60)) {
    consolidated = [...consolidated].sort((a, b) => (b.conf ?? 0) - (a.conf ?? 0)).slice(0, budget.maxClaimsPerSource)
  }
  if (!digest.trim()) digest = defaultDigest(sourceRel, identity, consolidated, outline)
  // 摘要里的 [[...]] 是模型按笔记/实体名写的，在 wiki 页面语境下经常解析不到；
  // 写盘前做确定性规范化，避免每次摄入都产生一批 broken_wikilink。
  let digestBody = digest
  if (digest.includes('[[')) {
    try {
      digestBody = normalizeDigestLinks(digest, { vaultRoot, entities: wiki.entities() }).text
    } catch {
      // 链接规范化失败不阻断摄入，保留原文
    }
  }
  const digestPath = writeDigest(vaultRoot, identity.hash, digestBody, consolidated.length, sourceRel)

  // 6. 落库：每条断言走 wiki.assert（过闸门）
  report(90, '写入断言')
  if (opts.signal?.aborted) {
    const error = new Error('同步已停止（当前模型请求已取消）')
    error.code = 'SYNC_CANCELLED'
    throw error
  }
  const written = []
  const writtenClaims = []
  const reusedClaimIds = []
  const writeErrors = []
  const grounding = { exact: 0, fuzzy: 0, failed: 0, ambiguous: 0, unlocated: 0 }
  // syncMode 去重直接查共享增量状态（O(1)），写入后状态由 assertMany 自动 write-through。
  if (opts.syncMode) await wiki.state().ensureClaimsLoaded()
  const externalAlignment = { enabled: typeof opts.alignmentBackend === 'function', used: false, error: null }
  let externallyAligned = null
  if (externalAlignment.enabled && consolidated.some((c) => (c.ev ?? []).some((e) => typeof e?.quote === 'string' && e.quote.trim()))) {
    try {
      const aligned = await opts.alignmentBackend({ text, claims: consolidated, chunks })
      if (!Array.isArray(aligned) || aligned.length !== consolidated.length) throw new Error('外部对齐器返回数量不一致')
      externallyAligned = aligned
      externalAlignment.used = true
    } catch (error) {
      // 可选 Python/外部 worker 失败绝不阻断摄入，整批回退到内置 Node 对齐。
      externalAlignment.error = error.message
    }
  }
  for (const [claimIndex, c] of consolidated.entries()) {
    try {
      // 自动补 ev.src / ev.hash；quote 若存在则对齐当前原文，写独立字符区间字段。
      const grounded = externallyAligned
        ? {
            ...externallyAligned[claimIndex],
            ev: (externallyAligned[claimIndex].ev ?? []).map((e) => ({
              ...e,
              ...(typeof e.quote === 'string' && e.quote.trim() ? { quote_hash: `sha256:${contentHash(e.quote)}` } : {}),
            })),
          }
        : alignClaimEvidence(c, { text, chunks, allowFuzzy: opts.allowFuzzyAlignment !== false })
      // LLM 抽到的新实体先建档，再进本体闸门；已有 canonical 则复用。
      const resolved = {
        ...grounded,
        s: ensureEntityForIngest(wiki, grounded.s, grounded.s_class, grounded.p, 's'),
        o: typeof grounded.o === 'string' && grounded.o.trim() ? ensureEntityForIngest(wiki, grounded.o, grounded.o_class, grounded.p, 'o') : grounded.o,
      }
      const claim = {
        ...resolved,
        ev: (grounded.ev ?? []).map((e) => {
          const pages = pageMap ? evidencePageNumbers(e, c, chunks, pageMap) : []
          const pageLoc = pages.length ? `p.${pages.join(',')}` : null
          const next = {
            ...e,
            src: normalizeEvidenceSrc(vaultRoot, e.src, sourceRel),
            hash: e.hash ?? identity.hash.slice(0, 16),
            loc: pageLoc ?? e.loc ?? chunkLoc(c),
            version_hash: e.version_hash ?? identity.hash,
          }
          if (pages.length === 1) next.page = pages[0]
          else if (pages.length > 1) next.pages = pages
          return next
        }),
        t: grounded.t ?? { asserted_at: new Date().toISOString() },
        status: grounded.status ?? 'asserted',
      }
      // 形状兜底：若 ev 为空，补一条
      if (!claim.ev.length) {
        const pages = pageMap ? evidencePageNumbers({}, c, chunks, pageMap) : []
        const fallback = {
          src: sourceRel,
          hash: identity.hash.slice(0, 16),
          loc: pages.length ? `p.${pages.join(',')}` : chunkLoc(c),
          version_hash: identity.hash,
        }
        if (pages.length === 1) fallback.page = pages[0]
        else if (pages.length > 1) fallback.pages = pages
        claim.ev = [fallback]
      }
      for (const e of claim.ev) {
        if (e.alignment === 'exact' || e.alignment === 'normalized_exact') grounding.exact++
        else if (e.alignment === 'fuzzy') grounding.fuzzy++
        else if (e.alignment === 'failed') grounding.failed++
        else if (e.alignment === 'ambiguous') grounding.ambiguous++
        else grounding.unlocated++
      }
      if (opts.syncMode) {
        // 同一事实不重复建断言；只复用当前 active 记录，历史/退休记录不参与。
        const existing = wiki.state().activeDedupFor(claim)
        if (existing) {
          reusedClaimIds.push(existing.id)
          ledgerAppend(vaultRoot, LEDGER_OPS.CLAIM_LINKED, {
            src: sourceRel,
            claim: existing.id,
            chunk: c._chunks?.[0] ?? c._chunk,
            reused: true,
          })
          continue
        }
      }
      // 单条走增量状态（O(1)），批级审计在循环外统一记录一次 claimsHash。
      const result = await wiki.assertMany([claim], { audit: false })
      if (result.errors.length) throw result.errors[0].error
      const saved = result.claims[0]
      written.push(saved.id)
      writtenClaims.push(saved)
      ledgerAppend(vaultRoot, LEDGER_OPS.CLAIM_LINKED, {
        src: sourceRel,
        claim: saved.id,
        chunk: c._chunks?.[0] ?? c._chunk,
      })
    } catch (err) {
      writeErrors.push({ chunk: c._chunks?.[0] ?? c._chunk, err: err.message })
    }
  }
  if (writtenClaims.length) {
    try {
      const [{ recordChangeset }, { claimsVersionHash }] = await Promise.all([
        import('./changesets.js'),
        import('./version-state.js'),
      ])
      const changeset = recordChangeset(vaultRoot, {
        actor: 'agent:wiki.ingest',
        intent: '摄入写入断言（已过本体闸门）',
        status: 'applied',
        claimOps: writtenClaims.map((claim) => ({ op: 'assert', claim: claim.id, supersedes: claim.supersedes })),
        result: { claimIds: writtenClaims.map((claim) => claim.id), source: sourceRel },
        state: { claimsHash: claimsVersionHash(wiki.state().allClaims()), ontologyVersion: wiki.readOntology()?.version ?? null },
      })
      for (const claim of writtenClaims) claim._changeset = { id: changeset.id, seq: changeset.seq }
    } catch (error) {
      for (const claim of writtenClaims) claim._changesetError = error.message
    }
  }

  // 7. 标记摄入完成（带诊断：解析几条 / 闸门拒几条 / 0 条时留原始输出样本）
  ledgerAppend(vaultRoot, LEDGER_OPS.SOURCE_INGESTED, {
    src: sourceRel,
    hash: identity.hash,
    claimsWritten: written.length,
    reusedClaims: reusedClaimIds.length,
    parsed: newClaims.length,
    consolidated: consolidated.length,
    digest: digestPath,
    writeErrors: writeErrors.length,
    llmCalls,
    cache: { ...cacheStats },
    externalAlignment: { ...externalAlignment },
    grounding,
    ...(written.length === 0 && reusedClaimIds.length === 0
      ? {
        extractSample: lastExtractRaw.slice(0, 1200),
        extractDebug: lastSeenTypes,
        extractDiagnostics: lastExtractDiagnostics,
      }
      : {}),
  })

  // 7.5 本体规则自动关联：摄入后立即推导 inverse/symmetric/transitive，减少手工补关联。
  let derived = null
  try {
    derived = await deriveRelations(wiki)
  } catch (err) {
    derived = { error: err.message }
  }

  // 8. 清断点
  const pp = progressPath(vaultRoot, sourceRel)
  if (fs.existsSync(pp)) fs.unlinkSync(pp)

  report(100, '完成')
  return {
    status: 'ok',
    hash: identity.hash,
    llmCalls,
    cache: { ...cacheStats },
    externalAlignment: { ...externalAlignment },
    grounding,
    claims: written.length,
    claimIds: written,
    reusedClaimIds,
    outline,
    documentSegments: documentTree.segments.length,
    parsed: newClaims.length,
    writeErrors,
    zeroClaimWarning: written.length === 0 && reusedClaimIds.length === 0
      ? zeroClaimMessage({ parsed: newClaims.length, gateErrors: writeErrors.length, diagnostics: lastExtractDiagnostics })
      : null,
    chunks: chunks.length,
    truncated,
    media: {
      images: Array.isArray(opts.images) ? opts.images.length : 0,
      warnings: Array.isArray(opts.mediaWarnings) ? opts.mediaWarnings : [],
    },
    extractDiagnostics: lastExtractDiagnostics,
    consolidated: consolidated.length,
    digest: digestPath,
    derived: derived && !derived.error ? { derived: derived.derived, rejected: derived.rejected, byRule: derived.byRule } : derived,
  }
}

/**
 * 0 条断言时的诊断文案：把「模型没答案 / 输出不是 JSONL / 全被闸门拒」区分开。
 * 旧文案一律说「未解析出任何断言（可能用了代码块/散文包裹，或模型能力不足）」，
 * 会把推理模型预算耗尽误报成解析问题（2026-12-03 排查确认）。
 */
function zeroClaimMessage({ parsed, gateErrors, diagnostics }) {
  if (parsed > 0) {
    return `解析出 ${parsed} 条但全部被本体闸门拒绝（${gateErrors} 条错误）；检查谓词/类型是否在本体中`
  }
  if (diagnostics?.declaredEmpty) {
    return '模型判定本块没有可抽取的知识断言（输出 {"claims":[]}）；若与原文明显不符，请检查提示词或换模型'
  }
  const attempts = Number(diagnostics?.attempts) || 1
  const retries = Math.max(0, attempts - 1)
  const kind = diagnostics?.outputKind
  const label = kind === 'prose'
    ? '散文/列表文字'
    : kind === 'json-like-unparsable'
      ? '非法 JSON'
      : '未知格式'
  return `模型输出不是可解析的断言 JSONL（识别为${label}，自动带上下文重试 ${retries} 次仍失败）；原始输出样本与诊断已记录到台账，可用同一文件重跑`
}

/** 证据定位：合并块用 chunk:a,b；单块用 chunk:N。 */
function chunkLoc(c) {  if (Array.isArray(c._chunks) && c._chunks.length) return `chunk:${c._chunks.join(',')}`
  if (c._chunk !== undefined) return `chunk:${c._chunk}`
  return 'merged'
}

/** 模型没给摘要时的确定性摘要：大纲 + 高置信断言清单。 */
function defaultDigest(sourceRel, identity, claims, outline) {
  const top = [...claims].sort((a, b) => (b.conf ?? 0) - (a.conf ?? 0)).slice(0, 20)
  return [
    `# 源摘要：${sourceRel}`,
    '',
    `- 内容哈希：${identity.hash.slice(0, 16)}`,
    `- 长度：${identity.length} 字符`,
    `- 落库断言：${claims.length} 条`,
    '',
    '## 大纲',
    outline || '（无）',
    '',
    '## 核心断言（按置信度）',
    ...top.map((c) => `- ${c.s} ${c.p} ${typeof c.o === 'string' ? c.o : JSON.stringify(c.o)}（conf ${c.conf ?? '?'}）`),
  ].join('\n')
}

/** 摘要页：wiki/digests/<hash16>.md，长文提炼后的可读入口（图谱/检索可引用）。 */
function writeDigest(vaultRoot, hash, digest, claimCount, sourceRel) {
  const rel = `wiki/digests/${hash.slice(0, 16)}.md`
  const full = path.join(vaultRoot, rel)
  fs.mkdirSync(path.dirname(full), { recursive: true })
  const body = [
    '---',
    `source: ${sourceRel}`,
    `hash: ${hash.slice(0, 16)}`,
    `claims: ${claimCount}`,
    `generated: ${new Date().toISOString()}`,
    '---',
    '',
    digest,
    '',
  ].join('\n')
  fs.writeFileSync(full, body, 'utf8')
  return rel
}
/** 摄入时实体建档：ent_xxx 若不存在则新建。
 *  canonical 命中既有实体时复用其 id，避免重复。
 *  P1-D：类型 = 模型提示（须在本体声明）> 名称模式推断 > Artifact 兜底，不再一律 Artifact。
 */
export function ensureEntityForIngest(wiki, ref, classHint, p, role) {
  if (typeof ref !== 'string' || !ref.trim()) return ref
  // 噪声闸门：纯数字/日期/数量-度量短语不是实体，原样返回（让本体闸门按字面量/非法引用处理），
  // 不再为它们建档——这是 test111 数字开头伪实体页的源头治理。
  const probe = ref.startsWith('ent_') ? ref.slice(4).replace(/[_-]+/g, ' ') : ref
  if (isNoiseEntityName(probe) || isNoiseEntityName(ref)) return ref
  // 复用既有实体：id / canonical / aliases / 归一化键 都算命中，避免同物多名堆重复实体。
  const hit = resolveEntityRef(wiki, ref)
  if (hit) return hit
  const canonical = (ref.startsWith('ent_') ? ref.slice(4).replace(/[_-]+/g, ' ') : ref).trim() || ref
  const id = ref.startsWith('ent_') ? ref : `ent_${ulid().toLowerCase()}`
  wiki.upsertEntity({
    id,
    canonical,
    type: pickEntityType(wiki, canonical, classHint, { p, role }),
    aliases: [],
    disambig: [],
    created: new Date().toISOString().slice(0, 10),
  })
  return id
}

/** 列出所有摄入中断的源（有 progress 文件但未完成）。 */
export function listInterrupted(vaultRoot) {
  const dir = vaultPaths(vaultRoot).ingestProgress
  if (!fs.existsSync(dir)) return []
  const out = []
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.json')) continue
    const data = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8'))
    if (data.completedThrough < data.chunkTotal - 1) {
      out.push({
        src: data.sourceIdentity,
        completedThrough: data.completedThrough,
        chunkTotal: data.chunkTotal,
        updatedAt: data.updatedAt,
      })
    }
  }
  return out
}
