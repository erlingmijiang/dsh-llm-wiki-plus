// 深查：按查询模板走图，组带证据的答案。
// 四个模板：影响面 / 沿革 / 分歧 / 缺口（定稿 §6.2）。

import { buildGraph } from './graph-index.js'
import { ulid } from './ulid.js'

export const QUERY_TEMPLATES = Object.freeze({
  IMPACT: 'impact',     // 影响面：沿 depends_on/uses 向下
  HISTORY: 'history',   // 沿革：同主语按时间排序
  DISPUTE: 'dispute',   // 分歧：contested 簇
  GAP: 'gap',           // 缺口：有类无实例 / 有簇无类
})

/** 深查主入口。
 *  @param wiki Wiki 实例
 *  @param query {template, seed, query, maxHops, maxNodes}
 *  @param opts.rerank 可选 rerank 函数：(edges, query) => scoredEdges
 */
export async function deepQuery(wiki, query, opts = {}) {
  const entities = wiki.entities()
  const claims = await wiki.allClaims()
  const graph = buildGraph(claims, entities)
  const template = query.template ?? detectTemplate(query.query)

  switch (template) {
    case QUERY_TEMPLATES.IMPACT:
      return impactQuery(graph, entities, claims, query)
    case QUERY_TEMPLATES.HISTORY:
      return historyQuery(graph, entities, claims, query)
    case QUERY_TEMPLATES.DISPUTE:
      return disputeQuery(graph, entities, claims, query)
    case QUERY_TEMPLATES.GAP:
      return gapQuery(graph, entities, claims, query, wiki)
    default:
      return { error: `未知模板：${template}` }
  }
}

/** 影响面：从种子实体沿 depends_on / uses 向下走。 */
function impactQuery(graph, entities, claims, query) {
  const seed = resolveSeed(entities, query.seed ?? query.query)
  if (!seed) return { error: '未找到种子实体', seed: query.seed }
  const result = graph.traverse([seed], {
    predicates: ['depends_on', 'uses'],
    direction: 'in', // 谁依赖我 = 影响面
    maxHops: query.maxHops ?? 2,
    maxNodes: query.maxNodes ?? 50,
  })
  const claimMap = new Map(claims.map((c) => [c.id, c]))
  const items = result.edges.map((e) => {
    const c = claimMap.get(e.claim)
    return {
      path: `${nameOf(entities, e.s)} --[${e.p}]--> ${nameOf(entities, e.o)}`,
      claim: e.claim,
      status: c?.status ?? 'unknown',
      conf: c?.conf ?? null,
      evidence: c?.ev ?? [],
    }
  })
  return {
    template: 'impact',
    seed: { id: seed, name: nameOf(entities, seed) },
    affected: [...result.nodes].filter((n) => n !== seed).map((n) => ({
      id: n,
      name: nameOf(entities, n),
      hop: result.hops.get(n)?.hop,
    })),
    items,
    answer: items.length
      ? `${nameOf(entities, seed)} 的变更会影响 ${result.nodes.size - 1} 个实体（沿 depends_on/uses 反向 ${query.maxHops ?? 2} 跳）。`
      : `库中没有记录任何实体依赖 ${nameOf(entities, seed)}。`,
  }
}

/** 沿革：同主语的所有断言按时间排序。 */
function historyQuery(graph, entities, claims, query) {
  const seed = resolveSeed(entities, query.seed ?? query.query)
  if (!seed) return { error: '未找到种子实体', seed: query.seed }
  const related = claims
    .filter((c) => c.s === seed || c.o === seed)
    .sort((a, b) => String(a.t?.effective_from ?? a.t?.asserted_at).localeCompare(String(b.t?.effective_from ?? b.t?.asserted_at)))
  const items = related.map((c) => ({
    time: c.t?.effective_from ?? c.t?.asserted_at,
    statement: `${nameOf(entities, c.s)} ${c.p} ${nameOf(entities, c.o)}`,
    status: c.status,
    superseded_by: c.superseded_by,
    evidence: c.ev,
  }))
  return {
    template: 'history',
    seed: { id: seed, name: nameOf(entities, seed) },
    items,
    answer: items.length
      ? `${nameOf(entities, seed)} 共 ${items.length} 条断言记录，最新状态：${items[items.length - 1]?.status ?? '未知'}。`
      : `库中没有关于 ${nameOf(entities, seed)} 的断言记录。`,
  }
}

/** 分歧：所有 contested 断言 + argues_for/contradicts 簇。 */
function disputeQuery(graph, entities, claims, query) {
  const contested = claims.filter((c) => c.status === 'contested')
  // 按主语聚簇
  const clusters = new Map()
  for (const c of contested) {
    if (!clusters.has(c.s)) clusters.set(c.s, [])
    clusters.get(c.s).push(c)
  }
  const items = [...clusters.entries()].map(([subj, list]) => ({
    subject: nameOf(entities, subj),
    count: list.length,
    positions: list.map((c) => ({
      statement: `${c.p} ${nameOf(entities, c.o)}`,
      conf: c.conf,
      evidence: c.ev,
    })),
  }))
  // 也找 argues_for / contradicts 关系（即使没标 contested）
  const disputeEdges = claims.filter((c) =>
    (c.p === 'argues_for' || c.p === 'contradicts') && c.status === 'asserted'
  )
  return {
    template: 'dispute',
    items,
    disputeEdges: disputeEdges.map((c) => ({
      statement: `${nameOf(entities, c.s)} ${c.p} ${nameOf(entities, c.o)}`,
      evidence: c.ev,
    })),
    answer: items.length
      ? `库中有 ${items.length} 组实质分歧（contested），共 ${contested.length} 条断言；另有 ${disputeEdges.length} 条 argues_for/contradicts 关系。`
      : '库中没有标记为 contested 的分歧。',
  }
}

/** 缺口：有类无实例 / 孤岛实体 / 缺证据断言。 */
function gapQuery(graph, entities, claims, query, wiki) {
  const ont = wiki.readOntology()
  const classes = Object.keys(ont?.classes ?? {})
  // 有类无实例：本体定义了某类，但 entities 里没有该类型
  const typeCount = {}
  for (const e of Object.values(entities)) {
    typeCount[e.type] = (typeCount[e.type] ?? 0) + 1
  }
  const emptyClasses = classes.filter((c) => !typeCount[c])
  // 孤岛：图中没有任何边的实体
  const isolated = Object.values(entities).filter((e) => {
    const n = graph.nodes.get(e.id)
    if (!n) return true
    return n.out.size === 0 && n.in.size === 0
  })
  // 缺证据：断言 ev 为空（不应发生，但兜底）
  const noEvidence = claims.filter((c) => !c.ev?.length)
  // 低置信度
  const lowConf = claims.filter((c) => c.conf < 0.5 && c.status === 'asserted')
  return {
    template: 'gap',
    emptyClasses,
    isolatedEntities: isolated.map((e) => ({ id: e.id, name: e.canonical, type: e.type })),
    noEvidenceCount: noEvidence.length,
    lowConfClaims: lowConf.map((c) => ({
      statement: `${nameOf(entities, c.s)} ${c.p} ${nameOf(entities, c.o)}`,
      conf: c.conf,
    })),
    answer: `缺口扫描：${emptyClasses.length} 个空类（${emptyClasses.join('、') || '无'}）；${isolated.length} 个孤岛实体；${noEvidence.length} 条缺证据断言；${lowConf.length} 条低置信度断言。`,
  }
}

/** 从用户输入解析种子实体（按 canonical 或别名匹配）。 */
function resolveSeed(entities, text) {
  if (!text) return null
  const norm = String(text).normalize('NFKC').trim().toLowerCase()
  for (const e of Object.values(entities)) {
    if (e.canonical?.toLowerCase() === norm) return e.id
    if (e.aliases?.some((a) => a.toLowerCase() === norm)) return e.id
  }
  // 模糊：包含
  for (const e of Object.values(entities)) {
    if (e.canonical?.toLowerCase().includes(norm)) return e.id
  }
  return null
}

function nameOf(entities, id) {
  if (typeof id !== 'string') return String(id)
  return entities[id]?.canonical ?? id
}

/** 从自然语言查询猜模板（M2 简化：关键词匹配）。 */
function detectTemplate(text) {
  if (!text) return QUERY_TEMPLATES.IMPACT
  const t = text.toLowerCase()
  if (/影响|依赖|下游|upgrade|impact|affect/.test(t)) return QUERY_TEMPLATES.IMPACT
  if (/历史|沿革|演变|版本|history|timeline/.test(t)) return QUERY_TEMPLATES.HISTORY
  if (/分歧|争议|矛盾|冲突|dispute|contradict/.test(t)) return QUERY_TEMPLATES.DISPUTE
  if (/缺口|空白|缺失|gap|missing|orphan/.test(t)) return QUERY_TEMPLATES.GAP
  return QUERY_TEMPLATES.IMPACT
}
