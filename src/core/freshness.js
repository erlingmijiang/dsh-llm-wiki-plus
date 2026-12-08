// 新鲜度与复验机制：计算下次复验到期时间、追加复验记录、盘点过期断言。
// 契约：claims 是 append-only JSONL 分片，复验只追加同 id 新记录，绝不改写历史；
// 内容字段 s/p/o/q/status/conf 一律不动，内容修正必须走提案通道（不在本模块）。
// freshness 是独立展示维度（见 time.js 的 deriveFreshness），不写进 status。
// 本模块只做机制，不做工具注册；index.js 由主控集成。

import { listClaimShards, readJsonl, appendJsonl } from './store.js'
import { normalizeClaimTime, deriveFreshness, parseTime, CLAIM_FRESHNESS } from './time.js'
import { recordChangeset } from './changesets.js'
import { claimsVersionHash } from './version-state.js'

/** 各来源类别的默认复验周期（天，用户已确认）。 */
export const FRESHNESS_DEFAULTS = Object.freeze({
  note: 180,
  literature: 730,
  reflection: 90,
})

const DAY_MS = 24 * 60 * 60 * 1000

/** 把「now + days 天」转成 ISO 字符串；days 必须是正有限数。 */
function plusDays(nowMs, days) {
  return new Date(nowMs + days * DAY_MS).toISOString()
}

/**
 * 计算下次复验到期时间（verify_after）。
 * 优先级：本体属性 freshness 声明 > policy（缺省 FRESHNESS_DEFAULTS）> 无周期。
 * - 本体 freshness.mode='never'：永不到期，返回 null；
 * - 'on_source_change'：由源变化触发复验，不按时间到期，返回 null；
 * - 'duration'：now + freshness.days 天（days 必须为正数，否则抛错）；
 * - 未声明时按 claim.source_class 取 policy 天数；policy 值为 null/undefined 表示不定期复验。
 * @param claim 断言（读取层归一化，不回写）
 * @param options.policy 形如 { note: 180, literature: 730, reflection: 90 } 的覆盖表
 * @param options.ontology 本体对象（读 properties[p].freshness）
 * @param options.now 当前时间（Date/毫秒/ISO 字符串），缺省 new Date()
 * @returns ISO 字符串或 null
 */
export function computeVerifyAfter(claim, { policy, ontology, now } = {}) {
  if (!claim || typeof claim !== 'object') throw new TypeError('claim 必须是对象')
  const normalized = normalizeClaimTime(claim)
  const nowMs = parseTime(now ?? new Date())
  if (nowMs === null) throw new TypeError('now 必须是合法时间')

  // 本体声明优先：谓词级 freshness 覆盖任何来源类别策略。
  const freshness = ontology?.properties?.[normalized.p]?.freshness
  if (freshness && typeof freshness === 'object' && freshness.mode) {
    switch (freshness.mode) {
      case 'never':
      case 'on_source_change':
        return null
      case 'duration': {
        const days = freshness.days
        if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) {
          throw new TypeError(`本体谓词 "${normalized.p}" 的 freshness.duration 必须声明正数 days`)
        }
        return plusDays(nowMs, days)
      }
      default:
        throw new TypeError(`未知 freshness.mode：${freshness.mode}（谓词 ${normalized.p}）`)
    }
  }

  // 来源类别策略：policy 覆盖默认值；null 表示该类不做周期性复验。
  const effective = { ...FRESHNESS_DEFAULTS, ...(policy ?? {}) }
  const days = effective[normalized.source_class]
  if (days === null || days === undefined) return null
  if (typeof days !== 'number' || !Number.isFinite(days) || days <= 0) {
    throw new TypeError(`policy 中 ${normalized.source_class} 的复验天数必须是正数或 null`)
  }
  return plusDays(nowMs, days)
}

/** 证据去重键：src + hash + locator 三元组（locator 缺省视为 null）。 */
function evidenceKey(e) {
  return JSON.stringify([e.src, e.hash, e.locator ?? null])
}

/** 合并新旧证据：保留旧证据原样，新证据按 src+hash+locator 去重后追加。 */
function mergeEvidence(existing, incoming) {
  const seen = new Set(existing.map(evidenceKey))
  const out = [...existing]
  for (const e of incoming) {
    const key = evidenceKey(e)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(e)
  }
  return out
}

/**
 * 复验一条断言：仿 Wiki.markVerified 的「追加 + changeset」模式。
 * 找到同 id 最新记录后追加一条新记录：
 * - t.last_verified_at = now，t.verify_after 按本体/策略重算；
 * - t.asserted_at 同步推进到 now（与 markVerified 一致，保证 allClaims
 *   按 asserted_at 取最新时能看到本次追加；这是记录时间元数据，不是内容）；
 * - ev 追加新证据（按 src+hash+locator 去重），verify_note 记录本次备注；
 * - s/p/o/q/status/conf 一律不动；历史行绝不改写。
 * 随后 recordChangeset（claimOps op:'verify'，state 带 claimsHash/ontologyVersion）。
 * 与 markVerified 相同：审计落盘失败时异常向上传播（断言追加已成功，不回滚）。
 * @param wiki 已打开的 Wiki 实例（openVault 返回值）
 * @param claimId 断言 id；不存在则抛错（code=CLAIM_NOT_FOUND）
 * @param options.evidence 新证据数组，每条须含非空 src 与 hash
 * @param options.note 复验备注（写入 verify_note，与 markVerified 同口径）
 * @param options.actor changeset 操作者，缺省 'agent:verify'
 * @param options.now 当前时间，缺省 new Date()
 * @param options.policy 可选复验周期覆盖表（缺省用 FRESHNESS_DEFAULTS）
 * @returns 更新后的断言（即追加落盘的那条记录）
 */
export async function verifyClaim(wiki, claimId, { evidence = [], note = null, actor = 'agent:verify', now, policy } = {}) {
  if (!wiki || typeof wiki.vaultRoot !== 'string') throw new TypeError('wiki 必须是已打开的 vault 实例')
  if (typeof claimId !== 'string' || !claimId) throw new TypeError('claimId 必须是非空字符串')
  if (!Array.isArray(evidence)) throw new TypeError('evidence 必须是数组')
  const nowMs = parseTime(now ?? new Date())
  if (nowMs === null) throw new TypeError('now 必须是合法时间')
  const nowIso = new Date(nowMs).toISOString()
  for (const e of evidence) {
    if (!e || typeof e !== 'object' || typeof e.src !== 'string' || !e.src
      || typeof e.hash !== 'string' || !e.hash) {
      throw new TypeError('每条新证据必须含非空 src 与 hash')
    }
  }

  // 找最新记录：分片内取最后一条同 id 记录（追加序，与 markVerified 一致），
  // 跨分片按 asserted_at 取最新（与 allClaims 同口径）。
  let found = null
  let foundShard = null
  for (const shard of listClaimShards(wiki.vaultRoot)) {
    let last = null
    await readJsonl(shard, (rec) => { if (rec.id === claimId) last = rec })
    if (!last) continue
    if (!found || String(last.t?.asserted_at) > String(found.t?.asserted_at)) {
      found = last
      foundShard = shard
    }
  }
  if (!found) {
    const err = new Error('断言不存在：' + claimId)
    err.code = 'CLAIM_NOT_FOUND'
    throw err
  }

  const ontology = wiki.readOntology()
  const ev = mergeEvidence(found.ev ?? [], evidence)
  const updated = {
    ...found,
    ev,
    t: {
      ...found.t,
      asserted_at: nowIso,
      last_verified_at: nowIso,
      verify_after: computeVerifyAfter({ ...found, ev }, { policy, ontology, now: nowIso }),
    },
    verify_note: note,
  }
  // 追加到最新记录所在分片：同 id 新记录承载更新，旧行原样保留。
  appendJsonl(foundShard, updated)

  recordChangeset(wiki.vaultRoot, {
    actor,
    intent: '复验断言：更新新鲜度元数据并追加证据',
    status: 'applied',
    claimOps: [{ op: 'verify', targetId: claimId, reason: note }],
    result: { claimId, lastVerifiedAt: nowIso, verifyAfter: updated.t.verify_after },
    state: {
      claimsHash: claimsVersionHash(await wiki.allClaims()),
      ontologyVersion: ontology?.version ?? null,
    },
  })
  return updated
}

/**
 * 盘点过期断言：仍 active（asserted/contested）且 deriveFreshness=stale 的清单。
 * stale 判定只依据已落盘的 verify_after 与 now（与 deriveFreshness 完全同口径）；
 * policy 参数仅为与 computeVerifyAfter 统一传参而保留，不改变判定结果。
 * @param claims 断言数组（通常是 wiki.allClaims() 的结果）
 * @param options.now 当前时间，缺省 new Date()
 * @returns [{ id, status, source_class, verify_after, last_verified_at, overdue_days, claim }]
 *          按逾期天数降序（最紧急在前），同天数按 id 升序；claim 为归一化后的完整断言。
 */
export function listStaleClaims(claims, { now, policy } = {}) {
  const nowMs = parseTime(now ?? new Date())
  if (nowMs === null) throw new TypeError('now 必须是合法时间')
  const out = []
  for (const claim of claims ?? []) {
    if (!claim || typeof claim !== 'object') continue
    if (!['asserted', 'contested'].includes(claim.status)) continue
    if (deriveFreshness(claim, nowMs) !== CLAIM_FRESHNESS.STALE) continue
    const normalized = normalizeClaimTime(claim)
    const verifyAfterMs = parseTime(normalized.t.verify_after)
    out.push({
      id: normalized.id,
      status: normalized.status,
      source_class: normalized.source_class,
      verify_after: normalized.t.verify_after,
      last_verified_at: normalized.t.last_verified_at,
      // 逾期天数向下取整：到期不足一天也算 stale，但记 0 天。
      overdue_days: Math.max(0, Math.floor((nowMs - verifyAfterMs) / DAY_MS)),
      claim: normalized,
    })
  }
  out.sort((a, b) => b.overdue_days - a.overdue_days || String(a.id).localeCompare(String(b.id)))
  return out
}
