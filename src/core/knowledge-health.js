// 知识健康三扫描（零 LLM，机器可判定）：
//   1) scanClaimConflicts  显式冲突：同主语同谓词不同宾语（按本体 conflict 策略）+ 显式 contradicts。
//   2) scanPolysemy        一词多义/词语混用嫌疑：重名实体、实体类型与谓词 domain 不符、多义项登记。
//   3) scanStructuralGaps  知识空白：孤岛实体、未用谓词、空类、缺页、无证据断言、悬空宾语、摄入 0 断言源。
// 只诊断不写库；冲突/多义的「改断言/拆义项」必须走 propose 人工审批。
// 语义缺口（该写而没写的主题）仍由 gap-scan.js 显式开模型扫描。

import fs from 'node:fs'
import path from 'node:path'
import { pagePathForEntity } from './page-path.js'
import { ledgerSourceIndexSync } from './ingest-ledger.js'
import { normalizeEntityKey } from './relation-rules.js'

const LIVE = new Set(['asserted', 'contested'])

function objectKey(o) {
  return typeof o === 'string' ? o : JSON.stringify(o)
}

/** 冲突扫描：把「极为冲突」的知识显式列出来，供人工裁决与图谱红边展示。 */
export async function scanClaimConflicts(wiki) {
  const ont = wiki.readOntology() ?? { properties: {} }
  const entities = wiki.entities()
  const claims = (await wiki.allClaims()).filter((c) => LIVE.has(c.status))
  const groups = new Map()
  const explicit = []
  for (const c of claims) {
    if (c.p === 'contradicts') {
      explicit.push({
        kind: 'explicit',
        subject: c.s,
        subjectCanonical: entities[c.s]?.canonical ?? c.s,
        predicate: c.p,
        object: c.o,
        objectCanonical: typeof c.o === 'string' ? (entities[c.o]?.canonical ?? c.o) : objectKey(c.o),
        claimId: c.id,
        conf: c.conf ?? null,
      })
      continue
    }
    const def = ont.properties?.[c.p]
    if (!def) continue
    const key = `${c.s}|${c.p}`
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(c)
  }
  const conflicts = []
  for (const [key, list] of groups) {
    const objects = new Map()
    for (const c of list) {
      const ok = objectKey(c.o)
      if (!objects.has(ok)) objects.set(ok, [])
      objects.get(ok).push(c)
    }
    if (objects.size < 2) continue
    const [s, p] = key.split('|')
    conflicts.push({
      kind: 'same_subject_predicate',
      subject: s,
      subjectCanonical: entities[s]?.canonical ?? s,
      predicate: p,
      mode: ont.properties?.[p]?.conflict ?? 'supersede',
      objects: [...objects.entries()].map(([ok, cs]) => ({
        object: cs[0].o,
        objectCanonical: typeof cs[0].o === 'string' ? (entities[cs[0].o]?.canonical ?? cs[0].o) : ok,
        claimIds: cs.map((c) => c.id),
        conf: Math.max(...cs.map((c) => c.conf ?? 0)),
        statuses: [...new Set(cs.map((c) => c.status))],
      })),
    })
  }
  return { conflicts, explicit, total: conflicts.length + explicit.length }
}

/** 一词多义/混用嫌疑：不自动拆义项，只列出嫌疑与建议，拆义项走提案。 */
export async function scanPolysemy(wiki) {
  const ont = wiki.readOntology() ?? { properties: {} }
  const entities = wiki.entities()
  const claims = (await wiki.allClaims()).filter((c) => LIVE.has(c.status))
  const suspects = []

  // a) 归一化后重名的实体（同物多名 / 同名多物）
  const byNorm = new Map()
  for (const e of Object.values(entities)) {
    const norm = normalizeEntityKey(e.canonical)
    if (!norm) continue
    if (!byNorm.has(norm)) byNorm.set(norm, [])
    byNorm.get(norm).push(e)
  }
  for (const [norm, list] of byNorm) {
    if (list.length < 2) continue
    suspects.push({
      kind: 'duplicate_canonical',
      canonical: list[0].canonical,
      entityIds: list.map((e) => e.id),
      reason: `归一化后重名（${norm}）：可能是同物多名（应合并别名），也可能是同名多义（应拆义项）`,
      suggestion: '同物多名→合并 aliases；同名多义→propose 拆成带消歧限定的多个实体',
    })
  }

  // b) 实体类型与所用谓词 domain 不符：典型的一词多义信号（如「世界模型」既当 Model 又当 Concept）
  const domainUse = new Map()
  for (const c of claims) {
    const def = ont.properties?.[c.p]
    const domains = def?.domain ?? []
    if (!domains.length) continue
    for (const ref of [c.s, typeof c.o === 'string' ? c.o : null]) {
      if (!ref || !entities[ref]) continue
      const e = entities[ref]
      if (domains.includes(e.type)) continue
      const key = `${ref}|${e.type}`
      if (!domainUse.has(key)) domainUse.set(key, { entity: e, preds: new Set(), expected: new Set() })
      const rec = domainUse.get(key)
      rec.preds.add(c.p)
      for (const d of domains) rec.expected.add(d)
    }
  }
  for (const { entity, preds, expected } of domainUse.values()) {
    suspects.push({
      kind: 'domain_mismatch',
      canonical: entity.canonical,
      entityIds: [entity.id],
      reason: `实体类型 ${entity.type} 与谓词 ${[...preds].join('/')} 声明的 domain（${[...expected].join('/')}）不符：疑似一词多义或类型标错`,
      suggestion: '确认是不同义项→propose 拆义项；是类型标错→propose 改实体类型',
    })
  }

  // c) 已登记多义项的实体：提示需要消歧页
  for (const e of Object.values(entities)) {
    const senses = e.senses ?? e.disambig ?? []
    if (Array.isArray(senses) && senses.length > 1) {
      suspects.push({
        kind: 'multi_sense',
        canonical: e.canonical,
        entityIds: [e.id],
        reason: `已登记 ${senses.length} 个义项，需要消歧页与义项限定引用`,
        suggestion: '渲染消歧页；引用时带义项限定（canonical (sense)）',
      })
    }
  }
  return { suspects, total: suspects.length }
}

/** 结构缺口：知识空白的机器可判定部分，供可视化（图谱空心节点 / Studio 缺口面板）。 */
export async function scanStructuralGaps(wiki) {
  const ont = wiki.readOntology() ?? { classes: {}, properties: {} }
  const entities = wiki.entities()
  const claims = await wiki.allClaims()
  const live = claims.filter((c) => LIVE.has(c.status))
  const gaps = []
  const add = (kind, title, why, severity, refs = []) => gaps.push({ kind, title, why, severity, refs })

  const degree = new Map()
  const usedPreds = new Set()
  const usedTypes = new Set()
  for (const c of live) {
    usedPreds.add(c.p)
    degree.set(c.s, (degree.get(c.s) ?? 0) + 1)
    if (typeof c.o === 'string' && c.o.startsWith('ent_')) degree.set(c.o, (degree.get(c.o) ?? 0) + 1)
    if (typeof c.o === 'string' && c.o.startsWith('ent_') && !entities[c.o]) {
      add('dangling_object', `悬空宾语 ${c.o}`, `断言 ${c.id} 的宾语实体不存在`, 'bad', [c.id])
    }
    if (!(c.ev ?? []).length) {
      add('claim_without_evidence', `断言 ${c.id} 无证据`, '当前断言缺少 ev 证据链', 'warn', [c.id])
    }
  }
  for (const e of Object.values(entities)) {
    usedTypes.add(e.type)
    if (!(degree.get(e.id) ?? 0)) {
      add('isolated_entity', `孤岛实体 ${e.canonical}`, '没有任何断言连接，知识未成网', 'warn', [e.id])
    }
    const page = pagePathForEntity(e)
    if (page && !fs.existsSync(path.join(wiki.vaultRoot, page))) {
      add('missing_page', `缺页 ${e.canonical}`, `实体页 ${page} 未渲染`, 'warn', [e.id])
    }
  }
  for (const p of Object.keys(ont.properties ?? {})) {
    if (!usedPreds.has(p)) add('unused_predicate', `未用关系 ${p}`, '本体声明了但库里没有任何断言使用', 'info', [p])
  }
  for (const cls of Object.keys(ont.classes ?? {})) {
    if (!usedTypes.has(cls)) add('empty_class', `空类 ${cls}`, '本体声明了但没有任何实体属于该类', 'info', [cls])
  }
  const ledger = ledgerSourceIndexSync(wiki.vaultRoot)
  for (const [src, rec] of ledger) {
    // 与摄入清单同口径：看上次摄入实际产出，不看历史累计
    if (rec.lastStateOp === 'source_ingested' && (rec.lastClaims ?? 0) === 0) {
      add('source_without_claims', `源 ${src} 摄入 0 断言`, '摄入完成但没产出任何断言，等于没入库', 'warn', [src])
    }
  }
  const bySeverity = { bad: 0, warn: 0, info: 0 }
  for (const g of gaps) bySeverity[g.severity] = (bySeverity[g.severity] ?? 0) + 1
  return { gaps, bySeverity, total: gaps.length }
}

/** 汇总三扫描，给 lint / health / 图谱 / Studio 共用。 */
export async function scanKnowledgeHealth(wiki) {
  const [conflicts, polysemy, gaps] = await Promise.all([
    scanClaimConflicts(wiki),
    scanPolysemy(wiki),
    scanStructuralGaps(wiki),
  ])
  return { conflicts, polysemy, gaps }
}
