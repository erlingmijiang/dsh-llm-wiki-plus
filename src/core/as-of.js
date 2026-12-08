// as-of 历史重建与两时点 diff（机制层，不含工具注册）。
// claims 是 .wiki/ 下 append-only JSONL：同 id 追加新记录表示更新，
// 因此「某时点的状态」= 每个 id 取 t.asserted_at <= 目标时点的最新记录。
// 本模块只读不写，不改断言状态机；时间过滤语义复用 time.js。

import { asOf, parseTime } from './time.js'
import { listClaimShards, readJsonl } from './store.js'
import { readChangeEvents, getChangeset } from './changesets.js'
import { stableStringify } from './extraction-cache.js'

/** diff 分类清单（counts 的迭代顺序）。 */
export const DIFF_CATEGORIES = Object.freeze([
  'added',
  'retired',
  'refuted',
  'superseded',
  'verified',
  'statusChanged',
  'contentChanged',
])

/** contentChanged 比较的内容字段。 */
const CONTENT_FIELDS = Object.freeze(['s', 'p', 'o', 'q', 'conf'])

/** 解析时间输入：'now' 取当前时间，其余复用 parseTime；无法判定抛 TypeError。 */
function resolveTime(value, label) {
  const ms = value === 'now' ? Date.now() : parseTime(value)
  if (ms === null) {
    throw new TypeError(`${label}必须是合法时间（ISO 字符串、Date、毫秒数或 'now'）`)
  }
  return ms
}

function assertMode(mode) {
  if (mode !== 'belief' && mode !== 'valid') {
    throw new TypeError(`未知 as-of 模式：${mode}（应为 belief/valid）`)
  }
}

/** 解析库根：接受 Wiki 实例或 vault 根路径字符串。 */
function vaultRootOf(wiki) {
  const root = typeof wiki === 'string' ? wiki : wiki?.vaultRoot
  if (typeof root !== 'string' || !root.trim()) {
    throw new TypeError('wiki 必须是 Wiki 实例或 vault 根路径字符串')
  }
  return root
}

/**
 * 从含全量历史的原始记录数组重建某时点的状态集（每 id 一条，已归一化）。
 *
 * 记录选择：只保留 asserted_at 可解析且 <= at 的记录；同 id 取最新，
 * asserted_at 相同时数组中靠后（追加更晚）的记录胜出。
 *
 * belief：在记录选择之上复用 time.js believedAt（retired_at <= at 即排除），
 * 并额外排除 status='retired' 的记录——markRetired 只追加退休记录、
 * 不写 t.retired_at，退休记录的 asserted_at 就是退休时刻，选中即生效。
 * superseded/refuted 记录仍保留在状态集中（与 time.js 一致），由 diff 分类。
 *
 * valid：复用 time.js validAt 的闭区间语义，只看世界有效区间，不过滤退休。
 *
 * 输出按 id 升序；不修改输入记录。
 */
export function reconstructClaimsAt(allRecords, at, { mode = 'belief' } = {}) {
  assertMode(mode)
  const targetMs = resolveTime(at, 'as-of 时点')
  if (!Array.isArray(allRecords)) throw new TypeError('allRecords 必须是数组')
  const latest = new Map()
  for (const rec of allRecords) {
    if (!rec || typeof rec !== 'object' || !rec.id) continue
    const ms = parseTime(rec.t?.asserted_at)
    // 无法定位到时间线的记录（缺 asserted_at 或非法值）不参与重建。
    if (ms === null || ms > targetMs) continue
    const prev = latest.get(rec.id)
    if (!prev || ms >= prev.ms) latest.set(rec.id, { ms, rec })
  }
  const selected = [...latest.values()].map((entry) => entry.rec)
  const filtered = asOf(selected, targetMs, { mode })
  const out = mode === 'belief' ? filtered.filter((c) => c.status !== 'retired') : filtered
  return out.sort((a, b) => String(a.id).localeCompare(String(b.id)))
}

/** 直读全部 JSONL 分片拿全量历史（wiki.allClaims 只返回每 id 最新，不能用于历史重建）。 */
async function readAllClaimRecords(vaultRoot) {
  const out = []
  for (const file of listClaimShards(vaultRoot)) {
    await readJsonl(file, (rec) => { out.push(rec) })
  }
  return out
}

/**
 * 重建整库在某时点的 belief/valid 状态集。
 * wiki 接受 Wiki 实例或 vault 根路径；at 接受 ISO/Date/毫秒数/'now'。
 */
export async function asOfVault(wiki, at, { mode = 'belief' } = {}) {
  const root = vaultRootOf(wiki)
  assertMode(mode)
  const targetMs = resolveTime(at, 'as-of 时点')
  const records = await readAllClaimRecords(root)
  return reconstructClaimsAt(records, targetMs, { mode })
}

/** o/q 用稳定序列化比较，与键顺序无关；其余字段严格相等。 */
function sameValue(field, a, b) {
  if (field === 'o' || field === 'q') {
    return stableStringify(a ?? null) === stableStringify(b ?? null)
  }
  return a === b
}

/** 摘要用短文本：主语 谓语 宾语，过长截断。 */
function tripleText(claim) {
  const o = typeof claim?.o === 'string' ? claim.o : stableStringify(claim?.o ?? null)
  const text = `${claim?.s ?? '?'} ${claim?.p ?? '?'} ${o}`
  return text.length > 80 ? `${text.slice(0, 79)}…` : text
}

/** 只取显式 last_verified_at；不做 asserted_at 回退，避免状态追加被误判为复验。 */
function rawVerifiedAt(claim) {
  return claim?.t?.last_verified_at ?? null
}

/**
 * 对两个状态集（通常是 reconstructClaimsAt 在两时点的输出）做分类 diff。
 *
 * 分类相互独立：同一 id 可同时出现在 verified 与 contentChanged；
 * 状态迁移只进 superseded/refuted/retired/statusChanged 之一（专用优先）。
 * superseded 条目带取代对 oldId→newId（取 superseded_by）。
 * append-only 且 from<=to 时「id 消失」等价于退休/撤回，归入 retired；
 * 反向区间（from>to）下消失也可能是「尚未断言」，条目保留 fromStatus 供甄别。
 * 每条都带 id 与中文 summary。
 */
export function diffClaimSets(fromClaims, toClaims) {
  if (!Array.isArray(fromClaims) || !Array.isArray(toClaims)) {
    throw new TypeError('fromClaims 与 toClaims 必须是数组')
  }
  const from = new Map()
  for (const c of fromClaims) if (c?.id) from.set(c.id, c)
  const to = new Map()
  for (const c of toClaims) if (c?.id) to.set(c.id, c)
  const diff = Object.fromEntries(DIFF_CATEGORIES.map((key) => [key, []]))
  const ids = [...new Set([...from.keys(), ...to.keys()])]
    .sort((a, b) => String(a).localeCompare(String(b)))
  for (const id of ids) {
    const a = from.get(id)
    const b = to.get(id)
    if (!a) {
      diff.added.push({ id, summary: `新增断言：${tripleText(b)}` })
      continue
    }
    if (!b) {
      diff.retired.push({
        id,
        fromStatus: a.status ?? null,
        summary: `退休/撤回（原状态 ${a.status ?? '未知'}）：${tripleText(a)}`,
      })
      continue
    }
    // 状态迁移：superseded/refuted/retired 走专用分类，其余进 statusChanged。
    if (a.status !== b.status) {
      const fromStatus = a.status ?? null
      const toStatus = b.status ?? null
      if (toStatus === 'superseded') {
        const newId = b.superseded_by ?? null
        diff.superseded.push({
          id,
          oldId: id,
          newId,
          fromStatus,
          summary: `被 ${newId ?? '未知'} 取代（${fromStatus} → superseded）`,
        })
      } else if (toStatus === 'refuted') {
        diff.refuted.push({ id, fromStatus, summary: `被驳倒（${fromStatus} → refuted）：${tripleText(b)}` })
      } else if (toStatus === 'retired') {
        diff.retired.push({ id, fromStatus, summary: `退休（${fromStatus} → retired）：${tripleText(b)}` })
      } else {
        diff.statusChanged.push({ id, fromStatus, toStatus, summary: `状态 ${fromStatus} → ${toStatus}` })
      }
    }
    // 复验：只比较显式 last_verified_at 的变化。
    const before = rawVerifiedAt(a)
    const after = rawVerifiedAt(b)
    if (before !== after) {
      diff.verified.push({ id, before, after, summary: `复验 ${before ?? '无'} → ${after ?? '无'}` })
    }
    // 内容：s/p/o/q/conf 任一变化。
    const fields = CONTENT_FIELDS.filter((key) => !sameValue(key, a[key], b[key]))
    if (fields.length) {
      diff.contentChanged.push({ id, fields, summary: `内容变更（${fields.join('、')}）：${tripleText(b)}` })
    }
  }
  return diff
}

/** 各分类计数与总数。 */
function countDiff(diff) {
  const counts = {}
  let total = 0
  for (const key of DIFF_CATEGORIES) {
    counts[key] = diff[key].length
    total += counts[key]
  }
  counts.total = total
  return counts
}

/**
 * 两时点 diff：读一次全量历史，重建两个状态集，分类并计数。
 * from/to 接受 ISO 字符串、Date、毫秒数或 'now'；to 缺省 'now'，from 必填。
 *
 * 另附 (from, to] 半开区间的 changesets 事件摘要：恰在 from 的事件
 * 已体现在 from 状态中，不计入。每条只取 seq/at/actor/intent/claimOps 计数，
 * intent 与 claimOps 按命中的事件逐条读对应 changeset，不灌全量内容。
 */
export async function buildDiff(wiki, { from, to = 'now', mode = 'belief' } = {}) {
  const root = vaultRootOf(wiki)
  assertMode(mode)
  const fromMs = resolveTime(from, 'from 时点')
  const toMs = resolveTime(to, 'to 时点')
  const records = await readAllClaimRecords(root)
  const fromClaims = reconstructClaimsAt(records, fromMs, { mode })
  const toClaims = reconstructClaimsAt(records, toMs, { mode })
  const diff = diffClaimSets(fromClaims, toClaims)
  const items = []
  for (const event of readChangeEvents(root)) {
    const ms = parseTime(event?.at)
    if (ms === null || ms <= fromMs || ms > toMs) continue
    // 事件本身只有 seq/at/actor 等；intent 与 claimOps 数取对应 changeset。
    let changeset = null
    const changesetId = event.changesetId ?? event.changeset
    if (typeof changesetId === 'string') {
      try { changeset = getChangeset(root, changesetId) } catch { /* 记录缺失/损坏时按空摘要处理 */ }
    }
    items.push({
      seq: event.seq,
      at: event.at,
      actor: event.actor ?? changeset?.actor ?? null,
      intent: changeset?.intent ?? '',
      claimOps: Array.isArray(changeset?.claimOps) ? changeset.claimOps.length : 0,
    })
  }
  items.sort((a, b) => a.seq - b.seq)
  return {
    from: new Date(fromMs).toISOString(),
    to: new Date(toMs).toISOString(),
    mode,
    fromCount: fromClaims.length,
    toCount: toClaims.length,
    fromClaims,
    toClaims,
    diff,
    counts: countDiff(diff),
    events: {
      count: items.length,
      claimOpsTotal: items.reduce((sum, item) => sum + item.claimOps, 0),
      items,
    },
  }
}