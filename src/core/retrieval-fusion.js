// Shadow 检索融合：纯内存、确定性、零第三方依赖。
// 本模块只提供旁路实验能力，不接入也不改变 SearchIndex.search 的默认行为。
import { tokenize } from './search-index.js'

export const DEFAULT_RRF_K = 60
export const DEFAULT_RRF_LIMIT = 20

const SHADOW_FLAGS = Object.freeze({ shadow: true, not_default: true })

function normalizeLimit(value, fallback = DEFAULT_RRF_LIMIT) {
  if (value === undefined) return fallback
  if (!Number.isFinite(value)) return fallback
  return Math.max(0, Math.floor(value))
}

function normalizeK(value) {
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_RRF_K
}

function normalizeWeight(value) {
  if (value === undefined) return 1
  return Number.isFinite(value) && value > 0 ? value : 0
}

function hitId(hit) {
  const value = hit?.id ?? hit?.doc?.id
  if (typeof value === 'string' && value.length) return value
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return null
}

function compareIds(a, b) {
  if (a < b) return -1
  if (a > b) return 1
  return 0
}

function rankingHits(input) {
  if (Array.isArray(input)) return input
  return Array.isArray(input?.hits) ? input.hits : []
}

/**
 * 加权 Reciprocal Rank Fusion。
 *
 * @param routes [{ name, weight = 1, hits: [{ id, ... }] }]，也接受 buildShadowRoutes 的返回值。
 * @param opts { k = 60, limit = 20 }；非法 k 回退默认值，非法/非正权重按 0 处理。
 * @returns { shadow, not_default, k, limit, routeStats, hits }
 *
 * 每个 id 在单路内只采用首次（最好）名次；跨路合并后，hits[].contributions
 * 逐路记录 route/rank/weight/rrf/contribution。原始 hit 字段会保留，score 为 RRF 总分。
 */
export function weightedRRF(routes, opts = {}) {
  const routeList = Array.isArray(routes)
    ? routes
    : (Array.isArray(routes?.routes) ? routes.routes : [])
  const k = normalizeK(opts?.k)
  const limit = normalizeLimit(opts?.limit)
  const merged = new Map()
  const routeStats = []

  for (let routeIndex = 0; routeIndex < routeList.length; routeIndex++) {
    const route = routeList[routeIndex]
    const name = typeof route?.name === 'string' && route.name
      ? route.name
      : `route_${routeIndex + 1}`
    const weight = normalizeWeight(route?.weight)
    const hits = Array.isArray(route?.hits) ? route.hits : []
    const bestById = new Map()

    // 排名采用原数组位置（1-based）；同路重复 id 不重复计贡献。
    for (let i = 0; i < hits.length; i++) {
      const id = hitId(hits[i])
      if (!id || bestById.has(id)) continue
      bestById.set(id, { hit: hits[i], rank: i + 1 })
    }
    routeStats.push({
      name,
      routeIndex,
      weight,
      ignored: weight === 0,
      inputHits: hits.length,
      uniqueHits: bestById.size,
    })
    if (weight === 0) continue

    for (const [id, item] of bestById) {
      const rrf = 1 / (k + item.rank)
      const contribution = weight * rrf
      let entry = merged.get(id)
      if (!entry) {
        entry = {
          id,
          score: 0,
          hit: item.hit,
          contributions: [],
          firstSeen: merged.size,
        }
        merged.set(id, entry)
      }
      // 极端（但有限）的权重求和也不让结果溢出为 Infinity。
      const nextScore = entry.score + contribution
      entry.score = Number.isFinite(nextScore) ? nextScore : Number.MAX_VALUE
      entry.contributions.push({
        route: name,
        routeIndex,
        rank: item.rank,
        weight,
        rrf,
        contribution,
      })
    }
  }

  const hits = [...merged.values()]
    .sort((a, b) => {
      if (a.score !== b.score) return b.score - a.score
      const byId = compareIds(a.id, b.id)
      return byId || a.firstSeen - b.firstSeen
    })
    .slice(0, limit)
    .map((entry) => ({
      ...entry.hit,
      ...SHADOW_FLAGS,
      id: entry.id,
      score: entry.score,
      contributions: entry.contributions,
    }))

  return {
    ...SHADOW_FLAGS,
    ...(typeof routes?.query === 'string' ? { query: routes.query } : {}),
    k,
    limit,
    routeStats,
    hits,
  }
}

function metadataText(value) {
  if (value === null || value === undefined) return ''
  if (['string', 'number', 'boolean'].includes(typeof value)) return String(value)
  if (Array.isArray(value)) return value.map(metadataText).filter(Boolean).join(' ')
  try { return JSON.stringify(value) } catch { return '' }
}

function normalizedText(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')
}

function docKind(doc) {
  return doc?.kind ?? String(doc?.id ?? '').split(':')[0]
}

/** 实体别名/类型与断言关系、限定条件都来自现有 doc/ref 字段，不读取真相文件。 */
function entityClaimMetadata(doc) {
  const ref = doc?.ref ?? {}
  const kind = docKind(doc)
  const fields = kind === 'entity'
    ? [ref.entity, ref.type]
    : [ref.claim, ref.s, ref.p, ref.o, ref.status]
  return [
    doc?.title,
    doc?.body,
    doc?.snippet,
    ...fields,
  ].map(metadataText).filter(Boolean).join('\n')
}

function metadataCandidates(index, query, limit) {
  const docs = index?.docs instanceof Map ? [...index.docs.values()] : []
  const qTokens = tokenize(query)
  if (!qTokens.length || !limit) return []
  const qNormalized = normalizedText(query)
  const candidates = []

  for (const doc of docs) {
    const kind = docKind(doc)
    if (kind !== 'entity' && kind !== 'claim') continue
    const id = hitId({ id: doc?.id })
    if (!id) continue
    const text = entityClaimMetadata(doc)
    const docTokens = new Set(tokenize(text))
    const titleTokens = new Set(tokenize(doc?.title ?? ''))
    let matched = 0
    let titleMatched = 0
    for (const token of qTokens) {
      if (!docTokens.has(token)) continue
      matched++
      if (titleTokens.has(token)) titleMatched++
    }
    const textNormalized = normalizedText(text)
    const titleNormalized = normalizedText(doc?.title ?? '')
    const phraseInText = qNormalized.length > 0 && textNormalized.includes(qNormalized)
    const phraseInTitle = qNormalized.length > 0 && titleNormalized.includes(qNormalized)
    if (!matched && !phraseInText) continue

    // 与主索引不同：只给实体/断言元数据打分，强调覆盖度、标题命中和完整短语。
    const coverage = matched / qTokens.length
    const score = coverage * (matched + titleMatched)
      + (phraseInText ? 1 : 0)
      + (phraseInTitle ? 1 : 0)
    candidates.push({ id, doc, score })
  }

  return candidates
    .sort((a, b) => (b.score - a.score) || compareIds(a.id, b.id))
    .slice(0, limit)
}

/**
 * 构建 shadow 检索路：现行 SearchIndex 一路 + 实体/断言元数据候选一路。
 * 只调用 index.search 并只读遍历 index.docs；无 I/O，不修改索引或其默认检索逻辑。
 */
export function buildShadowRoutes({
  index,
  query,
  limit = DEFAULT_RRF_LIMIT,
  baselineWeight = 1,
  metadataWeight = 1,
} = {}) {
  if (!index || typeof index.search !== 'function') {
    throw new TypeError('buildShadowRoutes 需要带 search(query, options) 的 index')
  }
  const cappedLimit = normalizeLimit(limit)
  const queryText = String(query ?? '')
  const baseline = index.search(queryText, { limit: cappedLimit })
    .map((hit) => ({ ...hit, id: hitId(hit) }))
    .filter((hit) => hit.id)
  const metadata = metadataCandidates(index, queryText, cappedLimit)

  return {
    ...SHADOW_FLAGS,
    query: queryText,
    limit: cappedLimit,
    routes: [
      { name: 'search-index', weight: baselineWeight, hits: baseline },
      { name: 'entity-claim-metadata', weight: metadataWeight, hits: metadata },
    ],
  }
}

function normalizeRanking(input) {
  const seen = new Set()
  const rows = []
  for (const hit of rankingHits(input)) {
    const id = hitId(hit)
    if (!id || seen.has(id)) continue
    seen.add(id)
    rows.push({ id, hit, rank: rows.length + 1 })
  }
  return rows
}

function idSet(value) {
  const list = Array.isArray(value) ? value : [value]
  const out = new Set()
  for (const item of list) {
    const id = hitId(typeof item === 'object' && item !== null ? item : { id: item })
    if (id) out.add(id)
  }
  return out
}

function hitRef(hit) {
  return hit?.doc?.ref ?? hit?.ref ?? {}
}

/**
 * golden 可直接给相关 id 数组、p0 query（expect.claim/entity/path/titleIncludes）、
 * { relevantIds }，或 (hit) => boolean。p0 expect.source 需要证据/摘要映射，须传
 * matchGolden 包装后的函数或预先解析成 relevantIds；本模块不会在缺上下文时猜测。
 */
function relevanceFromGolden(golden) {
  if (golden === null || golden === undefined) {
    return { evaluated: false, isRelevant: () => false, reason: '未提供 golden' }
  }
  if (typeof golden === 'function') {
    return { evaluated: true, isRelevant: golden, reason: null }
  }
  if (typeof golden?.matcher === 'function') {
    return { evaluated: true, isRelevant: golden.matcher, reason: null }
  }
  if (Array.isArray(golden?.queries)) {
    return { evaluated: false, isRelevant: () => false, reason: '多查询 golden 请逐 query 比较' }
  }
  if (Array.isArray(golden)) {
    const ids = idSet(golden)
    return { evaluated: true, isRelevant: (hit) => ids.has(hitId(hit)), reason: null }
  }

  const spec = golden?.expect ?? golden
  if (spec?.none === true) {
    return { evaluated: false, negative: true, isRelevant: () => false, reason: '负例以零命中判定' }
  }
  const explicit = spec?.relevantIds ?? spec?.ids ?? spec?.id
  if (explicit !== undefined) {
    const ids = idSet(explicit)
    return { evaluated: true, isRelevant: (hit) => ids.has(hitId(hit)), reason: null }
  }
  if (spec?.source !== undefined) {
    return {
      evaluated: false,
      isRelevant: () => false,
      reason: 'expect.source 需要 p0 matchGolden 或预先解析的 relevantIds',
    }
  }

  const checks = []
  if (spec?.claim !== undefined) {
    checks.push((hit) => hitRef(hit).claim === spec.claim || hitId(hit) === `claim:${spec.claim}`)
  }
  if (spec?.entity !== undefined) {
    checks.push((hit) => hitRef(hit).entity === spec.entity || hitId(hit) === `entity:${spec.entity}`)
  }
  if (spec?.path !== undefined) {
    checks.push((hit) => hitRef(hit).path === spec.path)
  }
  if (spec?.titleIncludes !== undefined) {
    const expected = String(spec.titleIncludes).toLowerCase()
    checks.push((hit) => {
      const doc = hit?.doc ?? hit
      return `${doc?.title ?? ''}\n${doc?.body ?? doc?.snippet ?? ''}`
        .toLowerCase().includes(expected)
    })
  }
  return {
    evaluated: checks.length > 0,
    isRelevant: (hit) => checks.length > 0 && checks.every((check) => check(hit)),
    reason: checks.length ? null : 'golden 中没有可判定的相关条件',
  }
}

function emptyMetrics() {
  return { firstRelevantRank: null, hitAt1: null, hitAt5: null, mrrAt5: null }
}

function metricsFor(rows, relevance) {
  if (!relevance.evaluated) return emptyMetrics()
  const found = rows.find((row) => relevance.isRelevant(row.hit, row.rank))
  const rank = found?.rank ?? 0
  return {
    firstRelevantRank: rank,
    hitAt1: rank === 1 ? 1 : 0,
    hitAt5: rank > 0 && rank <= 5 ? 1 : 0,
    mrrAt5: rank > 0 && rank <= 5 ? 1 / rank : 0,
  }
}

function topKComparison(baseline, fused, k = 5) {
  const baselineMap = new Map(baseline.map((row) => [row.id, row]))
  const fusedMap = new Map(fused.map((row) => [row.id, row]))
  const ids = [...new Set([...baselineMap.keys(), ...fusedMap.keys()])].sort(compareIds)
  const changes = []
  for (const id of ids) {
    const baselineRank = baselineMap.get(id)?.rank ?? null
    const fusedRank = fusedMap.get(id)?.rank ?? null
    const baselineTop = baselineRank !== null && baselineRank <= k
    const fusedTop = fusedRank !== null && fusedRank <= k
    if (!baselineTop && !fusedTop) continue
    if (baselineRank === fusedRank) continue
    const rankDelta = baselineRank !== null && fusedRank !== null
      ? baselineRank - fusedRank
      : null
    const change = !baselineTop && fusedTop
      ? 'entered'
      : baselineTop && !fusedTop
        ? 'exited'
        : rankDelta > 0
          ? 'moved-up'
          : 'moved-down'
    changes.push({ id, baselineRank, fusedRank, rankDelta, baselineTop5: baselineTop, fusedTop5: fusedTop, change })
  }
  return {
    k,
    baseline: baseline.filter((row) => row.rank <= k).map((row) => row.id),
    fused: fused.filter((row) => row.rank <= k).map((row) => row.id),
    entered: changes.filter((row) => row.change === 'entered').map((row) => row.id),
    exited: changes.filter((row) => row.change === 'exited').map((row) => row.id),
    changes,
  }
}

/** 比较单查询两路排名，输出 Hit@1 / Hit@5 / MRR@5、首个相关排名与 top-5 变化。 */
export function compareRankings(baselineInput, fusedInput, golden = null) {
  const baselineRows = normalizeRanking(baselineInput)
  const fusedRows = normalizeRanking(fusedInput)
  const relevance = relevanceFromGolden(golden)
  const baselineMetrics = metricsFor(baselineRows, relevance)
  const fusedMetrics = metricsFor(fusedRows, relevance)
  const topK = topKComparison(baselineRows, fusedRows, 5)

  return {
    ...SHADOW_FLAGS,
    evaluated: relevance.evaluated,
    relevanceReason: relevance.reason,
    baseline: { ids: baselineRows.map((row) => row.id), ...baselineMetrics },
    fused: { ids: fusedRows.map((row) => row.id), ...fusedMetrics },
    delta: relevance.evaluated ? {
      hitAt1: fusedMetrics.hitAt1 - baselineMetrics.hitAt1,
      hitAt5: fusedMetrics.hitAt5 - baselineMetrics.hitAt5,
      mrrAt5: fusedMetrics.mrrAt5 - baselineMetrics.mrrAt5,
    } : { hitAt1: null, hitAt5: null, mrrAt5: null },
    topK,
    topKChanges: topK.changes,
    ...(relevance.negative ? {
      negative: {
        baselinePassed: baselineRows.length === 0,
        fusedPassed: fusedRows.length === 0,
      },
    } : {}),
  }
}
