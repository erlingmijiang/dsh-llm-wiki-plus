// 知识库结构体检：只做机器可判定的问题，零 LLM 成本。
// 语义缺口（该写而没写的东西）交给 gap-scan.js，必须显式开启。
import fs from 'node:fs'
import path from 'node:path'
import { vaultPaths } from './store.js'
import { pagePathForEntity } from './page-path.js'
import { findEvidenceSource } from './source-layout.js'
import { deriveVisibility, normalizeClaimTime, parseTime } from './time.js'
import { listNotes } from './notes-index.js'

const LINK_RE = /\[\[([^\]|#]+)/g
const INDEX_SECTION_RE = /^##\s+(\S+)\s+\((\d+)\)\s*$/gm
const TEXT_SOURCE_EXT = new Set(['.md', '.markdown', '.txt', '.json', '.jsonl', '.yaml', '.yml', '.csv', '.tsv'])

// notes 扫描器后续可直接复用这些 kind；本模块 P1 不主动扫描 notes。
export const LINT_KINDS = Object.freeze({
  CLAIM_STALE: 'claim_stale',
  EVIDENCE_VERSION_STALE: 'evidence_version_stale',
  EVIDENCE_SOURCE_RETRACTED: 'evidence_source_retracted',
  QUOTE_MISSING: 'quote_missing',
  CLAIM_TIME_OVERLAP: 'claim_time_overlap',
  SUPERSEDE_CHAIN_BROKEN: 'supersede_chain_broken',
  NOTE_UNCLASSIFIED: 'note_unclassified',
  NOTE_ROOT_FILE: 'note_root_file',
})

function listMdPages(wikiDir) {
  const out = []
  if (!fs.existsSync(wikiDir)) return out
  const walk = (dir) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) { walk(full); continue }
      if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) {
        out.push(path.relative(wikiDir, full).replace(/\\/g, '/'))
      }
    }
  }
  walk(wikiDir)
  return out
}

function readText(file) {
  try { return fs.readFileSync(file, 'utf8') } catch { return '' }
}

function registryKey(value) {
  return String(value).trim().replace(/\\/g, '/').replace(/^\.\//, '')
}

function registryAliases(rec) {
  if (!rec || typeof rec !== 'object') return []
  const values = [rec.source_id, rec.sourceId, rec.logical_id, rec.logicalId, rec.logical, rec.src, rec.path]
  if (!values.some(Boolean) && rec.id) values.push(rec.id)
  return values.filter((v) => typeof v === 'string' && v).map(registryKey)
}

function versionHash(rec) {
  return rec?.version_hash ?? rec?.versionHash ?? rec?.hash ?? null
}

function currentVersionHash(rec) {
  return rec?.current_version_hash ?? rec?.currentVersionHash ?? rec?.current_hash ?? rec?.currentHash ?? null
}

function isRetracted(rec) {
  return rec?.retracted === true || rec?.status === 'retracted' || Boolean(rec?.retracted_at ?? rec?.retractedAt)
}

/**
 * 读取 sources/manifest.jsonl 或常见 .wiki 源登记。记录不全时保留未知，不猜版本状态。
 * 返回 aliases -> { currentVersionHash, sourceRetracted, retractedVersions }。
 */
function readSourceRegistry(vaultRoot) {
  const registry = new Map()
  const files = [
    'sources/manifest.jsonl',
    '.wiki/sources.jsonl',
    '.wiki/sources.json',
    '.wiki/source-manifest.jsonl',
    '.wiki/sources/manifest.jsonl',
  ]
  const records = []
  const parse = (file, text) => {
    if (file.endsWith('.jsonl')) {
      for (const line of text.split(/\r?\n/)) {
        if (!line.trim()) continue
        try { records.push(JSON.parse(line)) } catch { /* 坏登记不能阻断其它 lint */ }
      }
      return
    }
    try {
      const doc = JSON.parse(text)
      if (Array.isArray(doc)) records.push(...doc)
      else if (Array.isArray(doc?.sources)) records.push(...doc.sources)
      else if (doc && typeof doc === 'object' && !registryAliases(doc).length
        && !versionHash(doc) && !currentVersionHash(doc)) {
        for (const [id, value] of Object.entries(doc)) {
          if (value && typeof value === 'object') records.push({ source_id: id, ...value })
        }
      } else if (doc) records.push(doc)
    } catch { /* 同上：不可解析即不可判定 */ }
  }
  for (const rel of files) {
    const file = path.join(vaultRoot, rel)
    if (fs.existsSync(file)) parse(file, readText(file))
  }
  const sourceDir = path.join(vaultRoot, '.wiki', 'sources')
  if (fs.existsSync(sourceDir)) {
    let entries = []
    try { entries = fs.readdirSync(sourceDir, { withFileTypes: true }) } catch { /* 忽略不可读目录 */ }
    for (const ent of entries) {
      if (ent.isFile() && ent.name.endsWith('.json') && ent.name !== 'manifest.json') {
        const file = path.join(sourceDir, ent.name)
        parse(file, readText(file))
      }
    }
  }

  const upsert = (rec, { defaultCurrent = true } = {}) => {
    const aliases = registryAliases(rec)
    if (!aliases.length) return null
    let entry = aliases.map((key) => registry.get(key)).find(Boolean)
    if (!entry) {
      entry = { currentVersionHash: null, sourceRetracted: false, retractedVersions: new Set() }
    }
    for (const key of aliases) registry.set(key, entry)
    const hash = versionHash(rec)
    const explicitCurrent = currentVersionHash(rec)
    if (explicitCurrent) entry.currentVersionHash = explicitCurrent
    else if (hash && (rec.current === true || defaultCurrent)) entry.currentVersionHash = hash
    if (isRetracted(rec)) {
      if (hash) entry.retractedVersions.add(hash)
      else entry.sourceRetracted = true
    }
    return entry
  }

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue
    const entry = upsert(rec)
    if (Array.isArray(rec.versions) && entry) {
      let lastHash = null
      for (const version of rec.versions) {
        if (!version || typeof version !== 'object') continue
        const merged = {
          source_id: rec.source_id ?? rec.sourceId ?? rec.logical_id ?? rec.logical ?? rec.src ?? rec.path,
          ...version,
        }
        upsert(merged, { defaultCurrent: false })
        if (versionHash(version)) lastHash = versionHash(version)
      }
      if (!entry.currentVersionHash && lastHash) entry.currentVersionHash = lastHash
    }
  }
  return registry
}

function evidenceRegistryEntry(registry, ev, resolvedSource = null) {
  const locatorPath = typeof ev?.locator === 'string' ? ev.locator.split('#')[0] : ''
  const aliases = [ev?.source_id, ev?.sourceId, ev?.src, ev?.path, locatorPath, resolvedSource]
  for (const value of aliases) {
    if (typeof value !== 'string' || !value) continue
    const entry = registry.get(registryKey(value))
    if (entry) return entry
  }
  return null
}

function evidenceRetracted(entry, ev) {
  if (!entry) return false
  if (entry.sourceRetracted) return true
  const referenced = ev?.version_hash ?? ev?.versionHash ?? ev?.hash
  return Boolean(referenced && entry.retractedVersions.has(referenced))
}

/** 只在 locator+quote 能定位到现存文本源时检查引文，避免和 source_missing 重报。 */
function quoteLocation(vaultRoot, ev, resolvedSource = null) {
  if (typeof ev?.locator !== 'string' || !ev.locator || typeof ev?.quote !== 'string' || !ev.quote.trim()) return null
  const hashAt = ev.locator.indexOf('#')
  const locatorPath = hashAt >= 0 ? ev.locator.slice(0, hashAt) : ev.locator
  const fragment = hashAt >= 0 ? ev.locator.slice(hashAt + 1) : ''
  // locator 有路径时以它为准；仅有 #fragment 或空路径时复用 ev.src 的解析结果。
  const resolved = locatorPath ? findEvidenceSource(vaultRoot, locatorPath) : resolvedSource
  if (!resolved || !TEXT_SOURCE_EXT.has(path.extname(resolved).toLowerCase())) return null
  const file = path.join(vaultRoot, resolved)
  let text = readText(file).replace(/\r\n?/g, '\n')
  const lines = text.split('\n')
  const lineRange = /^L(\d+)(?:-L?(\d+))?$/i.exec(fragment)
  if (lineRange) {
    const from = Math.max(1, Number(lineRange[1]))
    const to = Math.min(lines.length, Number(lineRange[2] ?? lineRange[1]))
    text = from <= to ? lines.slice(from - 1, to).join('\n') : ''
  } else {
    const section = /^§(\d+)$/.exec(fragment)
    if (section) {
      const headings = []
      lines.forEach((line, index) => { if (/^#{1,6}\s+/.test(line)) headings.push(index) })
      const nth = Number(section[1]) - 1
      if (nth >= 0 && nth < headings.length) {
        const start = headings[nth]
        const end = nth + 1 < headings.length ? headings[nth + 1] : lines.length
        text = lines.slice(start, end).join('\n')
      }
    }
  }
  return { text, quote: ev.quote.replace(/\r\n?/g, '\n').trim() }
}

function supersedeRefId(ref) {
  if (typeof ref === 'string') return ref
  if (ref && typeof ref === 'object') return ref.id ?? ref.claim ?? ref.claim_id ?? null
  return null
}

function stableValue(value) {
  if (value === undefined) return 'undefined'
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(stableValue).join(',')}]`
  return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableValue(value[key])}`).join(',')}}`
}

function validInterval(claim) {
  const t = normalizeClaimTime(claim).t
  let from = -Infinity
  let to = Infinity
  if (t.valid_from !== null && t.valid_from !== undefined) {
    from = parseTime(t.valid_from)
    if (from === null) return null
  }
  if (t.valid_to !== null && t.valid_to !== undefined) {
    to = parseTime(t.valid_to)
    if (to === null) return null
  }
  return from <= to ? { from, to } : null
}

/**
 * @param {import('./lib.js').Wiki} wiki
 * @returns {Promise<{counts: Record<string, number>, total: number, issues: Array, truncated: boolean}>}
 */
export async function lintVault(wiki, { limit = 200, now = new Date() } = {}) {
  const vaultRoot = wiki.vaultRoot
  const P = vaultPaths(vaultRoot)
  const entities = wiki.entities()
  const claims = (await wiki.allClaims()).map(normalizeClaimTime)
  const ont = wiki.readOntology()
  const sourceRegistry = readSourceRegistry(vaultRoot)
  const nowMs = parseTime(now) ?? Date.now()
  const counts = {}
  const issues = []
  let total = 0

  const hit = (kind, severity, message, extra = {}) => {
    counts[kind] = (counts[kind] ?? 0) + 1
    total++
    if (issues.length < limit) issues.push({ kind, severity, message, ...extra })
  }

  // 1. 断言本身、证据版本与引文
  const entityIds = new Set(Object.keys(entities))
  for (const c of claims) {
    if (!Array.isArray(c.ev) || c.ev.length === 0) {
      hit('claim_without_evidence', 'high', `断言 ${c.id} 没有证据`, { claim: c.id, s: c.s, p: c.p })
    } else {
      for (const [index, ev] of c.ev.entries()) {
        if (!ev?.src) {
          hit('claim_without_evidence', 'high', `断言 ${c.id} 的证据缺少 src`, { claim: c.id })
          continue
        }
        const sourcePath = findEvidenceSource(vaultRoot, ev.src)
        if (!sourcePath) {
          hit('evidence_source_missing', 'medium', `证据源不存在：${ev.src}`, { claim: c.id, src: ev.src })
        }
        const entry = evidenceRegistryEntry(sourceRegistry, ev, sourcePath)
        const referencedHash = ev.version_hash ?? ev.versionHash ?? ev.hash
        const currentHash = ev.current_version_hash ?? ev.currentVersionHash ?? entry?.currentVersionHash
        if (referencedHash && currentHash && referencedHash !== currentHash) {
          hit('evidence_version_stale', 'medium', `断言 ${c.id} 引用的不是当前证据版本：${ev.src}`, {
            claim: c.id, src: ev.src, evidence: index, version_hash: referencedHash, current_version_hash: currentHash,
          })
        }
        if (evidenceRetracted(entry, ev)) {
          hit('evidence_source_retracted', 'high', `断言 ${c.id} 的证据源已撤回：${ev.src}`, {
            claim: c.id, src: ev.src, evidence: index,
          })
        }
        const located = sourcePath ? quoteLocation(vaultRoot, ev, sourcePath) : null
        if (located && !located.text.includes(located.quote)) {
          hit('quote_missing', 'medium', `断言 ${c.id} 的引文在定位段落中不存在：${ev.locator}`, {
            claim: c.id, src: ev.src, evidence: index, locator: ev.locator,
          })
        }
      }
    }
    if (c.status === 'contested') {
      hit('contested_claim', 'low', `断言处于争议态：${c.id}`, { claim: c.id })
    }
    const active = c.status === 'asserted' || c.status === 'contested'
    const verifyAfterMs = parseTime(c.t?.verify_after)
    if (active && deriveVisibility(c) !== 'archived' && verifyAfterMs !== null && verifyAfterMs < nowMs) {
      hit('claim_stale', 'medium', `断言已到复验时间：${c.id}`, { claim: c.id, verify_after: c.t.verify_after })
    }
    const validToMs = parseTime(c.t?.valid_to)
    if (validToMs !== null && validToMs < nowMs && c.status === 'asserted') {
      hit('expired_claim', 'medium', `断言已过有效期：${c.id}`, { claim: c.id })
    }
    if (!entityIds.has(c.s)) {
      hit('claim_subject_missing', 'high', `断言主语实体不存在：${c.s}`, { claim: c.id })
    }
    if (typeof c.o === 'string' && c.o.startsWith('ent_') && !entityIds.has(c.o)) {
      hit('claim_object_missing', 'high', `断言宾语实体不存在：${c.o}`, { claim: c.id })
    }
  }

  // 取代链只报可判定的缺失目标；成环仍由 ontology 检查负责。
  const claimIds = new Set(claims.map((c) => c.id).filter(Boolean))
  for (const c of claims) {
    for (const ref of c.supersedes ?? []) {
      const id = supersedeRefId(ref)
      if (id && !claimIds.has(id)) {
        hit('supersede_chain_broken', 'high', `断言 ${c.id} 取代的前置断言不存在：${id}`, { claim: c.id, missing: id })
      }
    }
    const by = supersedeRefId(c.superseded_by)
    if (by && !claimIds.has(by)) {
      hit('supersede_chain_broken', 'high', `断言 ${c.id} 的后继断言不存在：${by}`, { claim: c.id, missing: by })
    }
  }

  // 同 (s,p,q) 的当前 asserted 断言，有效区间重叠且宾语不同才报冲突。
  const timeGroups = new Map()
  for (const c of claims) {
    if (c.status !== 'asserted' || deriveVisibility(c) !== 'current') continue
    const interval = validInterval(c)
    if (!interval) continue
    const key = stableValue([c.s, c.p, c.q ?? null])
    if (!timeGroups.has(key)) timeGroups.set(key, [])
    timeGroups.get(key).push({ claim: c, interval, object: stableValue(c.o) })
  }
  for (const group of timeGroups.values()) {
    for (let i = 0; i < group.length; i++) {
      for (let j = i + 1; j < group.length; j++) {
        const a = group[i]
        const b = group[j]
        if (a.object === b.object) continue
        if (Math.max(a.interval.from, b.interval.from) > Math.min(a.interval.to, b.interval.to)) continue
        hit('claim_time_overlap', 'high', `当前断言有效区间重叠且宾语不同：${a.claim.id} / ${b.claim.id}`, {
          claims: [a.claim.id, b.claim.id], s: a.claim.s, p: a.claim.p, q: a.claim.q ?? null,
        })
      }
    }
  }

  // 2. 实体 vs 本体 vs 页面
  const typeCounts = {}
  const canonicalSeen = new Map()
  for (const e of Object.values(entities)) {
    const lower = String(e.type ?? 'unknown').toLowerCase()
    typeCounts[lower] = (typeCounts[lower] ?? 0) + 1
    const pageRel = pagePathForEntity(e)
    if (!fs.existsSync(path.join(vaultRoot, pageRel))) {
      hit('entity_page_missing', 'medium', `实体缺少页面：${e.canonical}（应为 ${pageRel}）`, { entity: e.id, path: pageRel })
    }
    if (ont?.classes && !Object.keys(ont.classes).includes(e.type)) {
      hit('entity_type_unknown', 'medium', `实体类型不在本体里：${e.type}（${e.canonical}）`, { entity: e.id })
    }
    const key = String(e.canonical ?? '').normalize('NFKC').trim().toLowerCase()
    if (key) {
      if (!canonicalSeen.has(key)) canonicalSeen.set(key, [])
      canonicalSeen.get(key).push(e.id)
    }
  }
  for (const [canonical, ids] of canonicalSeen) {
    if (ids.length > 1) hit('duplicate_canonical', 'high', `同名实体 ${ids.length} 个：${canonical}`, { ids })
  }

  // 3. 本体外谓词
  if (ont?.properties) {
    const known = new Set(Object.keys(ont.properties))
    const seenPred = new Set()
    for (const c of claims) {
      if (seenPred.has(c.p)) continue
      seenPred.add(c.p)
      if (!known.has(c.p)) hit('predicate_unknown', 'medium', `谓词不在本体里：${c.p}`, { predicate: c.p })
    }
  }

  // 4. 页面链接：断链 / 孤儿页 / 索引漂移
  const pages = listMdPages(P.wiki)
  const pageSet = new Set(pages)
  const slugSet = new Set()
  for (const rel of pages) {
    const noExt = rel.replace(/\.md$/i, '')
    slugSet.add(noExt)
    slugSet.add(noExt.split('/').pop())
  }
  // 指向 notes/ 下真实笔记的 wikilink 在 Obsidian 里可解析，不算断链；
  // 只放宽「是否断链」判定，入链统计仍只记 wiki 页面。
  const notePathSet = new Set()
  const noteBaseSet = new Set()
  try {
    for (const rec of listNotes(vaultRoot, { includeDetached: false })) {
      if (!rec?.path || rec.status === 'detached') continue
      if (!fs.existsSync(path.join(vaultRoot, rec.path))) continue
      const noExt = rec.path.replace(/\.md$/i, '')
      notePathSet.add(noExt)
      noteBaseSet.add(noExt.split('/').pop())
    }
  } catch { /* 笔记索引不可用时不放宽解析 */ }
  const inbound = new Map(pages.map((p) => [p, 0]))
  for (const rel of pages) {
    const text = readText(path.join(P.wiki, rel))
    LINK_RE.lastIndex = 0
    let m
    while ((m = LINK_RE.exec(text))) {
      const target = m[1].trim()
      if (!target) continue
      const cleaned = target.replace(/\.md$/i, '')
      const exists = pageSet.has(target) || pageSet.has(cleaned + '.md') || slugSet.has(cleaned)
      if (!exists) {
        if (notePathSet.has(cleaned) || noteBaseSet.has(cleaned)) continue
        hit('broken_wikilink', 'medium', `断链：${rel} → [[${target}]]`, { page: rel, target })
        continue
      }
      const resolved = pageSet.has(cleaned + '.md') ? cleaned + '.md' : target
      if (inbound.has(resolved) && resolved !== rel) inbound.set(resolved, inbound.get(resolved) + 1)
    }
  }
  const isIndex = (rel) => /^index(\.full)?\.md$/i.test(rel)
  for (const [rel, n] of inbound) {
    if (n === 0 && !isIndex(rel)) hit('orphan_page', 'low', `页面没有任何入链：${rel}`, { page: rel })
  }

  const indexPath = path.join(P.wiki, 'index.md')
  if (fs.existsSync(indexPath)) {
    const text = readText(indexPath)
    INDEX_SECTION_RE.lastIndex = 0
    let m
    while ((m = INDEX_SECTION_RE.exec(text))) {
      const declared = Number(m[2])
      const actual = typeCounts[m[1]] ?? 0
      if (declared !== actual) {
        hit('index_drift', 'medium', `index.md 里 ${m[1]} 标了 ${declared}，实际 ${actual}`, { type: m[1], declared, actual })
      }
    }
    const declaredTypes = new Set()
    INDEX_SECTION_RE.lastIndex = 0
    while ((m = INDEX_SECTION_RE.exec(text))) declaredTypes.add(m[1])
    for (const t of Object.keys(typeCounts)) {
      if (!declaredTypes.has(t)) hit('index_drift', 'medium', `index.md 缺少类型小节：${t}`, { type: t })
    }
  } else {
    hit('index_drift', 'high', 'wiki/index.md 不存在，需要重建索引')
  }

  return { counts, total, issues, truncated: total > issues.length }
}
