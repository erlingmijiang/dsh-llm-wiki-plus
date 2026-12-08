// 引文对齐：把模型给出的 quote 映射回当前原文的全局字符区间。
// 借鉴 LangExtract 的“抽取结果必须接地”思想；默认实现为纯 Node，无 Python 依赖。

import { contentHash } from './content-hash.js'

export const ALIGNMENT = Object.freeze({
  EXACT: 'exact',
  NORMALIZED: 'normalized_exact',
  FUZZY: 'fuzzy',
  AMBIGUOUS: 'ambiguous',
  FAILED: 'failed',
})

function clampRange(text, options = {}) {
  const start = Math.max(0, options.start ?? 0)
  const end = Math.min(text.length, options.end ?? text.length)
  if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start) return { start: 0, end: 0 }
  return { start, end }
}

function exactMatches(source, quote, start = 0, end = source.length) {
  if (!quote) return []
  const out = []
  let cursor = start
  while (cursor <= end - quote.length) {
    const hit = source.indexOf(quote, cursor)
    if (hit < 0 || hit + quote.length > end) break
    out.push({ start: hit, end: hit + quote.length })
    cursor = hit + 1
  }
  return out
}

// NFKC + 空白折叠，同时保留每个规范化字符到原文字符的映射。
function normalizedWithMap(text, offset = 0) {
  let value = ''
  const starts = []
  const ends = []
  let pendingSpace = -1
  const append = (char, start, end) => {
    for (let i = 0; i < char.length; i++) {
      value += char[i]
      starts.push(start)
      ends.push(end)
    }
  }
  for (let i = 0; i < text.length;) {
    const cp = String.fromCodePoint(text.codePointAt(i))
    const rawEnd = i + cp.length
    const normalized = cp.normalize('NFKC')
    if (/^\s+$/u.test(normalized)) {
      if (pendingSpace < 0) pendingSpace = i
    } else {
      if (pendingSpace >= 0 && value && !value.endsWith(' ')) append(' ', pendingSpace + offset, i + offset)
      pendingSpace = -1
      append(normalized, i + offset, rawEnd + offset)
    }
    i = rawEnd
  }
  if (pendingSpace >= 0 && value && !value.endsWith(' ')) append(' ', pendingSpace + offset, text.length + offset)
  return { value, starts, ends }
}

function normalizedMatches(source, quote, range) {
  const sourceMap = normalizedWithMap(source.slice(range.start, range.end), range.start)
  const quoteMap = normalizedWithMap(quote)
  if (!quoteMap.value) return { matches: [], sourceMap, quote: '' }
  const hits = exactMatches(sourceMap.value, quoteMap.value)
  return {
    quote: quoteMap.value,
    sourceMap,
    matches: hits.map((hit) => ({
      start: sourceMap.starts[hit.start],
      end: sourceMap.ends[hit.end - 1],
    })),
  }
}

function bigramCounts(text) {
  const map = new Map()
  if (text.length === 1) map.set(text, 1)
  for (let i = 0; i < text.length - 1; i++) {
    const key = text.slice(i, i + 2)
    map.set(key, (map.get(key) ?? 0) + 1)
  }
  return map
}

function dice(left, right) {
  if (!left || !right) return 0
  if (left === right) return 1
  const a = bigramCounts(left)
  const b = bigramCounts(right)
  let overlap = 0
  for (const [key, count] of a) overlap += Math.min(count, b.get(key) ?? 0)
  const total = [...a.values()].reduce((x, y) => x + y, 0) + [...b.values()].reduce((x, y) => x + y, 0)
  return total ? (2 * overlap) / total : 0
}

// 有界近似候选：只用于“降级标记”，不能伪装成 exact。
function fuzzyMatch(sourceMap, quote, threshold) {
  const q = quote.trim()
  if (q.length < 4 || q.length > 800 || sourceMap.value.length > 12000) return null
  const source = sourceMap.value
  const step = Math.max(1, Math.floor(q.length / 16))
  let best = null
  for (let size = Math.max(2, Math.floor(q.length * 0.7)); size <= Math.ceil(q.length * 1.3); size += step) {
    for (let start = 0; start + size <= source.length; start += step) {
      const score = dice(q, source.slice(start, start + size))
      // 同分窗口优先长度更接近引文、再取靠前位置；结果仍明确标为 fuzzy。
      const closer = best && Math.abs(size - q.length) < Math.abs(best.size - q.length)
      if (!best || score > best.score + 1e-9 || (Math.abs(score - best.score) <= 1e-9 && (closer || start < best.start))) {
        best = { start, size, score }
      }
    }
  }
  if (!best || best.score < threshold) return null
  const endIndex = best.start + best.size - 1
  return {
    start: sourceMap.starts[best.start],
    end: sourceMap.ends[endIndex],
    score: best.score,
  }
}

/**
 * 定位一条引文。精确重复位置返回 ambiguous；normalized_exact 仍是原文逐字内容，
 * 仅 Unicode/空白形式不同；fuzzy 只有显式 allowFuzzy 时才返回，并带 score。
 */
export function locateQuote(sourceText, quoteText, options = {}) {
  const source = String(sourceText ?? '')
  const quote = String(quoteText ?? '')
  const range = clampRange(source, options)
  const base = { quote, quoteHash: `sha256:${contentHash(quote)}` }
  if (!quote.trim()) return { ...base, status: ALIGNMENT.FAILED, reason: 'empty_quote' }
  if (!range.end) return { ...base, status: ALIGNMENT.FAILED, reason: 'empty_source_range' }

  const exact = exactMatches(source, quote, range.start, range.end)
  if (exact.length === 1) return { ...base, status: ALIGNMENT.EXACT, ...exact[0] }
  if (exact.length > 1) return { ...base, status: ALIGNMENT.AMBIGUOUS, candidates: exact.slice(0, 5), reason: 'multiple_exact_matches' }

  const normalized = normalizedMatches(source, quote, range)
  if (normalized.matches.length === 1) return { ...base, status: ALIGNMENT.NORMALIZED, ...normalized.matches[0] }
  if (normalized.matches.length > 1) return { ...base, status: ALIGNMENT.AMBIGUOUS, candidates: normalized.matches.slice(0, 5), reason: 'multiple_normalized_matches' }

  if (options.allowFuzzy === true) {
    const fuzzy = fuzzyMatch(normalized.sourceMap, normalized.quote, options.fuzzyThreshold ?? 0.82)
    if (fuzzy) return { ...base, status: ALIGNMENT.FUZZY, ...fuzzy }
  }
  return { ...base, status: ALIGNMENT.FAILED, reason: 'no_grounded_match' }
}

function claimRanges(claim, textLength, chunks = []) {
  const ids = Array.isArray(claim?._chunks) && claim._chunks.length
    ? claim._chunks
    : (claim?._chunk !== undefined ? [claim._chunk] : [])
  const ranges = ids.map((id) => chunks.find((chunk) => chunk.index === id)).filter(Boolean)
    .map((chunk) => ({ start: chunk.start, end: chunk.end }))
  return ranges.length ? ranges : [{ start: 0, end: textLength }]
}

/** 对齐一条抽取断言的全部引文；不修改输入对象。 */
export function alignClaimEvidence(claim, { text, chunks = [], allowFuzzy = false, fuzzyThreshold } = {}) {
  const source = String(text ?? '')
  const ranges = claimRanges(claim, source.length, chunks)
  let fuzzy = 0
  let failed = 0
  let ambiguous = 0
  const ev = (claim.ev ?? []).map((evidence) => {
    if (typeof evidence?.quote !== 'string' || !evidence.quote.trim()) return { ...evidence }
    const hits = ranges.map((range) => locateQuote(source, evidence.quote, {
      ...range,
      allowFuzzy,
      ...(fuzzyThreshold !== undefined ? { fuzzyThreshold } : {}),
    }))
    const grounded = hits.filter((hit) => hit.status === ALIGNMENT.EXACT || hit.status === ALIGNMENT.NORMALIZED)
    const hit = grounded[0]
      ?? hits.find((item) => item.status === ALIGNMENT.FUZZY)
      ?? hits.find((item) => item.status === ALIGNMENT.AMBIGUOUS)
      ?? hits[0]
    if (hit.status === ALIGNMENT.FUZZY) fuzzy++
    if (hit.status === ALIGNMENT.FAILED) failed++
    if (hit.status === ALIGNMENT.AMBIGUOUS) ambiguous++
    const next = {
      ...evidence,
      quote: evidence.quote,
      quote_hash: hit.quoteHash,
      alignment: hit.status,
    }
    if (Number.isInteger(hit.start) && Number.isInteger(hit.end)) {
      next.char_start = hit.start
      next.char_end = hit.end
      // 既有 loc=chunk:N 保持原样，旧证据读取器不受影响；精确位置放独立字段。
      next.char_loc = `char:${hit.start}-${hit.end}`
    }
    if (hit.score !== undefined) next.alignment_score = Number(hit.score.toFixed(4))
    if (hit.reason) next.alignment_reason = hit.reason
    if (hit.candidates) next.alignment_candidates = hit.candidates
    return next
  })
  return {
    ...claim,
    ...(fuzzy ? { conf: Math.min(claim.conf ?? 0.7, 0.6) } : {}),
    ev,
    grounding: { total: ev.length, exact: ev.filter((e) => e.alignment === ALIGNMENT.EXACT || e.alignment === ALIGNMENT.NORMALIZED).length, fuzzy, failed, ambiguous },
  }
}
