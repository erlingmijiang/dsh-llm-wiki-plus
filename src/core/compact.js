// 压缩归档：提案 → 人工审阅 → 执行（机制层，不做工具注册）。
// 原则与实体清理（entity-cleanup.js）一致：
//   1. 断言即真相：扫描只产提案，绝不直接改库；人工在审阅队列接受后才执行。
//   2. 不物理删除：断言归档 = 同 id 追加一条 visibility:'archived' 的新记录（append-only），
//      status（认识论维度）保持不动；实体休眠 = 追加 dormant/archived 标记（参考 retireEntity）。
//   3. 三态分离（time.js）：status / freshness / visibility 互不串写；
//      superseded/refuted/retired 默认 visibility=history，压缩把它们显式转 archived。
//   4. 每次真实执行都 recordChangeset（claimOps + state.claimsHash），可审计；
//      零写入的重复执行不落新 changeset，保证幂等。

import { getVaultState } from './vault-state.js'
import { deriveVisibility, parseTime, CLAIM_VISIBILITY } from './time.js'
import { enqueue, readQueue, REVIEW_KINDS, REVIEW_SEVERITY } from './review-queue.js'
import { recordChangeset } from './changesets.js'
import { claimsVersionHash } from './version-state.js'

/** 压缩提案的五个类别。 */
export const COMPACT_KINDS = Object.freeze({
  ARCHIVE_CLAIMS: 'archive_claims',     // 历史断言批量归档（按实体分组）
  DORMANT_ENTITY: 'dormant_entity',     // 休眠实体：无 active 断言且无活入链
  SUPERSEDE_CHAIN: 'supersede_chain',   // 取代链折叠展示（只动 visibility，不删链）
  DUPLICATE_ACTIVE: 'duplicate_active', // 重复 active：违反写入纪律，只报告不自动合并
  MERGE_DUPLICATES: 'merge_duplicates', // 重复 active 合并：保留最早一条 + 合并证据，其余归档（人工接受后执行）
})

/** 审阅队列 payload.op 的统一标识；reviewAccept 分支据此路由到 applyCompactProposal。 */
export const COMPACT_OP = 'compact'

// active = 认识论上仍被相信的状态；历史态默认可见性为 history（见 deriveVisibility）。
const ACTIVE_STATUSES = Object.freeze(['asserted', 'contested'])
const HISTORICAL_STATUSES = Object.freeze(['superseded', 'refuted', 'retired'])

/** 入队去重键：compactKind + 排序后的 targetIds（与提案生成顺序无关）。 */
function compactKey(compactKind, targetIds) {
  return `${compactKind}::${[...(targetIds ?? [])].sort().join('|')}`
}

/** 合并重复断言时「保留哪条」：最早成立（asserted_at）优先，同一时间取 id 最小者。 */
function byKeepPriority(a, b) {
  const ta = String(a?.t?.asserted_at ?? '')
  const tb = String(b?.t?.asserted_at ?? '')
  if (ta !== tb) return ta < tb ? -1 : 1
  return String(a?.id ?? '').localeCompare(String(b?.id ?? ''))
}

/** 证据去重：同 src/hash/version_hash/locator/quote 视为同一条证据。 */
function dedupeEvidence(list) {
  const seen = new Set()
  const out = []
  for (const ev of list ?? []) {
    if (!ev || typeof ev !== 'object') continue
    const key = JSON.stringify([ev.src ?? null, ev.hash ?? null, ev.version_hash ?? null, ev.locator ?? ev.loc ?? null, ev.quote ?? null])
    if (seen.has(key)) continue
    seen.add(key)
    out.push(ev)
  }
  return out
}

/** 提案标题（审阅卡片用）。 */
function titleFor(proposal) {
  const stats = proposal.stats ?? {}
  switch (proposal.kind) {
    case COMPACT_KINDS.ARCHIVE_CLAIMS:
      return `压缩归档：${stats.canonical ?? stats.entityId} 的历史断言 ${stats.total} 条`
    case COMPACT_KINDS.DORMANT_ENTITY:
      return `压缩归档：休眠实体 ${stats.canonical ?? proposal.targetIds[0]}`
    case COMPACT_KINDS.SUPERSEDE_CHAIN:
      return `压缩归档：折叠取代链 ${stats.headId}（长度 ${stats.length}）`
    case COMPACT_KINDS.DUPLICATE_ACTIVE:
      return `写入纪律：重复 active 断言 ${stats.s} ${stats.p} ×${stats.count}`
    case COMPACT_KINDS.MERGE_DUPLICATES:
      return `合并重复断言：${stats.s} ${stats.p}（${stats.count} 条 → 1 条）`
    default:
      return `压缩归档：${proposal.kind}`
  }
}

/** 严重度：重复 active（含合并提案）属约束违规，其余是维护建议。 */
function severityFor(kind) {
  return kind === COMPACT_KINDS.DUPLICATE_ACTIVE || kind === COMPACT_KINDS.MERGE_DUPLICATES
    ? REVIEW_SEVERITY.CONSTRAINT
    : REVIEW_SEVERITY.SUGGESTION
}

/**
 * 扫描全库产出压缩提案（只读，零写入）。
 * @param wiki Wiki 实例（lib.js）
 * @param opts.now 扫描时点（Date/ISO/毫秒），只用于 stats.scannedAt，不影响分类
 * @returns Promise<Array<{kind, targetIds, reason, stats, suggestedAction}>>
 *   suggestedAction：'archive' | 'mark_dormant' | 'collapse' | 'report_only'
 */
export async function buildCompactProposals(wiki, { now = new Date() } = {}) {
  const nowMs = parseTime(now)
  const scannedAt = new Date(nowMs === null ? Date.now() : nowMs).toISOString()
  const claims = await wiki.allClaims()
  const entities = wiki.entities()
  const byId = new Map(claims.map((c) => [c.id, c]))
  const proposals = []

  // a) archive_claims：历史态且尚未显式 archived 的断言，按主语实体分组批量归档。
  const archiveGroups = new Map()
  for (const c of claims) {
    if (!HISTORICAL_STATUSES.includes(c.status)) continue
    if (deriveVisibility(c) === CLAIM_VISIBILITY.ARCHIVED) continue
    if (!archiveGroups.has(c.s)) archiveGroups.set(c.s, [])
    archiveGroups.get(c.s).push(c)
  }
  for (const entityId of [...archiveGroups.keys()].sort()) {
    const group = archiveGroups.get(entityId)
    const byStatus = {}
    for (const c of group) byStatus[c.status] = (byStatus[c.status] ?? 0) + 1
    proposals.push({
      kind: COMPACT_KINDS.ARCHIVE_CLAIMS,
      targetIds: group.map((c) => c.id).sort(),
      reason: `实体 ${entities[entityId]?.canonical ?? entityId} 有 ${group.length} 条历史断言（superseded/refuted/retired）仍占 history 展示位，建议显式归档（status 不动，只设 visibility=archived）`,
      stats: { entityId, canonical: entities[entityId]?.canonical ?? null, total: group.length, byStatus, scannedAt },
      suggestedAction: 'archive',
    })
  }

  // b) dormant_entity：无 active 断言（asserted/contested）且无活入链的实体。
  //    入链只统计 active 断言的 o 引用（历史断言的引用不构成活依赖，否则实体永远无法休眠）；
  //    已 retired / archived / dormant 的实体不再重复提案。
  const activeClaims = claims.filter((c) => ACTIVE_STATUSES.includes(c.status))
  for (const entityId of Object.keys(entities).sort()) {
    const e = entities[entityId]
    if (e.retired || e.archived || e.dormant) continue
    const asSubject = activeClaims.some((c) => c.s === entityId)
    if (asSubject) continue
    const inlinks = activeClaims.filter((c) => c.o === entityId && c.s !== entityId).length
    if (inlinks > 0) continue
    const involved = claims.filter((c) => c.s === entityId || c.o === entityId).length
    proposals.push({
      kind: COMPACT_KINDS.DORMANT_ENTITY,
      targetIds: [entityId],
      reason: `实体 ${e.canonical} 无 active 断言且无活入链，建议标记 dormant→archived（不删除，可随时恢复）`,
      stats: { entityId, canonical: e.canonical, activeClaims: 0, inlinks: 0, involvedClaims: involved, scannedAt },
      suggestedAction: 'mark_dormant',
    })
  }

  // c) supersede_chain：长度≥2（按链上断言条数计）的取代链，建议折叠展示。
  //    链头 = 未被任何断言取代、且自身 supersedes 非空的断言；沿 supersedes 走到链尾。
  //    只影响 visibility，不删链、不改 supersedes 关系。
  const supersededIds = new Set()
  for (const c of claims) for (const oldId of c.supersedes ?? []) supersededIds.add(oldId)
  const chainSeen = new Set()
  const chains = []
  for (const head of claims) {
    if (!(head.supersedes ?? []).length) continue
    if (supersededIds.has(head.id)) continue // 不是链头
    // DFS 枚举每条极大路径；分叉（一条取代多条）按分支各成一链；visited 防环。
    const walk = (node, pathIds, visited) => {
      const olds = (node.supersedes ?? []).filter((id) => byId.has(id) && !visited.has(id))
      if (!olds.length) {
        if (pathIds.length >= 2) {
          const sig = pathIds.join('>')
          if (!chainSeen.has(sig)) { chainSeen.add(sig); chains.push([...pathIds]) }
        }
        return
      }
      for (const oldId of olds) {
        visited.add(oldId)
        walk(byId.get(oldId), [...pathIds, oldId], visited)
        visited.delete(oldId)
      }
    }
    walk(head, [head.id], new Set([head.id]))
  }
  chains.sort((a, b) => a[0].localeCompare(b[0]))
  for (const chain of chains) {
    const historicalCount = chain.filter((id) => HISTORICAL_STATUSES.includes(byId.get(id)?.status)).length
    proposals.push({
      kind: COMPACT_KINDS.SUPERSEDE_CHAIN,
      targetIds: chain, // 新 → 旧
      reason: `取代链 ${chain[0]} 长度 ${chain.length}，建议折叠展示：历史成员归档，链头保留可见（不删链）`,
      stats: { length: chain.length, headId: chain[0], historicalCount, scannedAt },
      suggestedAction: 'collapse',
    })
  }

  // d) duplicate_active：同 (s,p,o,q) 多条 active，违反写入纪律。只报告，不建议自动合并。
  const dupGroups = new Map()
  for (const c of activeClaims) {
    const key = JSON.stringify([c.s, c.p, c.o, c.q ?? null])
    if (!dupGroups.has(key)) dupGroups.set(key, [])
    dupGroups.get(key).push(c)
  }
  const dupKeys = [...dupGroups.keys()].filter((k) => dupGroups.get(k).length >= 2).sort()
  for (const key of dupKeys) {
    const group = dupGroups.get(key)
    const [s, p, o, q] = JSON.parse(key)
    const ordered = [...group].sort(byKeepPriority)
    const keepId = ordered[0].id
    proposals.push({
      kind: COMPACT_KINDS.DUPLICATE_ACTIVE,
      targetIds: group.map((c) => c.id).sort(),
      reason: `同 (s,p,o,q) 存在 ${group.length} 条 active 断言，违反写入纪律；请人工裁决保留哪条，压缩不自动合并`,
      stats: { s, p, o, q, count: group.length, keepId, scannedAt },
      suggestedAction: 'report_only',
    })
    // 合并提案：保留最早成立的一条，证据合并、置信度取高，其余归档；仍需人工接受。
    proposals.push({
      kind: COMPACT_KINDS.MERGE_DUPLICATES,
      targetIds: ordered.map((c) => c.id),
      reason: `同 (s,p,o,q) 有 ${group.length} 条 active 断言；建议保留最早一条 ${keepId}（证据合并、置信度取高），其余 ${group.length - 1} 条转 archived`,
      stats: {
        s, p, o, q,
        count: group.length,
        keepId,
        keepReason: '最早 asserted_at，同一时间取 id 最小者',
        evidences: group.reduce((n, c) => n + (c.ev ?? []).length, 0),
        scannedAt,
      },
      suggestedAction: 'merge_duplicates',
    })
  }

  return proposals
}

/**
 * 把压缩提案批量转入审阅队列（只排队，不改库）。
 * kind 复用 REVIEW_KINDS.MERGE_PROPOSAL（实体/断言维护类），payload.op='compact' 区分。
 * 去重：按 compactKind+targetIds 对照队列中全部既有 compact 提案（含已接受/驳回/延后），
 *       避免重复入队、也避免把已被人驳回的同一提案再次塞回去。
 * @returns Promise<{queued, skipped, ids}>
 */
export async function enqueueCompactProposals(wiki, proposals) {
  const existing = await readQueue(wiki.vaultRoot)
  const seen = new Set(
    existing
      .filter((r) => r?.payload?.op === COMPACT_OP)
      .map((r) => compactKey(r.payload.compactKind, r.payload.targetIds)),
  )
  const ids = []
  let skipped = 0
  for (const p of proposals ?? []) {
    if (!p?.kind || !Array.isArray(p.targetIds)) continue
    const key = compactKey(p.kind, p.targetIds)
    if (seen.has(key)) { skipped++; continue }
    seen.add(key)
    const payload = {
      op: COMPACT_OP,
      compactKind: p.kind,
      targetIds: [...p.targetIds],
      reason: p.reason,
      stats: p.stats ?? {},
      suggestedAction: p.suggestedAction,
    }
    const rec = enqueue(wiki.vaultRoot, {
      kind: REVIEW_KINDS.MERGE_PROPOSAL,
      severity: severityFor(p.kind),
      title: titleFor(p),
      reason: p.reason,
      payload,
    })
    ids.push(rec.id)
  }
  return { queued: ids.length, skipped, ids }
}

/** 在分片里找每个目标 id 的最新原始记录及其所在文件（单趟扫描）。 */
async function locateLatestRecords(vaultRoot, targetIds) {
  const state = getVaultState(vaultRoot)
  await state.ensureClaimsLoaded()
  const wanted = new Set(targetIds)
  const latest = new Map() // id -> { file, rec }
  for (const id of wanted) {
    const rec = state.getClaim(id)
    if (rec) latest.set(id, { file: state.getShardFile(id), rec })
  }
  return latest
}

/**
 * 执行断言归档（archive_claims / supersede_chain 共用）。
 * 追加同 id 新记录：visibility='archived'，status 与其余字段原样保留；
 * asserted_at 推进到当前时刻（与 markRetired 相同），保证 allClaims 取到新记录。
 * active 断言一律跳过——压缩永不把仍被相信的断言藏起来。
 */
async function applyArchive(wiki, payload, actor, compactKind) {
  const targetIds = [...new Set(payload.targetIds ?? [])]
  const latest = await locateLatestRecords(wiki.vaultRoot, targetIds)
  const nowIso = new Date().toISOString()
  const reason = payload.reason ?? '压缩归档'
  const claimOps = []
  const skippedClaims = []
  const missing = []
  const state = getVaultState(wiki.vaultRoot)
  await state.ensureClaimsLoaded()
  for (const id of targetIds) {
    const found = latest.get(id)
    if (!found) { missing.push(id); continue }
    const rec = found.rec
    if (!HISTORICAL_STATUSES.includes(rec.status)) {
      skippedClaims.push({ id, reason: `status=${rec.status} 非历史态，保持可见` })
      continue
    }
    if (rec.visibility === CLAIM_VISIBILITY.ARCHIVED) {
      skippedClaims.push({ id, reason: '已是 archived（幂等跳过）' })
      continue
    }
    const updated = {
      ...rec,
      visibility: CLAIM_VISIBILITY.ARCHIVED,
      archived_at: nowIso,
      archived_reason: reason,
      t: { ...rec.t, asserted_at: nowIso },
    }
    state.writeClaim(updated, { file: found.file })
    claimOps.push({ op: 'archive', targetId: id, status: rec.status, fromVisibility: deriveVisibility(rec) })
  }
  const summary = {
    compactKind,
    actor,
    archivedClaims: claimOps.length,
    archivedEntities: 0,
    skippedClaims,
    skippedEntities: [],
    missing,
    noop: false,
    idempotent: claimOps.length === 0,
    changesetId: null,
    seq: null,
  }
  if (!claimOps.length) return summary // 零写入：不落新 changeset，重复执行幂等
  const changeset = recordChangeset(wiki.vaultRoot, {
    actor,
    intent: `压缩归档执行：${compactKind}`,
    status: 'applied',
    claimOps,
    result: { archivedClaims: claimOps.length, skippedClaims, missing },
    state: {
      claimsHash: claimsVersionHash(state.allClaims()),
      ontologyVersion: wiki.readOntology()?.version ?? null,
    },
  })
  summary.changesetId = changeset.id
  summary.seq = changeset.seq
  return summary
}

/**
 * 执行实体休眠标记（dormant_entity）。
 * 参考 retireEntity 的存储模式：entities.jsonl 内原位加标记，不删除任何记录。
 * 执行前重算守卫：若实体此刻已有 active 断言或活入链（提案后盘面漂移），跳过不动。
 */
async function applyDormant(wiki, payload, actor) {
  const targetIds = [...new Set(payload.targetIds ?? [])]
  const claims = await wiki.allClaims()
  const activeClaims = claims.filter((c) => ACTIVE_STATUSES.includes(c.status))
  const nowIso = new Date().toISOString()
  const reason = payload.reason ?? '压缩归档：休眠实体'
  const entityOps = []
  const skippedEntities = []
  const missing = []
  let changed = false
  const entities = wiki.entities()
  const pendingEntities = []
  for (const id of targetIds) {
    const e = entities[id]
    if (!e) { missing.push(id); continue }
    if (e.archived || e.dormant || e.retired) {
      skippedEntities.push({ id, reason: '已有 archived/dormant/retired 标记（幂等跳过）' })
      continue
    }
    if (activeClaims.some((c) => c.s === id)) {
      skippedEntities.push({ id, reason: '执行时已有 active 断言，盘面漂移，跳过' })
      continue
    }
    if (activeClaims.some((c) => c.o === id && c.s !== id)) {
      skippedEntities.push({ id, reason: '执行时已有活入链，盘面漂移，跳过' })
      continue
    }
    pendingEntities.push({ ...e, dormant: true, archived: true, archived_at: nowIso, archived_reason: reason })
    entityOps.push({ op: 'mark_dormant', targetId: id, canonical: e.canonical })
    changed = true
  }
  const summary = {
    compactKind: COMPACT_KINDS.DORMANT_ENTITY,
    actor,
    archivedClaims: 0,
    archivedEntities: entityOps.length,
    skippedClaims: [],
    skippedEntities,
    missing,
    noop: false,
    idempotent: !changed,
    changesetId: null,
    seq: null,
  }
  if (!changed) return summary
  for (const entity of pendingEntities) wiki.upsertEntity(entity, { skipUniqueness: true })
  const changeset = recordChangeset(wiki.vaultRoot, {
    actor,
    intent: '压缩归档执行：dormant_entity',
    status: 'applied',
    claimOps: [],
    entityOps, // 审计附加字段：changesets.js 原样持久化，不参与文本撤销
    result: { archivedEntities: entityOps.length, skippedEntities, missing },
    state: {
      claimsHash: claimsVersionHash(await wiki.allClaims()),
      ontologyVersion: wiki.readOntology()?.version ?? null,
    },
  })
  summary.changesetId = changeset.id
  summary.seq = changeset.seq
  return summary
}

/**
 * 执行重复 active 断言合并（merge_duplicates）。
 * 只应由人工接受触发：保留最早一条（证据合并、置信度取高），其余转 archived。
 * 内容字段（s/p/o/q）不改写；重复执行幂等；有写入才落 changeset。
 */
async function applyMergeDuplicates(wiki, payload, actor) {
  const targetIds = [...new Set(payload.targetIds ?? [])]
  const state = getVaultState(wiki.vaultRoot)
  await state.ensureClaimsLoaded()
  const latest = await locateLatestRecords(wiki.vaultRoot, targetIds)
  const nowIso = new Date().toISOString()
  const reason = payload.reason ?? '合并重复断言'
  const records = []
  const missing = []
  const skippedClaims = []
  for (const id of targetIds) {
    const found = latest.get(id)
    if (!found) { missing.push(id); continue }
    records.push({ id, file: found.file, rec: found.rec })
  }
  const active = records.filter(({ rec }) => ACTIVE_STATUSES.includes(rec.status))
  const summaryBase = {
    compactKind: COMPACT_KINDS.MERGE_DUPLICATES,
    actor,
    archivedClaims: 0,
    mergedClaims: 0,
    keepId: null,
    archivedEntities: 0,
    skippedClaims,
    skippedEntities: [],
    missing,
    noop: false,
    idempotent: true,
    changesetId: null,
    seq: null,
  }
  if (active.length < 2) {
    for (const { id, rec } of records) {
      skippedClaims.push({ id, reason: `${rec.status} 非 active 或数量不足（幂等跳过）` })
    }
    return { ...summaryBase, noop: true }
  }
  const keyOf = (rec) => JSON.stringify([rec.s, rec.p, rec.o, rec.q ?? null])
  const key = keyOf(active[0].rec)
  if (active.some(({ rec }) => keyOf(rec) !== key)) {
    throw new Error('合并目标不是同一 (s,p,o,q) 的重复断言')
  }
  const ordered = [...active].sort((a, b) => byKeepPriority(a.rec, b.rec))
  const keep = ordered[0]
  const mergedEv = dedupeEvidence(ordered.flatMap(({ rec }) => rec.ev ?? []))
  const mergedConf = Math.max(...ordered.map(({ rec }) => Number(rec.conf ?? 0)))
  const claimOps = []
  const keepChanged = mergedEv.length !== (keep.rec.ev ?? []).length || mergedConf !== keep.rec.conf
  if (keepChanged) {
    state.writeClaim({
      ...keep.rec,
      ev: mergedEv,
      conf: mergedConf,
      t: { ...keep.rec.t, asserted_at: nowIso },
    }, { file: keep.file })
    claimOps.push({
      op: 'merge_keep',
      targetId: keep.id,
      evidenceBefore: (keep.rec.ev ?? []).length,
      evidenceAfter: mergedEv.length,
      confBefore: keep.rec.conf ?? null,
      confAfter: mergedConf,
    })
  }
  let archived = 0
  for (const { id, file, rec } of ordered.slice(1)) {
    if (deriveVisibility(rec) === CLAIM_VISIBILITY.ARCHIVED || !ACTIVE_STATUSES.includes(rec.status)) {
      skippedClaims.push({ id, reason: '已归档或状态变化（幂等跳过）' })
      continue
    }
    state.writeClaim({
      ...rec,
      visibility: CLAIM_VISIBILITY.ARCHIVED,
      archived_at: nowIso,
      archived_reason: reason,
      t: { ...rec.t, asserted_at: nowIso },
    }, { file })
    archived++
    claimOps.push({ op: 'merge_archive', targetId: id, keepId: keep.id })
  }
  const summary = {
    ...summaryBase,
    archivedClaims: archived,
    mergedClaims: keepChanged ? 1 : 0,
    keepId: keep.id,
    idempotent: claimOps.length === 0,
  }
  if (!claimOps.length) return { ...summary, noop: true }
  const changeset = recordChangeset(wiki.vaultRoot, {
    actor,
    intent: '压缩归档执行：merge_duplicates',
    status: 'applied',
    claimOps,
    result: { keepId: keep.id, mergedClaims: summary.mergedClaims, archivedClaims: archived, skippedClaims, missing },
    state: {
      claimsHash: claimsVersionHash(await wiki.allClaims()),
      ontologyVersion: wiki.readOntology()?.version ?? null,
    },
  })
  summary.changesetId = changeset.id
  summary.seq = changeset.seq
  return summary
}

/**
 * 人工批准压缩提案后执行（只应由 reviewAccept 分支调用；Agent 不得直接调用）。
 * @param wiki Wiki 实例
 * @param payload 审阅项 payload：{ op:'compact', compactKind, targetIds, reason, stats, suggestedAction }
 * @param opts.actor 审计.actor，默认 'human:review'
 * @returns Promise<执行摘要>（见 applyArchive/applyDormant 的 summary 形状）
 *
 * 行为约定：
 *   - archive_claims / supersede_chain：历史断言追加 visibility='archived'（status 不动）；
 *   - dormant_entity：实体加 dormant/archived 标记（不删除）；
 *   - duplicate_active：只报告不执行，返回 noop=true，零写入；
 *   - 有真实写入才 recordChangeset；重复执行零写入、不落新 changeset（幂等）。
 */
export async function applyCompactProposal(wiki, payload, { actor = 'human:review' } = {}) {
  if (!payload || typeof payload !== 'object' || payload.op !== COMPACT_OP) {
    throw new Error('压缩执行需要 payload.op=compact 的审阅提案')
  }
  const compactKind = payload.compactKind
  if (!Object.values(COMPACT_KINDS).includes(compactKind)) {
    throw new Error(`未知压缩类别：${compactKind}`)
  }
  if (compactKind === COMPACT_KINDS.DUPLICATE_ACTIVE) {
    // 写入纪律违规只能人工裁决保留哪条；压缩机制不做任何自动合并/归档。
    return {
      compactKind,
      actor,
      archivedClaims: 0,
      archivedEntities: 0,
      skippedClaims: (payload.targetIds ?? []).map((id) => ({ id, reason: '只报告提案，需人工裁决' })),
      skippedEntities: [],
      missing: [],
      noop: true,
      idempotent: true,
      changesetId: null,
      seq: null,
    }
  }
  if (compactKind === COMPACT_KINDS.DORMANT_ENTITY) {
    return applyDormant(wiki, payload, actor)
  }
  if (compactKind === COMPACT_KINDS.MERGE_DUPLICATES) {
    return applyMergeDuplicates(wiki, payload, actor)
  }
  return applyArchive(wiki, payload, actor, compactKind)
}
