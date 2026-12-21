// 快查索引：内存倒排 + 中文二元组分词。
// 落盘 .wiki/search-index.json，可重建。
//
// P1 瘦身（v4）：索引文件只持久化「页面派生物」（wiki/ 渲染页的文档与倒排）；
// 断言/实体的搜索文档本就是真相数据（claims/entities）的派生物，加载时从真相现算，
// 不再重复落盘。正文一律不进索引文件。后续接 SQLite FTS5 时只换后端，对外接口不变。

import fs from 'node:fs'
import path from 'node:path'
import { vaultPaths, listClaimShards, readEntities } from './store.js'
import { deriveVisibility } from './time.js'

const CJK = /[㐀-鿿]/

/** 把文本切成检索 token：英文/数字按词，中文按二元组。 */
export function tokenize(text) {
  if (!text) return []
  const tokens = new Set()
  // 先抓连续的「拉丁字母+数字」段
  const latinRe = /[A-Za-z0-9][A-Za-z0-9_\-\.]*/g
  let m
  while ((m = latinRe.exec(text)) !== null) {
    const w = m[0].toLowerCase()
    if (w.length >= 2) tokens.add(w)
  }
  // 中文二元组：把连续 CJK 段拆成 bigram
  const cjkRe = /[㐀-鿿]+/g
  while ((m = cjkRe.exec(text)) !== null) {
    const seg = m[0]
    if (seg.length === 1) tokens.add(seg)
    else {
      for (let i = 0; i < seg.length - 1; i++) {
        tokens.add(seg.slice(i, i + 2))
      }
    }
  }
  return [...tokens]
}

/** 单条可索引文档。kind: 'claim' | 'page' | 'entity' | 'raw' */
export function makeDoc({ id, kind, title, body, ref }) {
  return { id, kind, title: title ?? '', body: body ?? '', ref: ref ?? null }
}

/** 落盘用的短摘要：折叠空白后取前 160 字符（索引不再存整段正文）。 */
export function snippetOf(body) {
  return String(body ?? '').replace(/\s+/g, ' ').trim().slice(0, 160)
}

/** kind 由文档 id 前缀派生（claim:/entity:/page:/raw:），落盘不重复存。 */
export function docKind(id) {
  return String(id).split(':')[0]
}

/** 从真相数据（实体表 + 断言列表）构建搜索文档。rebuild 与 load 共用，保证口径一致。 */
export function addTruthDocs(idx, entities, claims) {
  for (const e of Object.values(entities)) {
    // P3 归档：archived 实体不进快查（压缩产物，可重建恢复）。
    if (e.archived === true) continue
    idx.add(makeDoc({
      id: `entity:${e.id}`,
      kind: 'entity',
      title: e.canonical,
      body: [e.summary ?? '', ...(e.aliases ?? [])].join('\n'),
      ref: { entity: e.id, type: e.type },
    }))
  }
  for (const c of claims) {
    // P3 归档：visibility=archived 的断言不进快查；history 维持原有行为。
    if (deriveVisibility(c) === 'archived') continue
    const subj = entities[c.s]?.canonical ?? c.s
    const obj = typeof c.o === 'string' && c.o.startsWith('ent_')
      ? (entities[c.o]?.canonical ?? c.o)
      : String(c.o)
    idx.add(makeDoc({
      id: `claim:${c.id}`,
      kind: 'claim',
      title: `${subj} ${c.p} ${obj}`,
      // 只索引限定条件；证据源路径检索由原文旁路（wiki_search scope=raw）承担
      body: JSON.stringify(c.q ?? {}),
      ref: { claim: c.id, s: c.s, p: c.p, o: c.o, status: c.status },
    }))
  }
}

/** 同步读全部断言（同 id 取 asserted_at 最新）。与 Wiki.allClaims 口径一致，供加载时现算。 */
export function readClaimsSync(vaultRoot) {
  const out = []
  for (const f of listClaimShards(vaultRoot)) {
    let text = ''
    try { text = fs.readFileSync(f, 'utf8') } catch { continue }
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue
      try { out.push(JSON.parse(line)) } catch { /* 坏行跳过，与异步读一致 */ }
    }
  }
  const latest = new Map()
  for (const c of out) {
    if (!c?.id) continue
    const prev = latest.get(c.id)
    if (!prev || String(c.t?.asserted_at) > String(prev.t?.asserted_at)) latest.set(c.id, c)
  }
  return [...latest.values()]
}

/** 加载时从真相现算断言/实体搜索文档（v4：这部分不落盘）。 */
export function hydrateTruthDocs(vaultRoot, idx) {
  const entities = {}
  for (const e of readEntities(vaultRoot)) entities[e.id] = e
  addTruthDocs(idx, entities, readClaimsSync(vaultRoot))
}

export class SearchIndex {
  constructor() {
    this.docs = new Map()         // id -> doc
    this.postings = new Map()     // token -> Set(docId)
    this.titleTokens = new Map()  // id -> Set(token)（标题命中加权用）
    this.df = new Map()           // token -> docFreq
    this.totalLen = 0
  }

  add(doc) {
    if (this.docs.has(doc.id)) this.remove(doc.id)
    const text = `${doc.title}\n${doc.body}`
    const tokens = tokenize(text)
    doc.snippet = doc.snippet ?? snippetOf(doc.body)
    doc.len = tokens.length
    this.docs.set(doc.id, doc)
    this.titleTokens.set(doc.id, new Set(tokenize(doc.title)))
    this.totalLen += tokens.length
    for (const t of tokens) {
      if (!this.postings.has(t)) this.postings.set(t, new Set())
      this.postings.get(t).add(doc.id)
    }
  }

  remove(id) {
    if (!this.docs.has(id)) return
    this.docs.delete(id)
    this.titleTokens.delete(id)
    // postings 里的 id 在查询时会被过滤，不必立刻清（M0 简化）
  }

  clear() {
    this.docs.clear()
    this.postings.clear()
    this.titleTokens.clear()
    this.df.clear()
    this.totalLen = 0
  }

  /** 查询：返回按分数排序的命中列表。
   *  打分 = Σ idf(token) ×（标题命中×2）× 协同因子（覆盖查询词比例）。
   *  协同因子防止「单个高 IDF 泛词」压过「精确实体名命中」；标题加权让实体名/页名命中更强。 */
  search(query, { limit = 20, kinds = null } = {}) {
    const qTokens = tokenize(query)
    if (!qTokens.length) return []
    const scores = new Map()
    const matched = new Map()
    for (const t of qTokens) {
      const set = this.postings.get(t)
      if (!set) continue
      const idf = Math.log(1 + this.docs.size / set.size)
      for (const id of set) {
        if (!this.docs.has(id)) continue
        const doc = this.docs.get(id)
        if (kinds && !kinds.includes(doc.kind)) continue
        const inTitle = this.titleTokens.get(id)?.has(t) ?? false
        const s = (scores.get(id) ?? 0) + idf * (inTitle ? 2 : 1)
        scores.set(id, s)
        matched.set(id, (matched.get(id) ?? 0) + 1)
      }
    }
    const qLower = query.toLowerCase()
    const hits = [...scores.entries()]
      .map(([id, score]) => {
        const doc = this.docs.get(id)
        let s = score * ((matched.get(id) ?? 0) / qTokens.length)
        // 整个查询串出现在标题里：强信号，一次性加分
        if (doc.title.toLowerCase().includes(qLower)) s += 5
        return { doc, score: s }
      })
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
    return hits
  }

  /** v4 落盘：只持久化页面文档 [id, title, snippet] 与页面倒排（差值编码）。
   *  断言/实体文档加载时从真相现算（addTruthDocs），不重复落盘。 */
  toJSON() {
    const pages = [...this.docs.values()].filter((d) => (d.kind ?? docKind(d.id)) === 'page')
    const indexOf = new Map(pages.map((d, i) => [d.id, i]))
    const postings = {}
    for (const [t, set] of this.postings) {
      const idxs = []
      for (const id of set) {
        const i = indexOf.get(id)
        if (i !== undefined) idxs.push(i)
      }
      if (!idxs.length) continue
      idxs.sort((a, b) => a - b)
      postings[t] = idxs.map((v, k) => (k ? v - idxs[k - 1] : v))
    }
    return {
      v: 4,
      savedAt: new Date().toISOString(),
      pages: pages.map((d) => [d.id, d.title, d.snippet ?? snippetOf(d.body)]),
      postings,
    }
  }

  static fromJSON(json) {
    const idx = new SearchIndex()
    // v4：页面文档 + 差值 postings（断言/实体由 loadIndex 现算补齐）
    if (json?.v === 4 && Array.isArray(json.pages)) {
      const ids = json.pages.map((d) => d[0])
      for (const [id, title, snippet] of json.pages) {
        const doc = { id, kind: 'page', title: title ?? '', body: '', snippet: snippet ?? '', ref: { path: id.slice(5) } }
        idx.docs.set(id, doc)
        idx.titleTokens.set(id, new Set(tokenize(doc.title)))
      }
      for (const [t, delta] of Object.entries(json.postings ?? {})) {
        const set = new Set()
        let cur = 0
        for (let k = 0; k < (delta ?? []).length; k++) {
          cur += delta[k]
          const id = ids[cur]
          if (id !== undefined && idx.docs.has(id)) set.add(id)
        }
        if (set.size) {
          idx.postings.set(t, set)
          idx.df.set(t, set.size)
        }
      }
      return idx
    }
    // v3：全量紧凑数组 + 差值 postings（读取兼容）
    if (json?.v === 3 && Array.isArray(json.docs)) {
      const ids = json.docs.map((d) => d[0])
      for (const [id, title, ref, snippet] of json.docs) {
        const kind = docKind(id)
        let fullRef
        if (kind === 'claim') fullRef = { claim: id.slice(6), ...(ref ?? {}) }
        else if (kind === 'entity') fullRef = { entity: id.slice(7), type: ref?.type ?? null }
        else if (kind === 'page') fullRef = { path: id.slice(5) }
        else fullRef = ref ?? null
        const doc = { id, kind, title: title ?? '', body: '', snippet: snippet ?? '', ref: fullRef }
        idx.docs.set(id, doc)
        idx.titleTokens.set(id, new Set(tokenize(doc.title)))
      }
      for (const [t, delta] of Object.entries(json.postings ?? {})) {
        const set = new Set()
        let cur = 0
        for (let k = 0; k < (delta ?? []).length; k++) {
          cur += delta[k]
          const id = ids[cur]
          if (id !== undefined && idx.docs.has(id)) set.add(id)
        }
        if (set.size) {
          idx.postings.set(t, set)
          idx.df.set(t, set.size)
        }
      }
      return idx
    }
    // v2：对象文档 + 下标 postings（读取兼容）
    if (json?.v === 2 && Array.isArray(json.docs)) {
      const ids = json.docs.map((d) => d.id)
      for (const d of json.docs) {
        const doc = { id: d.id, kind: d.kind, title: d.title ?? '', body: '', snippet: d.snippet ?? '', ref: d.ref ?? null, len: d.len ?? 0 }
        idx.docs.set(doc.id, doc)
        idx.titleTokens.set(doc.id, new Set(tokenize(doc.title)))
        idx.totalLen += doc.len
      }
      for (const [t, arr] of Object.entries(json.postings ?? {})) {
        const set = new Set()
        for (const i of arr ?? []) {
          const id = ids[i]
          if (id !== undefined && idx.docs.has(id)) set.add(id)
        }
        if (set.size) {
          idx.postings.set(t, set)
          idx.df.set(t, set.size)
        }
      }
      return idx
    }
    // v1 兼容：旧索引带整段正文，按原路重建（下次 rebuild/save 自动升 v4）
    for (const d of json?.docs ?? []) idx.add(d)
    return idx
  }
}

export function searchIndexPath(vaultRoot) {
  return path.join(vaultPaths(vaultRoot).dot, 'search-index.json')
}

export function saveIndex(vaultRoot, index) {
  const p = searchIndexPath(vaultRoot)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify(index.toJSON()), 'utf8')
}

export function loadIndex(vaultRoot, { hydrate = true } = {}) {
  const p = searchIndexPath(vaultRoot)
  if (!fs.existsSync(p)) return new SearchIndex()
  const json = JSON.parse(fs.readFileSync(p, 'utf8'))
  const idx = SearchIndex.fromJSON(json)
  // v4：断言/实体搜索文档从真相现算（不落盘，永远与真相一致）
  if (hydrate && json?.v === 4) hydrateTruthDocs(vaultRoot, idx)
  return idx
}
