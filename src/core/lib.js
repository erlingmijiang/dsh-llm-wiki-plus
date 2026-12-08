// 库操作门面：把 claim / store / ontology / render / search 串起来。
// 所有写入都过闸门（形状校验 + 本体校验 + 不变式）。

import fs from 'node:fs'
import path from 'node:path'
import {
  vaultPaths,
  ensureVault,
  claimShardPath,
  appendJsonl,
  readJsonl,
  listClaimShards,
  readEntities,
  writeEntities,
} from './store.js'
import { createClaim, validateClaimShape, CLAIM_STATUS } from './claim.js'
import {
  readOntology,
  writeOntology,
  defaultOntology,
  validateAgainstOntology,
  checkCanonicalUniqueness,
  checkSupersedeAcyclic,
} from './ontology.js'
import { writeSchema } from './schema-gen.js'
import { writeEntityPage, writeIndex, slugify } from './render.js'
import { SearchIndex, makeDoc, loadIndex, saveIndex, addTruthDocs } from './search-index.js'
import { detectConflicts, makeConflictRecord } from './conflict.js'
import { ledgerAppend, LEDGER_OPS } from './ingest-ledger.js'

export class Wiki {
  constructor(vaultRoot) {
    this.vaultRoot = vaultRoot
    this.P = vaultPaths(vaultRoot)
  }

  /** 初始化空库：建目录、写默认本体、生成 schema、写 purpose 占位。 */
  init() {
    ensureVault(this.vaultRoot)
    if (!fs.existsSync(this.P.ontology)) {
      writeOntology(this.vaultRoot, defaultOntology())
    }
    const ont = readOntology(this.vaultRoot)
    writeSchema(this.vaultRoot, ont)
    if (!fs.existsSync(this.P.purpose)) {
      fs.writeFileSync(this.P.purpose, defaultPurpose(), 'utf8')
    }
    return { ok: true, vault: this.vaultRoot }
  }

  isInitialized() {
    return fs.existsSync(this.P.ontology)
  }

  readOntology() {
    return readOntology(this.vaultRoot)
  }

  writeOntology(ont) {
    writeOntology(this.vaultRoot, ont)
    writeSchema(this.vaultRoot, ont)
  }

  regenerateSchema() {
    const ont = this.readOntology()
    if (!ont) throw new Error('本体不存在')
    writeSchema(this.vaultRoot, ont)
  }

  entities() {
    const list = readEntities(this.vaultRoot)
    const map = {}
    for (const e of list) map[e.id] = e
    return map
  }

  /** 添加或更新一个实体（按 id 覆盖）。 */
  upsertEntity(entity) {
    if (!entity?.id || !entity?.canonical || !entity?.type) {
      throw new Error('实体必须有 id / canonical / type')
    }
    const ont = this.readOntology()
    if (ont && !ont.classes?.[entity.type]) {
      throw new Error(`实体类型 "${entity.type}" 不在本体 classes 中`)
    }
    const all = readEntities(this.vaultRoot)
    const idx = all.findIndex((e) => e.id === entity.id)
    const next = { aliases: [], disambig: [], created: new Date().toISOString().slice(0, 10), ...entity }
    if (idx >= 0) all[idx] = next
    else all.push(next)
    // canonical 唯一性校验
    const map = Object.fromEntries(all.map((e) => [e.id, e]))
    const errs = checkCanonicalUniqueness(map)
    if (errs.length) {
      const err = new Error(`canonical 冲突：${errs.join('；')}`)
      err.code = 'CANONICAL'
      throw err
    }
    writeEntities(this.vaultRoot, all)
    return next
  }

  /** 读全部断言（M0 全量；M1 改增量）。 */
  async allClaims() {
    const shards = listClaimShards(this.vaultRoot)
    const out = []
    for (const f of shards) {
      await readJsonl(f, (rec) => { out.push(rec) })
    }
    // 同一 id 取 asserted_at 最新那条（append-only 模型）
    const latest = new Map()
    for (const c of out) {
      const prev = latest.get(c.id)
      if (!prev || String(c.t?.asserted_at) > String(prev.t?.asserted_at)) {
        latest.set(c.id, c)
      }
    }
    return [...latest.values()]
  }

  /** 写入一条断言（过闸门）。 */
  async assert(input) {
    const shapeErrs = validateClaimShape({
      ...input,
      status: input.status ?? 'asserted',
      pages: input.pages ?? [],
      supersedes: input.supersedes ?? [],
    })
    if (shapeErrs.length) {
      const err = new Error(`断言形状不合法：${shapeErrs.join('；')}`)
      err.code = 'CLAIM_SHAPE'
      err.details = shapeErrs
      throw err
    }
    const ont = this.readOntology()
    if (!ont) throw new Error('库未初始化：缺少 ontology.yaml')
    const entities = this.entities()
    const ontErrs = validateAgainstOntology(input, entities, ont)
    if (ontErrs.length) {
      const err = new Error(`本体校验未过：${ontErrs.join('；')}`)
      err.code = 'ONTOLOGY'
      err.details = ontErrs
      throw err
    }
    const claim = createClaim(input)

    // 取代链无环
    if (claim.supersedes.length) {
      const all = await this.allClaims()
      const cand = [...all.filter((c) => c.id !== claim.id), claim]
      const cyc = checkSupersedeAcyclic(cand)
      if (cyc.length) {
        const err = new Error(`取代链成环：${cyc.join('；')}`)
        err.code = 'SUPERSEDE_CYCLE'
        throw err
      }
    }

    const shard = claimShardPath(this.vaultRoot, claim.id, claim.t.asserted_at)
    appendJsonl(shard, claim)

    // 把被取代的旧断言状态改为 superseded（追加一条记录）
    for (const oldId of claim.supersedes) {
      await this.markSuperseded(oldId, claim.id)
    }

    // 冲突检测：同主语同谓词不同宾语
    const all = await this.allClaims()
    const conflictResult = detectConflicts(claim, all.filter((c) => c.id !== claim.id), ont)
    if (conflictResult.kind) {
      const rec = makeConflictRecord(claim, conflictResult)
      const conflictDir = path.join(this.P.review, 'conflicts')
      fs.mkdirSync(conflictDir, { recursive: true })
      fs.writeFileSync(path.join(conflictDir, `${rec.id}.json`), JSON.stringify(rec, null, 2), 'utf8')
      claim._conflict = { kind: conflictResult.kind, recordId: rec.id }
    }

    // 钩子 1：写入后（查重 + 入队）
    const { afterWrite } = await import('./hooks.js')
    claim._afterWrite = await afterWrite(this, claim)

    // P2：断言写入后记录 changeset 与 claimsHash；审计失败保留已成功写入的断言并显式返回警告。
    try {
      const { recordChangeset } = await import('./changesets.js')
      const { claimsVersionHash } = await import('./version-state.js')
      const all = await this.allClaims()
      const changeset = recordChangeset(this.vaultRoot, {
        actor: 'agent:wiki.assert',
        intent: '新增断言（已过本体闸门）',
        status: 'applied',
        claimOps: [{ op: 'assert', claim: claim.id, supersedes: claim.supersedes }],
        result: { claimId: claim.id },
        state: { claimsHash: claimsVersionHash(all), ontologyVersion: this.readOntology()?.version ?? null },
      })
      claim._changeset = { id: changeset.id, seq: changeset.seq }
    } catch (error) {
      claim._changesetError = error.message
    }

    return claim
  }

  /** 只校验不写盘：给「提案」用，保证进队列前断言已经能过闸门。 */
  validateClaim(input) {
    const draft = {
      ...input,
      status: input.status ?? 'asserted',
      supersedes: input.supersedes ?? [],
      pages: input.pages ?? [],
    }
    const shapeErrs = validateClaimShape(draft)
    if (shapeErrs.length) {
      const err = new Error(`断言形状不合法：${shapeErrs.join('；')}`)
      err.code = 'CLAIM_SHAPE'
      err.details = shapeErrs
      throw err
    }
    const ont = this.readOntology()
    if (!ont) throw new Error('库未初始化：缺少 ontology.yaml')
    const ontErrs = validateAgainstOntology(input, this.entities(), ont)
    if (ontErrs.length) {
      const err = new Error(`本体校验未过：${ontErrs.join('；')}`)
      err.code = 'ONTOLOGY'
      err.details = ontErrs
      throw err
    }
    return createClaim(draft)
  }

  async markSuperseded(oldClaimId, byClaimId) {
    const shards = listClaimShards(this.vaultRoot)
    for (const f of shards) {
      let found = null
      await readJsonl(f, (rec) => {
        if (rec.id === oldClaimId) found = rec
      })
      if (found) {
        const updated = {
          ...found,
          status: CLAIM_STATUS.SUPERSEDED,
          superseded_by: byClaimId,
          t: { ...found.t, asserted_at: new Date().toISOString() },
        }
        appendJsonl(f, updated)
        return
      }
    }
  }

  /** 人工接受 reverify 提案后追加复验时间；保留同一断言 ID 与全部历史。 */
  async markVerified(claimId, note = null) {
    for (const f of listClaimShards(this.vaultRoot)) {
      let found = null
      await readJsonl(f, (rec) => { if (rec.id === claimId) found = rec })
      if (!found) continue
      const now = new Date().toISOString()
      const updated = {
        ...found,
        t: { ...found.t, asserted_at: now, last_verified_at: now },
        verify_note: note,
      }
      appendJsonl(f, updated)
      const { recordChangeset } = await import('./changesets.js')
      const { claimsVersionHash } = await import('./version-state.js')
      recordChangeset(this.vaultRoot, {
        actor: 'human:review',
        intent: '人工复核断言与当前证据',
        status: 'applied',
        claimOps: [{ op: 'verify', targetId: claimId, reason: note }],
        result: { claimId, lastVerifiedAt: now },
        state: { claimsHash: claimsVersionHash(await this.allClaims()), ontologyVersion: this.readOntology()?.version ?? null },
      })
      return updated
    }
    throw new Error('断言不存在：' + claimId)
  }

  /** 追加一条「已撤回」记录（同 id 新状态），不物理删除。 */
  async markRetired(claimId, note = null) {
    const shards = listClaimShards(this.vaultRoot)
    for (const f of shards) {
      let found = null
      await readJsonl(f, (rec) => {
        if (rec.id === claimId) found = rec
      })
      if (found) {
        const updated = {
          ...found,
          status: CLAIM_STATUS.RETIRED,
          retired_reason: note,
          t: { ...found.t, asserted_at: new Date().toISOString() },
        }
        appendJsonl(f, updated)
        try {
          const { recordChangeset } = await import('./changesets.js')
          const { claimsVersionHash } = await import('./version-state.js')
          const all = await this.allClaims()
          recordChangeset(this.vaultRoot, {
            actor: 'human:review',
            intent: '人工接受撤回断言',
            status: 'applied',
            claimOps: [{ op: 'retract', targetId: claimId, reason: note }],
            result: { claimId, status: 'retired' },
            state: { claimsHash: claimsVersionHash(all), ontologyVersion: this.readOntology()?.version ?? null },
          })
        } catch { /* 撤回已落盘；健康扫描仍会显示，不因审计故障回滚 */ }
        return updated
      }
    }
    throw new Error('断言不存在：' + claimId)
  }

  /** 退休一个伪实体：标记 retired=true，其参与的全部当前断言退休（不物理删除任何记录）。
   *  只应在人工接受清理提案后由 reviewAccept 调用；Agent 不得直接调用。
   */
  async retireEntity(entityId, note = null) {
    const all = readEntities(this.vaultRoot)
    const idx = all.findIndex((e) => e.id === entityId)
    if (idx < 0) throw new Error('实体不存在：' + entityId)
    all[idx] = { ...all[idx], retired: true, retired_reason: note ?? '伪实体清理', retired_at: new Date().toISOString() }
    writeEntities(this.vaultRoot, all)
    // 该实体参与的当前断言一并退休
    const claims = await this.allClaims()
    let retiredClaims = 0
    for (const c of claims) {
      if (!['asserted', 'contested'].includes(c.status)) continue
      if (c.s === entityId || c.o === entityId) {
        try { await this.markRetired(c.id, note ?? '伪实体清理'); retiredClaims++ } catch { /* 已不存在的忽略 */ }
      }
    }
    return { entityId, retiredClaims }
  }

  /** 合并两个同物多名实体：aliases 并入目标，源实体参与断言重指向目标，源实体退休。
   *  同样只在人工接受合并提案后调用。
   */
  async mergeEntities(sourceId, targetId, note = null) {
    if (sourceId === targetId) throw new Error('不能合并到自身')
    const all = readEntities(this.vaultRoot)
    const src = all.find((e) => e.id === sourceId)
    const tgt = all.find((e) => e.id === targetId)
    if (!src || !tgt) throw new Error('源或目标实体不存在')
    const aliases = new Set([...(tgt.aliases ?? []), src.canonical, ...(src.aliases ?? [])])
    const tgtIdx = all.findIndex((e) => e.id === targetId)
    all[tgtIdx] = { ...tgt, aliases: [...aliases].filter((a) => a && a !== tgt.canonical) }
    writeEntities(this.vaultRoot, all)
    // 重指向源实体参与的当前断言：为每条生成一条指向目标的新断言并取代旧断言
    const claims = await this.allClaims()
    let redirected = 0
    for (const c of claims) {
      if (!['asserted', 'contested'].includes(c.status)) continue
      const hitS = c.s === sourceId
      const hitO = c.o === sourceId
      if (!hitS && !hitO) continue
      const next = { ...c, s: hitS ? targetId : c.s, o: hitO ? targetId : c.o, supersedes: [c.id], t: { ...c.t, asserted_at: new Date().toISOString() } }
      delete next.id
      delete next._conflict
      delete next._afterWrite
      try { await this.assert(next); redirected++ } catch { /* 闸门拒的留旧 */ }
    }
    await this.retireEntity(sourceId, note ?? `合并到 ${targetId}`)
    return { sourceId, targetId, redirected }
  }

  /** 重建搜索索引：页面派生物落盘（v4）；断言/实体文档从真相构建（加载时同口径现算）。 */
  async rebuildIndex() {
    const idx = new SearchIndex()
    // 页面：扫 wiki/ 下的 .md
    const wikiDir = this.P.wiki
    if (fs.existsSync(wikiDir)) {
      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name)
          if (ent.isDirectory()) walk(full)
          else if (ent.isFile() && ent.name.endsWith('.md')) {
            const rel = path.relative(this.vaultRoot, full).replace(/\\/g, '/')
            // 导航文件不是知识内容，不进快查（避免 index.full.md 污染检索结果）
            if (rel === 'wiki/index.md' || rel === 'wiki/index.full.md') continue
            // P1 瘦身：实体页是断言的渲染视图，知识已由 entity+claim 文档承载，不再重复索引
            if (rel.startsWith('wiki/entities/')) continue
            const text = fs.readFileSync(full, 'utf8')
            const title = (text.match(/^#\s+(.+)$/m) ?? [])[1] ?? ent.name
            // frontmatter 是机器元数据（type/created/rendered_at…），不是知识内容，剥离后再索引
            const bodyText = text.replace(/^---[\s\S]*?---\s*/, '')
            idx.add(makeDoc({
              id: `page:${rel}`,
              kind: 'page',
              title,
              body: bodyText.slice(0, 2000),
              ref: { path: rel },
            }))
          }
        }
      }
      walk(wikiDir)
    }
    // 断言/实体搜索文档：与加载时现算共用 addTruthDocs，保证口径一致
    addTruthDocs(idx, this.entities(), await this.allClaims())
    saveIndex(this.vaultRoot, idx)
    return { docs: idx.docs.size }
  }

  loadSearchIndex() {
    return loadIndex(this.vaultRoot)
  }

  /** 渲染：把所有实体页 + index.md 重写一遍。 */
  async renderAll() {
    const entities = this.entities()
    const claims = await this.allClaims()
    const written = []
    for (const e of Object.values(entities)) {
      const f = writeEntityPage(this.vaultRoot, e, claims, entities)
      written.push(f)
    }
    writeIndex(this.vaultRoot, entities)
    // 把 claim.pages 字段补回（让断言知道自己被渲染到哪）
    // M0 简化：不回写（append-only，避免噪音）；页面锚点已足够回填。
    const result = { pages: written.length + 1 }
    try {
      const [{ recordChangeset }, { claimsVersionHash, renderVersionHash }] = await Promise.all([
        import('./changesets.js'),
        import('./version-state.js'),
      ])
      const claimsHash = claimsVersionHash(claims)
      const changeset = recordChangeset(this.vaultRoot, {
        actor: 'agent:renderer',
        intent: '重建 Wiki 页面派生物',
        status: 'observed',
        result,
        state: {
          claimsHash,
          renderClaimsHash: claimsHash,
          renderHash: renderVersionHash(this.vaultRoot),
          ontologyVersion: this.readOntology()?.version ?? null,
        },
      })
      result.changesetId = changeset.id
      result.seq = changeset.seq
    } catch (error) {
      result.changesetError = error.message
    }
    return result
  }

  /** 体检：返回健康指标。 */
  async health() {
    const entities = this.entities()
    const claims = await this.allClaims()
    const pagesDir = this.P.wiki
    let pageCount = 0
    if (fs.existsSync(pagesDir)) {
      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name)
          if (ent.isDirectory()) walk(full)
          else if (ent.isFile() && ent.name.endsWith('.md')) pageCount++
        }
      }
      walk(pagesDir)
    }
    // 孤岛 = 没有任何入链 wikilink 的实体页（粗算）
    const inlinks = new Map()
    if (fs.existsSync(pagesDir)) {
      const wikiLinkRe = /\[\[([^\]|#]+)/g
      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name)
          if (ent.isDirectory()) walk(full)
          else if (ent.isFile() && ent.name.endsWith('.md')) {
            const text = fs.readFileSync(full, 'utf8')
            let m
            while ((m = wikiLinkRe.exec(text)) !== null) {
              const tgt = m[1].trim().split('/').pop()
              inlinks.set(tgt, (inlinks.get(tgt) ?? 0) + 1)
            }
          }
        }
      }
      walk(pagesDir)
    }
    const orphans = Object.values(entities).filter((e) => {
      const slug = slugify(e.canonical)
      return !inlinks.has(slug)
    })
    // 断言密度
    const totalClaims = claims.length
    const totalPages = pageCount
    const density = totalPages ? (totalClaims / totalPages).toFixed(2) : '0'
    return {
      pages: totalPages,
      entities: Object.keys(entities).length,
      claims: totalClaims,
      orphanPages: orphans.length,
      claimDensityPerPage: Number(density),
      ontologyVersion: this.readOntology()?.version ?? null,
      lastHealthCheck: new Date().toISOString(),
    }
  }
}

/** 实体对应的页面相对路径（与 render.js 的目录规则一致）。 */
function pagePathForEntity(entity) {
  const t = String(entity.type || '').toLowerCase()
  const dir = t === 'concept' || t === 'theory' ? 'concepts' : 'entities'
  return `wiki/${dir}/${slugify(entity.canonical)}.md`
}

function defaultPurpose() {  return `# 项目目标

## 研究问题

（待填：本库要回答的核心问题）

## 范围

**研究范围：**

**非研究范围：**

## 当前状态

（由 Agent 与使用者共同维护）
`
}

/** 打开或初始化一个 vault。 */
export function openVault(vaultRoot, { autoInit = false } = {}) {
  const wiki = new Wiki(vaultRoot)
  if (!wiki.isInitialized() && autoInit) wiki.init()
  return wiki
}
