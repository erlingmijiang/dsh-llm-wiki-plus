// 审阅队列：限流 + 严重度排序 + 接受/驳回/延后。
// 存储：.wiki/review/queue.jsonl（append-only）。
// 原则：队列积压超阈值时停止产出新提案，先消化。

import fs from 'node:fs'
import path from 'node:path'
import { ulid } from './ulid.js'
import { vaultPaths, appendJsonl, readJsonl } from './store.js'

export const REVIEW_KINDS = Object.freeze({
  ONTOLOGY_PROPOSAL: 'ontology_proposal', // 本体提案
  MERGE_PROPOSAL: 'merge_proposal',       // 合并提案
  CONFLICT: 'conflict',                   // 冲突
  CLAIM_UPDATE: 'claim_update',           // 断言更新（人改页面回填）
  GAP: 'gap',                             // 缺口
  UNTRACKED: 'untracked',                 // 未纳管内容
})

export const REVIEW_SEVERITY = Object.freeze({
  CONSTRAINT: 100,  // 约束违规
  CONFLICT: 80,     // 冲突
  DUPLICATE: 60,    // 重复
  GAP: 40,          // 缺口
  SUGGESTION: 20,   // 建议
})

export const REVIEW_STATUS = Object.freeze({
  PENDING: 'pending',
  ACCEPTED: 'accepted',
  REJECTED: 'rejected',
  DEFERRED: 'deferred',
})

const QUEUE_FILE = '.wiki/review/queue.jsonl'
const DEFAULT_LIMIT = 10 // 每次会话最多 N 条

function queuePath(vaultRoot) {
  return path.join(vaultRoot, QUEUE_FILE)
}

/** 追加一条审阅项。 */
export function enqueue(vaultRoot, item) {
  const rec = {
    id: `rev_${ulid().toLowerCase()}`,
    status: REVIEW_STATUS.PENDING,
    createdAt: new Date().toISOString(),
    ...item,
  }
  if (!rec.kind) throw new Error('审阅项必须有 kind')
  if (!rec.severity) rec.severity = REVIEW_SEVERITY.SUGGESTION
  if (!rec.title) rec.title = '(无标题)'
  appendJsonl(queuePath(vaultRoot), rec)
  return rec
}

/** 读全部审阅项（最新状态）。
 *  存储模型：enqueue 写一条完整记录（含 kind/title/payload/createdAt）；
 *  之后每次状态变更（accept/reject/defer/resume）只追加一条 {id,status,reason,updatedAt}。
 *  因此必须「以最早完整记录为基底，按时间合并后续状态」，不能简单取 createdAt 最大者——
 *  否则状态更新会被原始记录覆盖，表现为「点了没反应、历史丢失、延后消失」。 */
export async function readQueue(vaultRoot) {
  const p = queuePath(vaultRoot)
  if (!fs.existsSync(p)) return []
  const all = []
  await readJsonl(p, (rec) => all.push(rec))
  const byId = new Map()
  for (const r of all) {
    if (!r?.id) continue
    const prev = byId.get(r.id)
    if (!prev) { byId.set(r.id, { ...r }); continue }
    // 合并：保留基底的 kind/title/payload/createdAt，用新记录覆盖 status/reason/updatedAt
    const merged = { ...prev, ...r }
    if (!r.kind && prev.kind) merged.kind = prev.kind
    if (!r.title && prev.title) merged.title = prev.title
    if (!r.payload && prev.payload) merged.payload = prev.payload
    if (!r.createdAt && prev.createdAt) merged.createdAt = prev.createdAt
    // updatedAt 取两者较大者
    const times = [prev.updatedAt, r.updatedAt, prev.createdAt, r.createdAt].filter(Boolean).sort()
    merged.updatedAt = times[times.length - 1]
    byId.set(r.id, merged)
  }
  return [...byId.values()]
}

/** 按严重度排序取 pending 项，限流。 */
export async function pendingItems(vaultRoot, { limit = DEFAULT_LIMIT, kinds = null } = {}) {
  const all = await readQueue(vaultRoot)
  return all
    .filter((r) => r.status === REVIEW_STATUS.PENDING)
    .filter((r) => !kinds || kinds.includes(r.kind))
    .sort((a, b) => b.severity - a.severity || String(a.createdAt).localeCompare(String(b.createdAt)))
    .slice(0, limit)
}

/** 取一条审阅项的最新状态。 */
export async function getItem(vaultRoot, id) {
  const all = await readQueue(vaultRoot)
  return all.find((r) => r.id === id) ?? null
}

/** 全量审阅项（含各状态），供 UI 分「待处理/已延后/已处理」与历史日志。 */
export async function allItems(vaultRoot) {
  const all = await readQueue(vaultRoot)
  const rank = { pending: 0, deferred: 1, accepted: 2, rejected: 3 }
  return all.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9) || String(b.createdAt).localeCompare(String(a.createdAt)))
}

/** 恢复一条已延后项回到待处理。 */
export async function resumeItem(vaultRoot, id, note = null) {
  return updateStatus(vaultRoot, id, REVIEW_STATUS.PENDING, note ?? '从延后恢复')
}

/**
 * 管理页分页：按状态分组后切片（只读，不含 AI 解读）。
 * @param {string} tab pending | deferred | resolved
 * @returns Promise<{tab,offset,limit,total,hasMore,counts,items}>
 */
export async function pageReviewItems(vaultRoot, tab = 'pending', { offset = 0, limit = 10 } = {}) {
  const safeTab = ['pending', 'deferred', 'resolved'].includes(tab) ? tab : 'pending'
  const safeLimit = Math.max(1, Math.min(50, Number(limit) || 10))
  const safeOffset = Math.max(0, Number(offset) || 0)
  const items = await allItems(vaultRoot)
  const groups = { pending: [], deferred: [], resolved: [] }
  for (const item of items) {
    if (item.status === REVIEW_STATUS.PENDING) groups.pending.push(item)
    else if (item.status === REVIEW_STATUS.DEFERRED) groups.deferred.push(item)
    else if (item.status === REVIEW_STATUS.ACCEPTED || item.status === REVIEW_STATUS.REJECTED) groups.resolved.push(item)
  }
  const total = groups[safeTab].length
  const slice = groups[safeTab].slice(safeOffset, safeOffset + safeLimit)
  return {
    tab: safeTab,
    offset: safeOffset,
    limit: safeLimit,
    total,
    hasMore: safeOffset + slice.length < total,
    counts: { pending: groups.pending.length, deferred: groups.deferred.length, resolved: groups.resolved.length },
    items: slice,
  }
}

/** 积压数（pending 总数）。 */
export async function backlogCount(vaultRoot) {
  const all = await readQueue(vaultRoot)
  return all.filter((r) => r.status === REVIEW_STATUS.PENDING).length
}

/** 是否应停止产出新提案（积压超阈值）。 */
export async function shouldThrottle(vaultRoot, threshold = 50) {
  const n = await backlogCount(vaultRoot)
  return n >= threshold
}

/** 更新审阅项状态（追加一条记录）。 */
export function updateStatus(vaultRoot, id, status, reason = null) {
  const rec = {
    id,
    status,
    reason,
    updatedAt: new Date().toISOString(),
  }
  appendJsonl(queuePath(vaultRoot), rec)
  return rec
}

/** 接受一条：标 accepted，可选执行 action。 */
export async function accept(vaultRoot, id, note = null) {
  return updateStatus(vaultRoot, id, REVIEW_STATUS.ACCEPTED, note)
}

/** 驳回：原因可选（V0.12.1 起）；未填时写默认说明，保留审计链。 */
export async function reject(vaultRoot, id, reason) {
  const note = typeof reason === 'string' && reason.trim() ? reason.trim() : '人工驳回（未填原因）'
  return updateStatus(vaultRoot, id, REVIEW_STATUS.REJECTED, note)
}

/** 延后：标 deferred，可选到什么时候。 */
export async function defer(vaultRoot, id, until = null, note = null) {
  return updateStatus(vaultRoot, id, REVIEW_STATUS.DEFERRED, note ?? until)
}

/** 统计：按 kind 分布、按严重度分布、平均处理时长。 */
export async function queueStats(vaultRoot) {
  const all = await readQueue(vaultRoot)
  const byKind = {}
  const bySeverity = {}
  const byStatus = {}
  for (const r of all) {
    byKind[r.kind] = (byKind[r.kind] ?? 0) + 1
    byStatus[r.status] = (byStatus[r.status] ?? 0) + 1
    if (r.status === REVIEW_STATUS.PENDING) {
      const sev = severityLabel(r.severity)
      bySeverity[sev] = (bySeverity[sev] ?? 0) + 1
    }
  }
  return {
    total: all.length,
    pending: byStatus.pending ?? 0,
    accepted: byStatus.accepted ?? 0,
    rejected: byStatus.rejected ?? 0,
    deferred: byStatus.deferred ?? 0,
    byKind,
    bySeverity,
  }
}

function severityLabel(sev) {
  if (sev >= 100) return 'constraint'
  if (sev >= 80) return 'conflict'
  if (sev >= 60) return 'duplicate'
  if (sev >= 40) return 'gap'
  return 'suggestion'
}
