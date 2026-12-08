// 冲突检测：新断言写入时，对照既有断言判断冲突类型。
// 冲突二分类（定稿 §4.4）：supersede → 进裁决队列；coexist → 标 contested。

import { ulid } from './ulid.js'

/** 找出与新断言冲突的旧断言。
 *  判据：同主语 + 同谓词，但宾语不同。
 *  返回值：{kind: 'supersede' | 'coexist' | null, conflicts: [claimId]}
 */
export function detectConflicts(newClaim, existingClaims, ontology) {
  const prop = ontology.properties?.[newClaim.p]
  if (!prop) return { kind: null, conflicts: [] }

  const conflictMode = prop.conflict ?? 'supersede'
  const sameSubjectPredicate = existingClaims.filter((c) =>
    c.s === newClaim.s &&
    c.p === newClaim.p &&
    c.id !== newClaim.id &&
    c.status === 'asserted'
  )

  // 宾语相同 → 不是冲突，是佐证
  const conflicting = sameSubjectPredicate.filter((c) => !sameObject(c.o, newClaim.o))
  if (!conflicting.length) return { kind: null, conflicts: [] }

  // supersede：同主语同谓词不同宾语 → 进裁决
  if (conflictMode === 'supersede') {
    return {
      kind: 'supersede',
      conflicts: conflicting.map((c) => c.id),
    }
  }

  // coexist：合法并存 → 把新旧双方标 contested（不取代）
  return {
    kind: 'coexist',
    conflicts: conflicting.map((c) => c.id),
  }
}

function sameObject(a, b) {
  if (typeof a !== typeof b) return false
  if (typeof a === 'object') return JSON.stringify(a) === JSON.stringify(b)
  return a === b
}

/** 冲突裁决记录（写到 .wiki/review/conflicts/）。 */
export function makeConflictRecord(newClaim, conflictResult) {
  return {
    id: `cfl_${ulid().toLowerCase()}`,
    newClaim: newClaim.id,
    conflictsWith: conflictResult.conflicts,
    kind: conflictResult.kind,
    subject: newClaim.s,
    predicate: newClaim.p,
    status: 'pending', // pending / resolved / dismissed
    createdAt: new Date().toISOString(),
  }
}

/** 把一条旧断言标为 contested（追加一条状态记录）。 */
export function markContested(oldClaim) {
  return {
    ...oldClaim,
    status: 'contested',
    t: { ...oldClaim.t, asserted_at: new Date().toISOString() },
  }
}
