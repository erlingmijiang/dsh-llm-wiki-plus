// 断言（claim）：知识库的真相单元。
// 字段含义见定稿 §4.2。本模块只做形状校验与默认值填充，不做本体校验。

import { ulid } from './ulid.js'
import { normalizeClaimTime, parseTime } from './time.js'

export const CLAIM_STATUS = Object.freeze({
  ASSERTED: 'asserted',
  CONTESTED: 'contested',
  SUPERSEDED: 'superseded',
  REFUTED: 'refuted',
  RETIRED: 'retired',
})

export const CLAIM_STATUS_VALUES = Object.values(CLAIM_STATUS)

export const CLAIM_MODALITY = Object.freeze({ FACT: 'fact', BELIEF: 'belief' })
export const CLAIM_MODALITY_VALUES = Object.values(CLAIM_MODALITY)
export const CLAIM_SOURCE_CLASS = Object.freeze({
  NOTE: 'note',
  LITERATURE: 'literature',
  REFLECTION: 'reflection',
})
export const CLAIM_SOURCE_CLASS_VALUES = Object.values(CLAIM_SOURCE_CLASS)

const OPTIONAL_TIME_FIELDS = [
  'valid_from', 'valid_to', 'effective_from', 'effective_to',
  'last_verified_at', 'verify_after', 'retired_at',
]
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_DATE_TIME_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})?$/i

function validCalendarDate(year, month, day) {
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0)
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return month >= 1 && month <= 12 && day >= 1 && day <= days[month - 1]
}

/** 接受 ISO 日期或日期时间；拒绝仅有字符串外形但不存在的日期。 */
export function isValidIsoTime(value) {
  if (typeof value !== 'string' || !value) return false
  const date = ISO_DATE_RE.exec(value)
  if (date) {
    return validCalendarDate(Number(date[1]), Number(date[2]), Number(date[3]))
      && parseTime(value) !== null
  }
  const dt = ISO_DATE_TIME_RE.exec(value)
  if (!dt) return false
  if (!validCalendarDate(Number(dt[1]), Number(dt[2]), Number(dt[3]))) return false
  if (Number(dt[4]) > 23 || Number(dt[5]) > 59 || Number(dt[6] ?? 0) > 59) return false
  const zone = /([+-])(\d{2}):(\d{2})$/.exec(value)
  if (zone && (Number(zone[2]) > 23 || Number(zone[3]) > 59)) return false
  return parseTime(value) !== null
}

/** 形状校验：必填字段、类型、枚举。返回 string[]（空数组 = 通过）。 */
export function validateClaimShape(c) {
  const errs = []
  if (!c || typeof c !== 'object') return ['claim 必须是对象']
  if (typeof c.s !== 'string' || !c.s) errs.push('s（主语实体 ID）必填')
  if (typeof c.p !== 'string' || !c.p) errs.push('p（谓词 ID）必填')
  if (c.o === undefined || c.o === null) errs.push('o（宾语）必填')
  if (typeof c.o === 'string' && !c.o) errs.push('o 不能是空字符串')
  if (!Array.isArray(c.ev) || c.ev.length === 0) errs.push('ev（证据数组）至少一条')
  else {
    c.ev.forEach((e, i) => {
      if (!e || typeof e !== 'object') errs.push(`ev[${i}] 必须是对象`)
      else {
        if (typeof e.src !== 'string' || !e.src) errs.push(`ev[${i}].src 必填`)
        if (typeof e.hash !== 'string' || !e.hash) errs.push(`ev[${i}].hash 必填`)
      }
    })
  }
  if (!c.t || typeof c.t !== 'object') errs.push('t（时间对象）必填')
  else {
    if (typeof c.t.asserted_at !== 'string' || !c.t.asserted_at) errs.push('t.asserted_at 必填')
    else if (!isValidIsoTime(c.t.asserted_at)) errs.push('t.asserted_at 必须是合法 ISO 时间')
    for (const key of OPTIONAL_TIME_FIELDS) {
      const value = c.t[key]
      if (value !== undefined && value !== null && !isValidIsoTime(value)) {
        errs.push(`t.${key} 必须是合法 ISO 时间或 null`)
      }
    }
    const from = c.t.valid_from !== undefined ? c.t.valid_from : c.t.effective_from
    const to = c.t.valid_to !== undefined ? c.t.valid_to : c.t.effective_to
    const fromMs = parseTime(from)
    const toMs = parseTime(to)
    if (fromMs !== null && toMs !== null && fromMs > toMs) {
      errs.push('有效区间起点不能晚于终点（valid_from/valid_to）')
    }
  }
  if (typeof c.conf !== 'number' || c.conf < 0 || c.conf > 1) errs.push('conf 必须是 0–1')
  if (!CLAIM_STATUS_VALUES.includes(c.status)) errs.push(`status 必须是 ${CLAIM_STATUS_VALUES.join('/')}`)
  if (c.modality !== undefined && !CLAIM_MODALITY_VALUES.includes(c.modality)) {
    errs.push(`modality 必须是 ${CLAIM_MODALITY_VALUES.join('/')}`)
  }
  if (c.source_class !== undefined && !CLAIM_SOURCE_CLASS_VALUES.includes(c.source_class)) {
    errs.push(`source_class 必须是 ${CLAIM_SOURCE_CLASS_VALUES.join('/')}`)
  }
  if (c.visibility !== undefined && c.visibility !== null && c.visibility !== 'archived') {
    errs.push('visibility 只能显式设为 archived；current/history 由 status 推导')
  }
  if (c.derived !== null && c.derived !== undefined) {
    if (typeof c.derived !== 'object' || !c.derived.rule || !Array.isArray(c.derived.inputs)) {
      errs.push('derived 必须为 null 或 {rule, inputs[]}')
    }
  }
  if (!Array.isArray(c.pages)) errs.push('pages 必须是数组')
  if (!Array.isArray(c.supersedes)) errs.push('supersedes 必须是数组')
  return errs
}

/** 创建一条新断言：补 id / pages / supersedes 默认值，并兼容旧 effective_* 输入。 */
export function createClaim(input = {}) {
  const assertedAt = input.t?.asserted_at ?? new Date().toISOString()
  const normalized = normalizeClaimTime({
    t: { ...(input.t ?? {}), asserted_at: assertedAt },
    modality: input.modality,
    source_class: input.source_class,
  })
  const claim = {
    id: input.id || `clm_${ulid()}`,
    s: input.s,
    p: input.p,
    o: input.o,
    q: input.q ?? null,
    ev: input.ev,
    // 同时输出 valid_* 与 effective_*，让新旧读取方看到同一有效区间。
    t: normalized.t,
    conf: input.conf,
    status: input.status ?? CLAIM_STATUS.ASSERTED,
    modality: normalized.modality,
    source_class: normalized.source_class,
    supersedes: input.supersedes ?? [],
    superseded_by: input.superseded_by ?? null,
    derived: input.derived ?? null,
    pages: input.pages ?? [],
  }
  if (input.visibility !== undefined && input.visibility !== null) claim.visibility = input.visibility
  const errs = validateClaimShape(claim)
  if (errs.length) {
    const err = new Error(`断言形状不合法：${errs.join('；')}`)
    err.code = 'CLAIM_SHAPE'
    err.details = errs
    throw err
  }
  return claim
}

/** 追加一条“状态变更”记录（旧断言的 status 改由新记录承载）。 */
export function supersedeClaim(oldClaim, newClaimInput) {
  const next = createClaim({
    ...newClaimInput,
    supersedes: [...(oldClaim.supersedes ?? []), oldClaim.id],
    status: newClaimInput.status ?? CLAIM_STATUS.ASSERTED,
  })
  return next
}
