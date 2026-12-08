// 断言的三层时间与展示维度。
// 本模块只在读取时补默认值，不回写历史 JSONL，也不改变断言状态机。

export const CLAIM_FRESHNESS = Object.freeze({
  FRESH: 'fresh',
  STALE: 'stale',
  UNVERIFIED: 'unverified',
})

export const CLAIM_VISIBILITY = Object.freeze({
  CURRENT: 'current',
  HISTORY: 'history',
  ARCHIVED: 'archived',
})

/** 把时间输入转成毫秒；无法判定时返回 null，不让脏旧数据拖垮读取。 */
export function parseTime(value) {
  if (value instanceof Date) {
    const ms = value.getTime()
    return Number.isFinite(ms) ? ms : null
  }
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !value.trim()) return null
  const ms = Date.parse(value)
  return Number.isFinite(ms) ? ms : null
}

/**
 * 读取层归一化：新 valid_* 优先，旧 effective_* 只作为回退。
 * 同时保留 effective_* 别名，供尚未迁移的旧调用方继续读取。
 * 显式 last_verified_at=null 表示尚未复验；只有缺字段才回退到 asserted_at。
 */
export function normalizeClaimTime(claim) {
  if (!claim || typeof claim !== 'object') return claim
  const source = claim.t && typeof claim.t === 'object' ? claim.t : {}
  const assertedAt = source.asserted_at ?? null
  const validFrom = source.valid_from !== undefined
    ? source.valid_from
    : (source.effective_from ?? null)
  const validTo = source.valid_to !== undefined
    ? source.valid_to
    : (source.effective_to ?? null)
  const lastVerifiedAt = source.last_verified_at !== undefined
    ? source.last_verified_at
    : assertedAt

  return {
    ...claim,
    t: {
      ...source,
      valid_from: validFrom ?? null,
      valid_to: validTo ?? null,
      effective_from: validFrom ?? null,
      effective_to: validTo ?? null,
      asserted_at: assertedAt,
      last_verified_at: lastVerifiedAt ?? null,
      verify_after: source.verify_after ?? null,
      retired_at: source.retired_at ?? null,
    },
    modality: claim.modality ?? 'fact',
    source_class: claim.source_class ?? 'note',
  }
}

/** 新鲜度是独立维度，不得写进 status。verify_after 到期只表示待复验。 */
export function deriveFreshness(claim, now = new Date()) {
  const normalized = normalizeClaimTime(claim)
  const t = normalized?.t ?? {}
  const nowMs = parseTime(now)
  const verifyAfterMs = parseTime(t.verify_after)
  // 已到期优先标 stale；last_verified_at 缺失但没有到期策略时才是 unverified。
  if (nowMs !== null && verifyAfterMs !== null && verifyAfterMs < nowMs) {
    return CLAIM_FRESHNESS.STALE
  }
  if (!t.last_verified_at) return CLAIM_FRESHNESS.UNVERIFIED
  return CLAIM_FRESHNESS.FRESH
}

/** 展示层归一化：显式 archived 优先，其余仅由现有 status 推导。 */
export function deriveVisibility(claim) {
  if (claim?.visibility === CLAIM_VISIBILITY.ARCHIVED) return CLAIM_VISIBILITY.ARCHIVED
  if (['superseded', 'refuted', 'retired'].includes(claim?.status)) {
    return CLAIM_VISIBILITY.HISTORY
  }
  return CLAIM_VISIBILITY.CURRENT
}

function validAtOne(claim, targetMs) {
  const t = normalizeClaimTime(claim).t
  if (t.valid_from !== null && t.valid_from !== undefined) {
    const fromMs = parseTime(t.valid_from)
    if (fromMs === null || targetMs < fromMs) return false
  }
  if (t.valid_to !== null && t.valid_to !== undefined) {
    const toMs = parseTime(t.valid_to)
    // 有效区间按闭区间处理，与旧 expired_claim 的 valid_to 当天仍有效一致。
    if (toMs === null || targetMs > toMs) return false
  }
  return true
}

function believedAtOne(claim, targetMs) {
  const t = normalizeClaimTime(claim).t
  const assertedMs = parseTime(t.asserted_at)
  if (assertedMs === null || assertedMs > targetMs) return false
  if (t.retired_at) {
    const retiredMs = parseTime(t.retired_at)
    // 退休时点起不再相信；无 retired_at 的历史状态仍可由记录时间回看。
    if (retiredMs === null || retiredMs <= targetMs) return false
  }
  return true
}

/**
 * 通用 as-of 过滤。mode=belief 看记录/退休时间，mode=valid 看世界有效区间。
 * 数组返回新数组；也接受单条断言并返回归一化后的断言或 null。
 */
export function asOf(claims, at, options = {}) {
  const mode = typeof options === 'string' ? options : (options.mode ?? 'belief')
  if (mode !== 'belief' && mode !== 'valid') {
    throw new TypeError(`未知 as-of 模式：${mode}（应为 belief/valid）`)
  }
  const targetMs = parseTime(at)
  if (targetMs === null) throw new TypeError('as-of 时点必须是合法时间')
  const single = !Array.isArray(claims)
  const list = single ? [claims] : claims
  const out = list
    .filter((claim) => claim && (mode === 'valid'
      ? validAtOne(claim, targetMs)
      : believedAtOne(claim, targetMs)))
    .map(normalizeClaimTime)
  return single ? (out[0] ?? null) : out
}

export function believedAt(claims, at) {
  return asOf(claims, at, { mode: 'belief' })
}

export function validAt(claims, at) {
  return asOf(claims, at, { mode: 'valid' })
}
