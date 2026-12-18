// 摘要页链接规范化：模型生成的摘要 markdown 常把「关联知识」写成 Obsidian wikilink，
// 目标可能是实体规范名或笔记标题，而 wiki 页面只按 slug 路径解析（lint 也只看 wiki/ 页）。
// 写盘前做确定性归一，避免每次摄入都产生一批 broken_wikilink：
//   1) 已能命中 wiki 页面 → 规范为 [[<相对路径无扩展名>|显示文本]]
//   2) NFKC + 去空白/零宽后命中实体 canonical/alias → 改写为实体页 [[concepts|entities/slug|显示]]
//   3) 同样规范化后命中 notes/ 下真实笔记（路径或唯一文件名）→ 改写为指向笔记的 [[notes/...|显示]]
//   4) 都不命中（模型编造/错名）→ 去掉 [[ ]] 变纯文本
// 注意：![[...]] 嵌入语法原样保留。
import fs from 'node:fs'
import path from 'node:path'
import { vaultPaths } from './store.js'
import { slugify } from './render.js'
import { listNotes } from './notes-index.js'

const WIKILINK_RE = /(!)?\[\[([^\]\n]+)\]\]/g

/** 链接目标归一键：NFKC + 去掉空白与零宽字符 + 小写。 */
export function digestLinkKey(value) {
  return String(value ?? '')
    .normalize('NFKC')
    .replace(/[\u200B-\u200D\u2060\uFEFF\s]+/g, '')
    .toLowerCase()
}

function listWikiPages(wikiDir) {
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

function pushUnique(map, key, item) {
  if (!key) return
  const list = map.get(key) ?? []
  if (!list.some((x) => x.path === item.path)) list.push(item)
  map.set(key, list)
}

/** 为一次摘要规范化构建解析器：wiki 页面 / 实体（canonical+aliases）/ notes 真实笔记。 */
export function buildDigestLinkResolver({ vaultRoot, entities } = {}) {
  const wikiDir = vaultPaths(vaultRoot).wiki
  const pages = listWikiPages(wikiDir)
  const pageByExact = new Map()
  const pageByBase = new Map()
  for (const rel of pages) {
    const noExt = rel.replace(/\.md$/i, '')
    const lower = noExt.toLowerCase()
    pageByExact.set(lower, noExt)
    const base = lower.split('/').pop()
    const set = pageByBase.get(base) ?? new Set()
    set.add(noExt)
    pageByBase.set(base, set)
  }

  const entityByKey = new Map()
  const addEntity = (key, page, label) => {
    if (!key) return
    const prev = entityByKey.get(key)
    if (prev) {
      if (prev.page !== page) prev.ambiguous = true
      return
    }
    entityByKey.set(key, { page, label, ambiguous: false })
  }
  const entityList = Array.isArray(entities) ? entities : Object.values(entities ?? {})
  for (const e of entityList) {
    if (!e) continue
    const type = String(e.type || '').toLowerCase()
    const dir = type === 'concept' || type === 'theory' ? 'concepts' : 'entities'
    const page = `${dir}/${slugify(e.canonical ?? e.id ?? '')}`
    addEntity(digestLinkKey(e.canonical), page, e.canonical ?? e.id ?? '')
    for (const alias of e.aliases ?? []) addEntity(digestLinkKey(alias), page, e.canonical ?? alias)
  }

  const noteByKey = new Map()
  let notes = []
  try { notes = listNotes(vaultRoot, { includeDetached: false }) } catch { notes = [] }
  for (const rec of notes) {
    if (!rec?.path || rec.status === 'detached') continue
    if (!fs.existsSync(path.join(vaultRoot, rec.path))) continue
    const noExt = rec.path.replace(/\.md$/i, '')
    const title = noExt.split('/').pop()
    const item = { path: noExt, title }
    pushUnique(noteByKey, digestLinkKey(noExt), item)
    if (noExt.toLowerCase().startsWith('notes/')) pushUnique(noteByKey, digestLinkKey(noExt.slice('notes/'.length)), item)
    pushUnique(noteByKey, digestLinkKey(title), item)
  }

  return {
    resolvePage(target) {
      const t = String(target ?? '').trim().replace(/^\.\//, '').replace(/\\/g, '/').replace(/\.md$/i, '')
      if (!t) return null
      const lower = t.toLowerCase()
      const exact = pageByExact.get(lower)
      if (exact) return exact
      const set = pageByBase.get(lower.split('/').pop())
      if (set && set.size === 1) return [...set][0]
      return null
    },
    resolveEntity(target) {
      const rec = entityByKey.get(digestLinkKey(target))
      if (!rec || rec.ambiguous) return null
      return rec
    },
    resolveNote(target) {
      const t = String(target ?? '').trim().replace(/\\/g, '/').replace(/\.md$/i, '')
      if (!t) return null
      const list = noteByKey.get(digestLinkKey(t))
      if (list && list.length === 1) return list[0]
      return null
    },
  }
}

function splitWikilink(inner) {
  let targetPart = inner
  let alias = null
  const pipe = inner.indexOf('|')
  if (pipe >= 0) { targetPart = inner.slice(0, pipe); alias = inner.slice(pipe + 1) }
  let anchor = ''
  const hash = targetPart.indexOf('#')
  if (hash >= 0) { anchor = targetPart.slice(hash); targetPart = targetPart.slice(0, hash) }
  return { target: targetPart.trim(), anchor, alias: alias === null ? null : alias.trim() }
}

export function applyDigestLinkNormalization(markdown, resolver) {
  const text = String(markdown ?? '')
  const stats = { total: 0, page: 0, entity: 0, note: 0, plain: 0, embedded: 0, unchanged: 0 }
  if (!resolver || !text.includes('[[')) return { text, stats }
  const out = text.replace(WIKILINK_RE, (whole, bang, inner) => {
    if (bang) { stats.embedded++; return whole }
    const { target, anchor, alias } = splitWikilink(inner)
    if (!target) { stats.unchanged++; return whole }
    stats.total++
    const display = alias || target
    const page = resolver.resolvePage(target)
    if (page) {
      stats.page++
      const pageDisplay = alias || (target.includes('/') ? target.split('/').pop() : target)
      return `[[${page}${anchor}|${pageDisplay}]]`
    }
    const ent = resolver.resolveEntity(target)
    if (ent) {
      stats.entity++
      return `[[${ent.page}${anchor}|${alias || ent.label}]]`
    }
    const note = resolver.resolveNote(target)
    if (note) {
      stats.note++
      return `[[${note.path}${anchor}|${alias || note.title}]]`
    }
    stats.plain++
    return display
  })
  return { text: out, stats }
}

/** 摘要 markdown 链接规范化入口：返回 { text, stats }。 */
export function normalizeDigestLinks(markdown, { vaultRoot, entities } = {}) {
  const resolver = buildDigestLinkResolver({ vaultRoot, entities })
  return applyDigestLinkNormalization(markdown, resolver)
}
