// 本体/规则约束的自动关联推导（核心：降低增量维护工作量）。
// 只使用本体里已声明的关系与规则：inverse（逆关系）、symmetric（对称）、transitive（传递）。
// 推导出的断言带 derived:{rule,inputs} 标记，走与人工断言完全相同的本体闸门；
// 本体没声明的关系一律不推导（要新增关系先走 propose 审批），绝不凭空造关联。
//
// 设计取舍：
// - 推导是「可重算」的：每次摄入后 / 重建索引时重跑，已存在同 (s,p,o) 就跳过，不重复堆断言。
// - 传递闭包限制深度（默认 2），避免长链爆炸；置信度随推导衰减。
// - 推导失败（闸门拒）只计数不报错：说明本体 domain/range 不允许，属于本体问题而非数据问题。

const LIVE_STATUS = new Set(['asserted', 'contested'])

function objectKey(o) {
  return typeof o === 'string' ? o : JSON.stringify(o)
}

function claimKey(s, p, o) {
  return `${s}|${p}|${objectKey(o)}`
}

/** 归一化实体引用：id / canonical / aliases / 去空格标点大小写 后的键都算命中。
 *  摄入时复用既有实体，避免同物多名造成重复实体（重复实体正是维护负担的来源）。
 */
export function normalizeEntityKey(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s_\-–—·.,，。、/\\()（）[\]【】:：;；'"“”‘’]+/g, '')
    .trim()
}

export function resolveEntityRef(wiki, ref) {
  if (typeof ref !== 'string' || !ref.trim()) return null
  const entities = wiki.entities()
  if (entities[ref]) return ref
  const canonical = (ref.startsWith('ent_') ? ref.slice(4).replace(/[_-]+/g, ' ') : ref).trim() || ref
  const lower = canonical.toLowerCase()
  const norm = normalizeEntityKey(canonical)
  for (const e of Object.values(entities)) {
    if (e.canonical?.toLowerCase() === lower) return e.id
    if ((e.aliases ?? []).some((a) => String(a).toLowerCase() === lower)) return e.id
    if (norm && normalizeEntityKey(e.canonical) === norm) return e.id
    if (norm && (e.aliases ?? []).some((a) => normalizeEntityKey(a) === norm)) return e.id
  }
  return null
}

/**
 * 按本体规则推导关联并落库。
 * @param wiki Wiki 实例
 * @param opts.maxDepth 传递闭包深度（默认 2）
 * @param opts.apply   false 时只预览不写盘（默认 true）
 * @returns {derived, rejected, skipped, ids, byRule, preview}
 */
export async function deriveRelations(wiki, { maxDepth = 2, apply = true, maxRounds = 3 } = {}) {
  const ont = wiki.readOntology() ?? { properties: {} }
  const props = ont.properties ?? {}
  const entities = wiki.entities()
  const byRule = { inverse: 0, symmetric: 0, transitive: 0 }
  const ids = []
  let rejected = 0
  let candidates = 0
  let preview = []
  let rounds = 0

  // 闭包可能多跳（逆关系作用于推导结果等），迭代到不再新增为止（上限 maxRounds）。
  while (rounds < maxRounds) {
    rounds++
    const claims = (await wiki.allClaims()).filter((c) => LIVE_STATUS.has(c.status))
    const existing = new Set(claims.map((c) => claimKey(c.s, c.p, c.o)))
    const pending = []
    const seen = new Set()

    const push = (s, p, o, conf, rule, inputs, ev) => {
      if (typeof s !== 'string' || !s.startsWith('ent_') || !entities[s]) return
      if (typeof o !== 'string' || !o.startsWith('ent_') || !entities[o]) return
      if (s === o) return
      if (!props[p]) return // 本体没声明的关系不推导
      const key = claimKey(s, p, o)
      if (existing.has(key) || seen.has(key)) return
      seen.add(key)
      byRule[rule] = (byRule[rule] ?? 0) + 1
      pending.push({
        s, p, o,
        conf: Math.max(0.1, Math.min(1, conf)),
        status: 'asserted',
        modality: 'fact',
        derived: { rule, inputs },
        ev: Array.isArray(ev) && ev.length ? ev : [{ src: 'derived:' + rule, hash: 'derived', loc: inputs.join(',') }],
        t: { asserted_at: new Date().toISOString() },
      })
    }

    // 1) 逆关系 / 对称：单跳
    for (const c of claims) {
      const def = props[c.p]
      if (!def) continue
      if (def.inverse && props[def.inverse]) {
        push(c.o, def.inverse, c.s, (c.conf ?? 0.7) * 0.95, 'inverse', [c.id], c.ev)
      }
      if (def.symmetric === true) {
        push(c.o, c.p, c.s, (c.conf ?? 0.7) * 0.95, 'symmetric', [c.id], c.ev)
      }
    }

    // 2) 传递闭包：限制深度，逐轮扩展
    const transitivePreds = Object.entries(props).filter(([, d]) => d?.transitive).map(([p]) => p)
    for (const p of transitivePreds) {
      let frontier = claims.filter((c) => c.p === p)
      for (let depth = 0; depth < maxDepth; depth++) {
        const next = []
        const outMap = new Map()
        for (const c of frontier) {
          if (typeof c.o !== 'string') continue
          if (!outMap.has(c.s)) outMap.set(c.s, [])
          outMap.get(c.s).push(c)
        }
        for (const a of frontier) {
          if (typeof a.o !== 'string') continue
          for (const b of outMap.get(a.o) ?? []) {
            const conf = Math.min(a.conf ?? 0.7, b.conf ?? 0.7) * 0.9
            const before = seen.size
            push(a.s, p, b.o, conf, 'transitive', [a.id, b.id], [...(a.ev ?? []), ...(b.ev ?? [])].slice(0, 4))
            if (seen.size > before) {
              next.push({ id: `derived_${a.id}_${b.id}`, s: a.s, p, o: b.o, conf, ev: a.ev })
            }
          }
        }
        if (!next.length) break
        frontier = next
      }
    }

    candidates += pending.length
    preview = preview.concat(pending.map((c) => ({ s: c.s, p: c.p, o: c.o, rule: c.derived.rule })))
    if (!pending.length) break
    if (!apply) break
    for (const c of pending) {
      try {
        const saved = await wiki.assert(c)
        ids.push(saved.id)
      } catch {
        rejected++ // 闸门拒：本体 domain/range 不允许，留待本体提案解决
      }
    }
  }
  return {
    derived: ids.length,
    rejected,
    rounds,
    candidates,
    byRule,
    ids,
    preview: preview.slice(0, 200),
    applied: apply,
  }
}
