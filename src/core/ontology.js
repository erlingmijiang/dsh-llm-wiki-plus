// 本体读写与校验 + 不变式检查。
// 唯一真相 = ontology.yaml；schema.md 是它的投影（见 schema-gen.js）。

import fs from 'node:fs'
import path from 'node:path'
import { parseYamlLite, stringifyYamlLite } from './yaml-lite.js'
import { vaultPaths } from './store.js'

export const BUILTIN_INVARIANTS = Object.freeze([
  'every_claim_has_evidence',
  'supersede_chain_acyclic',
  'one_canonical_name_per_entity',
  'disjoint_types_never_mixed',
])

export function readOntology(vaultRoot) {
  const P = vaultPaths(vaultRoot)
  if (!fs.existsSync(P.ontology)) return null
  const text = fs.readFileSync(P.ontology, 'utf8')
  const doc = parseYamlLite(text)
  // 标准化缺省字段
  doc.version = doc.version ?? 1
  doc.classes = doc.classes ?? {}
  doc.properties = doc.properties ?? {}
  doc.invariants = doc.invariants ?? []
  return doc
}

export function writeOntology(vaultRoot, ontology) {
  const P = vaultPaths(vaultRoot)
  fs.mkdirSync(path.dirname(P.ontology), { recursive: true })
  const text = stringifyYamlLite(ontology)
  // 写前回读校验：任何序列化问题都不得把已有本体写成不可解析的文件。
  if (JSON.stringify(parseYamlLite(text)) !== JSON.stringify(ontology)) {
    throw new Error('本体 YAML 回读校验失败，已取消写入')
  }
  const temporary = `${P.ontology}.${process.pid}.${Date.now()}.tmp`
  try {
    fs.writeFileSync(temporary, text, 'utf8')
    fs.renameSync(temporary, P.ontology)
  } catch (error) {
    try { fs.unlinkSync(temporary) } catch { /* 临时文件可能尚未创建 */ }
    throw error
  }
}

/** 创建一份最小骨架本体（M0 用）。 */
export function defaultOntology() {
  return {
    version: 1,
    classes: {
      Artifact: { parent: null },
      Library: { parent: 'Artifact', disjoint_with: ['Paper', 'Organization'] },
      Paper: { parent: 'Artifact' },
      Organization: { parent: 'Artifact' },
      Model: { parent: 'Artifact', disjoint_with: ['Paper'] },
      Concept: { parent: null },
      Theory: { parent: 'Concept' },
    },
    properties: {
      // P1-D：通用谓词 domain/range 放宽到 Artifact+Concept（Theory 沿 parent 链继承 Concept），
      // 配合摄入类型判定，概念类实体不再被迫一律 Artifact。专名谓词（proposes 等）保持紧约束。
      uses: { domain: ['Artifact', 'Concept'], range: ['Artifact', 'Concept'], conflict: 'supersede' },
      depends_on: { domain: ['Artifact', 'Concept'], range: ['Artifact', 'Concept'], conflict: 'supersede', transitive: true, inverse: 'used_by' },
      used_by: { domain: ['Artifact', 'Concept'], range: ['Artifact', 'Concept'], conflict: 'supersede' },
      proposes: { domain: ['Paper'], range: ['Theory'], conflict: 'supersede' },
      argues_for: { domain: ['Theory'], range: ['Theory'], conflict: 'coexist' },
      contradicts: { domain: ['Theory', 'Concept'], range: ['Theory', 'Concept'], conflict: 'coexist', symmetric: true },
      measured_on: { domain: ['Artifact', 'Concept'], range: ['Artifact', 'Concept'], cardinality: 'many' },
      related_to: { domain: ['Artifact', 'Concept'], range: ['Artifact', 'Concept'], conflict: 'coexist', symmetric: true },
    },
    invariants: [...BUILTIN_INVARIANTS],
  }
}

/** 校验一条断言是否满足本体（类型/domain/range/互斥）。
 *  @param claim  断言（形状已过）
 *  @param entities 实体表 {id: entity}
 *  @param ontology 本体
 *  @returns string[] 违规列表
 */
export function validateAgainstOntology(claim, entities, ontology) {
  const errs = []
  const prop = ontology.properties?.[claim.p]
  if (!prop) {
    errs.push(`谓词 "${claim.p}" 未在本体 properties 中声明`)
    return errs
  }

  const subj = entities[claim.s]
  if (!subj) errs.push(`主语实体 "${claim.s}" 不存在`)
  else if (prop.domain && !typeIn(subj.type, prop.domain, ontology)) {
    errs.push(`主语 "${claim.s}" 类型 ${subj.type} 不在 ${claim.p} 的 domain (${prop.domain.join('|')}) 内`)
  }

  // 宾语：以 "ent_" 开头视为实体引用，否则为字面量
  if (typeof claim.o === 'string' && claim.o.startsWith('ent_')) {
    const obj = entities[claim.o]
    if (!obj) errs.push(`宾语实体 "${claim.o}" 不存在`)
    else if (prop.range && !typeIn(obj.type, prop.range, ontology)) {
      errs.push(`宾语 "${claim.o}" 类型 ${obj.type} 不在 ${claim.p} 的 range (${prop.range.join('|')}) 内`)
    }
  }

  return errs
}

/** 类型是否落在允许集合内（沿 parent 链向上找）。导出供摄入类型判定复用。 */
export function typeIn(actualType, allowedSet, ontology) {
  if (!actualType) return false
  if (allowedSet.includes(actualType)) return true
  // 沿 parent 链向上找
  let cur = ontology.classes?.[actualType]
  let guard = 0
  while (cur && cur.parent && guard < 32) {
    if (allowedSet.includes(cur.parent)) return true
    cur = ontology.classes?.[cur.parent]
    guard++
  }
  return false
}

/** 不变式：同义实体只有一个 canonical（按规范化 lowercase 比较）。
 *  @returns string[] 冲突描述
 */
export function checkCanonicalUniqueness(entities) {
  const errs = []
  const seen = new Map()
  for (const e of Object.values(entities)) {
    const keys = [e.canonical, ...(e.aliases ?? [])].map((k) => normalizeKey(k))
    for (const k of keys) {
      if (!k) continue
      if (seen.has(k) && seen.get(k) !== e.id) {
        errs.push(`canonical/alias "${k}" 同时映射到 ${seen.get(k)} 与 ${e.id}`)
      } else {
        seen.set(k, e.id)
      }
    }
  }
  return errs
}

function normalizeKey(s) {
  return String(s ?? '').normalize('NFKC').trim().toLowerCase()
}

/** 不变式：取代链无环。 */
export function checkSupersedeAcyclic(claims) {
  const errs = []
  const byId = new Map(claims.map((c) => [c.id, c]))
  const visiting = new Set()
  const visited = new Set()
  const dfs = (id, stack) => {
    if (visited.has(id)) return
    if (visiting.has(id)) {
      errs.push(`取代链成环：${[...stack, id].join(' → ')}`)
      return
    }
    visiting.add(id)
    const c = byId.get(id)
    if (c) {
      for (const next of c.supersedes ?? []) dfs(next, [...stack, id])
    }
    visiting.delete(id)
    visited.add(id)
  }
  for (const c of claims) dfs(c.id, [])
  return errs
}
