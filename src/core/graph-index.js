// 图索引：从断言集构建实体-关系邻接表。
// 只包含实体间关系（o 以 ent_ 开头），字面量宾语不进图。
// 按谓词分桶，支持「沿某类边逐跳」。

import { ulid } from './ulid.js'

export class GraphIndex {
  constructor() {
    this.nodes = new Map()      // entId -> {id, type, canonical, out:Map, in:Map}
    this.predicates = new Set()
  }

  addEntity(entity) {
    if (!this.nodes.has(entity.id)) {
      this.nodes.set(entity.id, {
        id: entity.id,
        type: entity.type,
        canonical: entity.canonical,
        out: new Map(),  // predicate -> Set<{target, claim}>
        in: new Map(),   // predicate -> Set<{source, claim}>
      })
    } else {
      const n = this.nodes.get(entity.id)
      n.type = entity.type
      n.canonical = entity.canonical
    }
  }

  addClaim(claim) {
    if (typeof claim.o !== 'string' || !claim.o.startsWith('ent_')) return
    if (claim.status === 'superseded' || claim.status === 'refuted') return
    this.predicates.add(claim.p)
    this.ensureNode(claim.s)
    this.ensureNode(claim.o)
    const s = this.nodes.get(claim.s)
    const o = this.nodes.get(claim.o)
    if (!s.out.has(claim.p)) s.out.set(claim.p, new Set())
    s.out.get(claim.p).add({ target: claim.o, claim: claim.id })
    if (!o.in.has(claim.p)) o.in.set(claim.p, new Set())
    o.in.get(claim.p).add({ source: claim.s, claim: claim.id })
  }

  ensureNode(id) {
    if (!this.nodes.has(id)) {
      this.nodes.set(id, { id, type: null, canonical: id, out: new Map(), in: new Map() })
    }
  }

  /** 取某实体沿某谓词的出边邻居。 */
  neighborsOut(entId, predicate) {
    const n = this.nodes.get(entId)
    if (!n) return []
    const set = n.out.get(predicate)
    return set ? [...set] : []
  }

  /** 取某实体沿某谓词的入边邻居。 */
  neighborsIn(entId, predicate) {
    const n = this.nodes.get(entId)
    if (!n) return []
    const set = n.in.get(predicate)
    return set ? [...set] : []
  }

  /** 沿某谓词集合做 BFS（可指定方向）。
   *  @param seeds 起始实体 ID 数组
   *  @param opts.predicates 允许走的谓词（空 = 全部）
   *  @param opts.direction 'out' | 'in' | 'both'
   *  @param opts.maxHops 最大跳数
   *  @param opts.maxNodes 子图节点上限
   *  @returns {nodes: Set<entId>, edges: [{s,p,o,claim}], hops: Map<entId, hopFromSeed>}
   */
  traverse(seeds, opts = {}) {
    const predicates = opts.predicates?.length ? new Set(opts.predicates) : null
    const direction = opts.direction ?? 'out'
    const maxHops = opts.maxHops ?? 2
    const maxNodes = opts.maxNodes ?? 150

    const visited = new Map() // entId -> {hop, from}
    const edges = []
    const queue = []
    for (const s of seeds) {
      if (!this.nodes.has(s)) continue
      visited.set(s, { hop: 0, from: null })
      queue.push(s)
    }
    let qi = 0
    while (qi < queue.length && visited.size < maxNodes) {
      const cur = queue[qi++]
      const curHop = visited.get(cur).hop
      if (curHop >= maxHops) continue
      const preds = predicates ?? this.predicates
      for (const p of preds) {
        if (direction === 'out' || direction === 'both') {
          for (const { target, claim } of this.neighborsOut(cur, p)) {
            edges.push({ s: cur, p, o: target, claim })
            if (!visited.has(target) && visited.size < maxNodes) {
              visited.set(target, { hop: curHop + 1, from: cur })
              queue.push(target)
            }
          }
        }
        if (direction === 'in' || direction === 'both') {
          for (const { source, claim } of this.neighborsIn(cur, p)) {
            edges.push({ s: source, p, o: cur, claim })
            if (!visited.has(source) && visited.size < maxNodes) {
              visited.set(source, { hop: curHop + 1, from: cur })
              queue.push(source)
            }
          }
        }
      }
    }
    return { nodes: new Set(visited.keys()), edges, hops: visited }
  }

  /** 统计：节点数、边数、谓词分布。 */
  stats() {
    let edgeCount = 0
    const predDist = {}
    for (const n of this.nodes.values()) {
      for (const [p, set] of n.out) {
        edgeCount += set.size
        predDist[p] = (predDist[p] ?? 0) + set.size
      }
    }
    return {
      nodes: this.nodes.size,
      edges: edgeCount,
      predicates: predDist,
    }
  }

  toJSON() {
    const nodes = []
    for (const n of this.nodes.values()) {
      const out = {}
      const inn = {}
      for (const [p, set] of n.out) out[p] = [...set]
      for (const [p, set] of n.in) inn[p] = [...set]
      nodes.push({ id: n.id, type: n.type, canonical: n.canonical, out, in: inn })
    }
    return { nodes }
  }

  static fromJSON(json) {
    const g = new GraphIndex()
    for (const n of json.nodes ?? []) {
      g.nodes.set(n.id, {
        id: n.id,
        type: n.type,
        canonical: n.canonical,
        out: new Map(Object.entries(n.out ?? {}).map(([p, arr]) => [p, new Set(arr)])),
        in: new Map(Object.entries(n.in ?? {}).map(([p, arr]) => [p, new Set(arr)])),
      })
    }
    // 重建 predicates
    for (const n of g.nodes.values()) {
      for (const p of n.out.keys()) g.predicates.add(p)
    }
    return g
  }
}

/** 从 claims + entities 构建图索引。 */
export function buildGraph(claims, entities) {
  const g = new GraphIndex()
  for (const e of Object.values(entities)) g.addEntity(e)
  for (const c of claims) g.addClaim(c)
  return g
}
