// P2-6：层次导航与跨主题软链接（核心机制层，零 LLM）。
// 定位：导航是「已审阅断言」的可重建派生物，与断言语义边分表分文件——
//   只持久化到 .wiki/navigation.json，绝不写 claims / ontology / entities。
// 确定性：buildNavigationIndex 是纯函数，同输入同输出（排序稳定，与输入顺序无关）；
//   builtAt 默认取输入断言里最新的 asserted_at（不读时钟，保证纯度），
//   rebuildNavigation 落盘时才传入真实构建时间。
// 主题树：按本体类层级（沿 parent 链）聚合实体；实体只归入「有活跃断言引用」的主题，
//   空类（子树无实体）剪枝，保证树由断言驱动而非本体空转。
// 软链接：跨主题分支（顶层根不同）的活跃断言产生两类导航边——
//   secondaryParent：实体 → 另一主题分支（软性次级归属）；
//   crossTopic：实体 ↔ 实体（跨分支连接，reason 里引用断言 id）。
//   它们只是导航提示，不是语义边，不参与本体校验，也不回写真相。
// 抖动：rebuildNavigation 对比旧索引的节点/边结构变化比例（jitter），
//   超过阈值标 fallback:true，供调用方退回平面检索。

import fs from 'node:fs'
import path from 'node:path'
import { claimsVersionHash } from './version-state.js'

/** 索引格式版本；读到的版本不符按损坏处理。 */
export const NAVIGATION_VERSION = 1


/** 抖动阈值：jitter 严格大于它才标 fallback。 */
export const NAV_JITTER_THRESHOLD = 0.5

// 与 knowledge-health 同口径：只有 asserted / contested 是活跃（已审阅）断言。
const LIVE = new Set(['asserted', 'contested'])

/**
 * 导航失效判定的唯一口径：只对活跃断言计算版本哈希，与 buildNavigationIndex 完全一致。
 * 读写两边都必须用它——读侧曾用「全部断言」计算，导致重建后刷新永远提示「建议重建」。
 * @param {Array} claims 任意断言数组（内部过滤 status=asserted/contested）
 * @returns {string} sha256:…
 */
export function navigationClaimsHash(claims) {
  const active = (Array.isArray(claims) ? claims : []).filter((c) => c && LIVE.has(c.status))
  return claimsVersionHash(active)
}

// 类型不在本体 classes 里的实体兜底主题（确定性中文名，参与 localeCompare 排序）。
const UNCATEGORIZED = '未分类'

// parent 链长度护栏（与 ontology.typeIn 的 32 一致），防环/防超深链。
const CHAIN_GUARD = 32

/** 导航索引的落盘位置（唯一写入点）。 */
export function navigationPath(vaultRoot) {
  return path.join(vaultRoot, '.wiki', 'navigation.json')
}

// 实体表容错：接受 {id: entity} 映射（wiki.entities() 的形状）或数组。
function toEntityMap(entities) {
  if (!entities) return {}
  if (Array.isArray(entities)) {
    return Object.fromEntries(entities.filter((e) => e?.id).map((e) => [e.id, e]))
  }
  return entities
}

/** 解析每个类的「有效父类」：父类未声明 → 视为根；parent 链成环 → 整条链降级为根。
 *  返回 Map<className, parentClassName|null>，保证后续树构建无环。 */
function resolveParents(classes) {
  const names = Object.keys(classes)
  const tainted = new Set() // 环上（或超深链上）的类：一律当根，避免树序列化死循环
  for (const name of names) {
    const seen = new Set()
    let cur = name
    let guard = 0
    let cycle = false
    while (guard < CHAIN_GUARD) {
      if (seen.has(cur)) { cycle = true; break }
      seen.add(cur)
      const parent = classes[cur]?.parent
      if (!parent || !classes[parent]) break
      cur = parent
      guard++
    }
    if (cycle || guard >= CHAIN_GUARD) for (const n of seen) tainted.add(n)
  }
  const effective = new Map()
  for (const name of names) {
    const parent = classes[name]?.parent
    effective.set(name, !tainted.has(name) && parent && classes[parent] ? parent : null)
  }
  return effective
}

/** 从断言里取「已知实体」端点：s 必须在实体表；o 须是 ent_ 前缀且在实体表（字面量不进导航）。 */
function knownEndpoints(claim, entMap) {
  const out = []
  if (typeof claim.s === 'string' && entMap[claim.s]) out.push(claim.s)
  if (typeof claim.o === 'string' && claim.o.startsWith('ent_') && entMap[claim.o]) out.push(claim.o)
  return out
}

/** 纯函数：从活跃断言 + 实体表 + 本体构建导航索引。
 *  @param claims   断言数组（内部过滤 status=asserted/contested；输入顺序不影响输出）
 *  @param entities 实体表 {id: entity}（也接受数组）
 *  @param ontology 本体对象（可为 null：全部实体归「未分类」）
 *  @param opts.builtAt 可选：显式构建时间；缺省取断言最新 asserted_at（保证纯函数确定性）
 *  @returns {{version:number, claimsHash:string, builtAt:string|null,
 *            tree:Array<{topic:string, entityIds:string[], claimCount:number, children:Array}>,
 *            navEdges:Array<{from:string, to:string, kind:'secondaryParent'|'crossTopic', reason:string}>}}
 *  说明：entityIds 只列「类型恰好等于该类」的直接成员；claimCount 统计触及整个子树
 *  （本类 + 后代类）实体的活跃断言数（每条断言只计一次）。 */
export function buildNavigationIndex(claims, entities, ontology, opts = {}) {
  const entMap = toEntityMap(entities)
  const classes = ontology?.classes ?? {}
  const effectiveParent = resolveParents(classes)

  // 活跃断言按 id 排序：后续所有聚合与 reason 拼接都与输入顺序无关。
  const active = (Array.isArray(claims) ? claims : [])
    .filter((c) => c && LIVE.has(c.status))
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))

  // 只收录被活跃断言引用的实体（孤儿实体由 knowledge-health 负责，不进导航）。
  const referenced = new Set()
  for (const c of active) for (const id of knownEndpoints(c, entMap)) referenced.add(id)

  // 实体 → 主题（类型在本体中声明则归类，否则「未分类」）。
  const topicOf = new Map()
  for (const id of referenced) {
    const type = entMap[id].type
    topicOf.set(id, type && classes[type] ? type : UNCATEGORIZED)
  }

  // 主题 → 分支根 / 完整路径（沿有效 parent 链）。
  const rootOf = (topic) => {
    let cur = topic
    let guard = 0
    while (effectiveParent.get(cur) && guard++ < CHAIN_GUARD) cur = effectiveParent.get(cur)
    return cur
  }
  const pathOf = (topic) => {
    const chain = [topic]
    let cur = topic
    let guard = 0
    while (effectiveParent.get(cur) && guard++ < CHAIN_GUARD) {
      cur = effectiveParent.get(cur)
      chain.push(cur)
    }
    return chain.reverse()
  }

  // 建节点骨架：全部声明类 + 「未分类」（如有成员）。
  const members = new Map() // topic -> Set<entityId>（直接成员）
  for (const [id, topic] of topicOf) {
    if (!members.has(topic)) members.set(topic, new Set())
    members.get(topic).add(id)
  }
  const topics = new Set([...Object.keys(classes), ...members.keys()])
  const childrenOf = new Map()
  for (const t of topics) childrenOf.set(t, new Set())
  for (const t of topics) {
    const p = effectiveParent.get(t)
    if (p && topics.has(p)) childrenOf.get(p).add(t)
  }

  // 子树实体集（记忆化；有效 parent 是森林，无环）。
  const subtreeCache = new Map()
  const subtree = (t) => {
    if (subtreeCache.has(t)) return subtreeCache.get(t)
    const set = new Set(members.get(t) ?? [])
    for (const ch of childrenOf.get(t) ?? []) for (const id of subtree(ch)) set.add(id)
    subtreeCache.set(t, set)
    return set
  }

  // 子树断言计数：每条活跃断言记到其端点主题及全部祖先主题上（Set 去重）。
  const claimSets = new Map()
  for (const c of active) {
    for (const id of knownEndpoints(c, entMap)) {
      for (const t of pathOf(topicOf.get(id))) {
        if (!claimSets.has(t)) claimSets.set(t, new Set())
        claimSets.get(t).add(c.id)
      }
    }
  }

  // 序列化：剪掉空子树；兄弟按 topic 名 localeCompare，成员按 id localeCompare。
  const byName = (a, b) => a.localeCompare(b)
  const toNode = (t) => ({
    topic: t,
    entityIds: [...(members.get(t) ?? [])].sort(byName),
    claimCount: (claimSets.get(t) ?? new Set()).size,
    children: [...(childrenOf.get(t) ?? [])]
      .filter((ch) => subtree(ch).size > 0)
      .sort(byName)
      .map(toNode),
  })
  const tree = [...topics]
    .filter((t) => !effectiveParent.get(t) && subtree(t).size > 0)
    .sort(byName)
    .map(toNode)

  // 跨主题软链接：统计每个实体的「出现分支」（本分支 + 跨分支断言带来的分支）。
  const branchOf = (id) => rootOf(topicOf.get(id))
  const appearances = new Map() // entityId -> Map<branch, 断言数>
  const pairClaims = new Map()  // '小id|大id' -> {ids:[], preds:Set}
  const addAppearance = (id, branch) => {
    if (!appearances.has(id)) appearances.set(id, new Map())
    const m = appearances.get(id)
    m.set(branch, (m.get(branch) ?? 0) + 1)
  }
  for (const c of active) {
    const sKnown = typeof c.s === 'string' && entMap[c.s]
    const oKnown = typeof c.o === 'string' && c.o.startsWith('ent_') && entMap[c.o]
    if (!sKnown || !oKnown || c.s === c.o) continue
    const rs = branchOf(c.s)
    const ro = branchOf(c.o)
    if (rs === ro) continue // 同分支断言不产生导航边
    addAppearance(c.s, ro)
    addAppearance(c.o, rs)
    const [a, b] = [c.s, c.o].sort(byName)
    const key = `${a}|${b}`
    if (!pairClaims.has(key)) pairClaims.set(key, { ids: [], preds: new Set() })
    pairClaims.get(key).ids.push(c.id)
    pairClaims.get(key).preds.add(c.p)
  }

  const navEdges = []
  // secondaryParent：实体出现在 ≥2 个分支时，为每个非本分支生成一条软性次级归属。
  for (const id of [...referenced].sort(byName)) {
    const app = appearances.get(id)
    if (!app) continue
    const home = branchOf(id)
    for (const branch of [...app.keys()].sort(byName)) {
      if (branch === home) continue
      navEdges.push({
        from: id,
        to: branch,
        kind: 'secondaryParent',
        reason: `本体主题 ${home}；在主题 ${branch} 下出现于 ${app.get(branch)} 条跨主题断言`,
      })
    }
  }
  // crossTopic：跨分支实体对（按 id 排序去重，多条断言合并进 reason）。
  for (const key of [...pairClaims.keys()].sort(byName)) {
    const [a, b] = key.split('|')
    const rec = pairClaims.get(key)
    navEdges.push({
      from: a,
      to: b,
      kind: 'crossTopic',
      reason: `跨主题断言 ${rec.ids.join(', ')}（${[...rec.preds].sort(byName).join('/')}）；主题 ${branchOf(a)} ↔ ${branchOf(b)}`,
    })
  }
  navEdges.sort((x, y) => byName(x.from, y.from) || byName(x.to, y.to) || byName(x.kind, y.kind))

  // claimsHash 复用版本状态口径（只含活跃断言），供调用方判断导航是否过期。
  // 与读侧共用 navigationClaimsHash，避免两边口径漂移。
  const claimsHash = navigationClaimsHash(active)
  // builtAt 默认取断言最新 asserted_at：不读时钟，保证纯函数「同输入同输出」。
  const latest = active.reduce((m, c) => {
    const at = c.t?.asserted_at
    return typeof at === 'string' && at > m ? at : m
  }, '')
  const builtAt = opts.builtAt ?? (latest || null)

  return { version: NAVIGATION_VERSION, claimsHash, builtAt, tree, navEdges }
}

/** 原子写 .wiki/navigation.json（临时文件 + rename，与 changesets 同套路）。
 *  只写这一个文件；返回落盘路径。 */
export function writeNavigationIndex(vaultRoot, index) {
  const file = navigationPath(vaultRoot)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  try {
    fs.writeFileSync(temporary, JSON.stringify(index, null, 2) + '\n', 'utf8')
    fs.renameSync(temporary, file)
  } finally {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch { /* 保留主异常 */ }
  }
  return file
}

/** 读导航索引：缺失 / JSON 损坏 / 版本或形状不符一律返回 null，绝不抛。 */
export function readNavigationIndex(vaultRoot) {
  try {
    const file = navigationPath(vaultRoot)
    if (!fs.existsSync(file)) return null
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!data || typeof data !== 'object' || Array.isArray(data)) return null
    if (data.version !== NAVIGATION_VERSION) return null
    if (!Array.isArray(data.tree) || !Array.isArray(data.navEdges)) return null
    return data
  } catch {
    return null
  }
}

// 节点结构签名：主题路径 -> 直接成员（排序后拼接）。
// 注意：claimCount 不计入签名——断言数随日常写入自然增长，不算「结构抖动」。
function nodeSignatures(index) {
  const map = new Map()
  const walk = (nodes, prefix) => {
    for (const n of nodes ?? []) {
      if (!n || typeof n.topic !== 'string') continue
      const p = prefix ? `${prefix}/${n.topic}` : n.topic
      map.set(p, [...(n.entityIds ?? [])].sort().join(','))
      walk(n.children, p)
    }
  }
  walk(index?.tree, '')
  return map
}

// 边签名：from|to|kind（reason 含断言 id，随写入变化，不计入抖动）。
function edgeKeys(index) {
  return new Set((index?.navEdges ?? []).map((e) => `${e.from}|${e.to}|${e.kind}`))
}

/** 结构抖动比例：新旧索引的节点/边对称差 ÷ 并集（0–1）。
 *  旧索引缺失（null）返回 null；两边都空返回 0。 */
export function navigationJitter(oldIndex, newIndex) {
  if (!oldIndex) return null
  const a = nodeSignatures(oldIndex)
  const b = nodeSignatures(newIndex)
  let changed = 0
  let union = 0
  for (const k of new Set([...a.keys(), ...b.keys()])) {
    union++
    if (!a.has(k) || !b.has(k) || a.get(k) !== b.get(k)) changed++
  }
  const ea = edgeKeys(oldIndex)
  const eb = edgeKeys(newIndex)
  for (const k of new Set([...ea, ...eb])) {
    union++
    if (!ea.has(k) || !eb.has(k)) changed++
  }
  return union === 0 ? 0 : changed / union
}

/** 重建导航：读真相（活跃断言 + 实体 + 本体）→ 纯函数构建 → 原子落盘。
 *  与旧索引比较结构抖动；超过阈值在索引上标 fallback:true（调用方应退回平面检索）。
 *  全程只写 .wiki/navigation.json，不碰 claims / ontology。
 *  @returns {Promise<{index:object, jitter:number|null, fallback:boolean}>} */
export async function rebuildNavigation(wiki) {
  const previous = readNavigationIndex(wiki.vaultRoot)
  const claims = await wiki.allClaims()
  const index = buildNavigationIndex(claims, wiki.entities(), wiki.readOntology(), {
    builtAt: new Date().toISOString(), // 落盘层才读时钟；build 本身保持纯函数
  })
  const jitter = navigationJitter(previous, index)
  index.fallback = jitter !== null && jitter > NAV_JITTER_THRESHOLD
  writeNavigationIndex(wiki.vaultRoot, index)
  return { index, jitter, fallback: index.fallback }
}

/** 某实体的导航视图：本体主题路径 + 跨主题软链接（供 UI / 检索用，只读）。
 *  @returns {{entityId:string, found:boolean, homePath:string[]|null,
 *            paths:string[][], links:Array<{from,to,kind,reason}>}}
 *  homePath 是根→叶的本体主题路径；paths 追加 secondaryParent 指向的分支根路径。 */
export function navigationForEntity(index, entityId) {
  const empty = { entityId, found: false, homePath: null, paths: [], links: [] }
  if (!index || !entityId) return empty
  let homePath = null
  const walk = (nodes, prefix) => {
    for (const n of nodes ?? []) {
      const p = [...prefix, n.topic]
      if ((n.entityIds ?? []).includes(entityId)) { homePath = p; return true }
      if (walk(n.children, p)) return true
    }
    return false
  }
  walk(index.tree, [])
  const links = (index.navEdges ?? []).filter((e) => e.from === entityId || e.to === entityId)
  if (!homePath) return { ...empty, links }
  const secondary = links
    .filter((e) => e.kind === 'secondaryParent' && e.from === entityId)
    .map((e) => [e.to])
    .sort((a, b) => a[0].localeCompare(b[0]))
  return { entityId, found: true, homePath, paths: [homePath, ...secondary], links }
}