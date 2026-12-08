// 无效实体清理维护机制（Agent 参与，人工审批，非自动删）。
// 流程：Agent 调 diagnose → 得到伪实体/重复实体候选 → 调 proposeCleanup 批量进审阅队列
//       → 人在 Studio「管理」页接受 → reviewAccept 才真正 retireEntity / mergeEntities。
// 任何一步都不物理删除记录；实体退休是追加 retired 标记，断言退休是追加状态。

import { enqueue, REVIEW_KINDS, REVIEW_SEVERITY } from './review-queue.js'
import { scanNoiseEntities } from './entity-noise.js'
import { normalizeEntityKey } from './relation-rules.js'

/** 诊断：伪实体（数字/日期/数量）+ 同物多名候选（归一化重名，供合并）。 */
export function diagnoseEntities(wiki) {
  const noise = scanNoiseEntities(wiki)
  const entities = Object.values(wiki.entities()).filter((e) => !e.retired)
  const byNorm = new Map()
  for (const e of entities) {
    const norm = normalizeEntityKey(e.canonical)
    if (!norm) continue
    if (!byNorm.has(norm)) byNorm.set(norm, [])
    byNorm.get(norm).push(e)
  }
  const duplicates = []
  for (const list of byNorm.values()) {
    if (list.length < 2) continue
    duplicates.push({
      canonical: list[0].canonical,
      ids: list.map((e) => e.id),
      types: list.map((e) => e.type),
      suggestion: '同物多名：保留一个为目标实体，其余合并（aliases 并入、断言重指向、源退休）',
      action: 'merge',
    })
  }
  return {
    noise,
    duplicates: { suspects: duplicates, total: duplicates.length },
    total: noise.total + duplicates.length,
  }
}

/**
 * 把诊断结果批量转为审阅提案（不进库、不改任何实体，只排队）。
 * @param wiki Wiki 实例
 * @param opts.noise    是否纳入伪实体退休提案（默认 true）
 * @param opts.duplicates 是否纳入合并提案（默认 true）
 * @param opts.limit    本次最多入队条数（默认 50，防积压）
 * @param opts.mergeTargets 合并提案的显式目标映射 {sourceId: targetId}；不给则取同组第一个为目标
 * @returns 入队统计与提案 id 列表
 */
export async function proposeCleanup(wiki, { noise = true, duplicates = true, limit = 50, mergeTargets = {} } = {}) {
  const diag = diagnoseEntities(wiki)
  const queued = []
  const ids = []
  const vaultRoot = wiki.vaultRoot
  const push = (item) => {
    if (queued.length >= limit) return
    const rec = enqueue(vaultRoot, item)
    queued.push(rec)
    ids.push(rec.id)
  }

  if (noise) {
    for (const s of diag.noise.suspects) {
      push({
        kind: REVIEW_KINDS.MERGE_PROPOSAL, // 复用实体维护类；payload.op 区分退休/合并
        severity: REVIEW_SEVERITY.DUPLICATE,
        title: `退休伪实体：${s.canonical}`,
        reason: s.reason + '。' + s.suggestion,
        payload: { op: 'retire_entity', entityId: s.id, canonical: s.canonical, reason: s.reason },
      })
    }
  }
  if (duplicates) {
    for (const d of diag.duplicates.suspects) {
      const target = mergeTargets[d.ids[0]] ?? d.ids[0]
      for (const sourceId of d.ids) {
        if (sourceId === target) continue
        push({
          kind: REVIEW_KINDS.MERGE_PROPOSAL,
          severity: REVIEW_SEVERITY.DUPLICATE,
          title: `合并同物多名：${d.canonical}（${sourceId} → ${target}）`,
          reason: d.suggestion,
          payload: { op: 'merge_entities', sourceId, targetId: target, canonical: d.canonical },
        })
      }
    }
  }
  return {
    queued: queued.length,
    ids,
    noiseCandidates: diag.noise.total,
    duplicateCandidates: diag.duplicates.total,
    note: '提案已入审阅队列，需在 Studio「管理」页逐条接受后才生效；Agent 不会自动清理。',
  }
}
