// 旧 llm_wiki 库导入器：把旧 markdown 页面转成断言。
// 策略：读 frontmatter → 造实体；读正文 → 抽 wikilink → 造 related_to 断言。
// 不搬内容，只建骨架（定稿 §12 的"抽候选、不搬内容"）。

import fs from 'node:fs'
import path from 'node:path'
import { ulid } from './ulid.js'
import { contentHash } from './content-hash.js'

/** 从旧 llm_wiki 库导入。 */
export async function importLegacyWiki(wiki, legacyRoot, opts = {}) {
  const { maxPages = 500, types = ['entity', 'concept'], dryRun = false } = opts
  const stats = {
    scanned: 0,
    entities: 0,
    claims: 0,
    skipped: 0,
    errors: [],
  }

  const wikiDir = path.join(legacyRoot, 'wiki')
  if (!fs.existsSync(wikiDir)) {
    throw new Error(`旧库不存在：${wikiDir}`)
  }

  // 收集页面
  const pages = []
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile() && ent.name.endsWith('.md')) {
        pages.push(full)
      }
    }
  }
  walk(wikiDir)
  stats.scanned = pages.length

  // 按类型过滤：目录名是复数（entities/concepts），type 是单数（entity/concept）
  const filtered = pages.filter((p) => {
    const rel = path.relative(wikiDir, p).replace(/\\/g, '/')
    return types.some((t) => rel.startsWith(`${t}s/`) || rel.startsWith(`${t.replace(/y$/, 'ie')}s/`))
  }).slice(0, maxPages)

  const entityMap = new Map() // oldSlug -> newEntityId

  // 第一遍：建实体
  for (const pagePath of filtered) {
    const rel = path.relative(wikiDir, pagePath).replace(/\\/g, '/')
    const slug = path.basename(pagePath, '.md')
    const dirName = rel.split('/')[0]
    const type = dirName === 'entities' ? 'entity' : dirName.replace(/s$/, '')
    const text = fs.readFileSync(pagePath, 'utf8')
    const title = extractTitle(text, slug)

    if (dryRun) {
      stats.entities++
      continue
    }

    try {
      // 先查是否已存在（按 canonical 匹配）
      const existing = Object.values(wiki.entities()).find(
        (e) => e.canonical.toLowerCase() === title.toLowerCase()
      )
      if (existing) {
        entityMap.set(slug.toLowerCase(), existing.id)
        entityMap.set(title.toLowerCase(), existing.id)
        stats.skipped++
        continue
      }
      const entity = {
        id: `ent_${ulid().toLowerCase()}`,
        canonical: title,
        type: mapType(type),
        aliases: [],
        disambig: [],
        created: new Date().toISOString().slice(0, 10),
        summary: extractSummary(text),
        legacyPath: rel,
      }
      wiki.upsertEntity(entity)
      // 同时用文件名和标题做 key，兼容两种 wikilink 写法
      entityMap.set(slug.toLowerCase(), entity.id)
      entityMap.set(title.toLowerCase(), entity.id)
      stats.entities++
    } catch (err) {
      stats.errors.push({ page: rel, err: err.message })
    }
  }

  // 第二遍：抽 wikilink → related_to 断言
  if (!dryRun) {
    for (const pagePath of filtered) {
      const rel = path.relative(wikiDir, pagePath).replace(/\\/g, '/')
      const slug = path.basename(pagePath, '.md')
      const srcId = entityMap.get(slug.toLowerCase())
      if (!srcId) continue
      const text = fs.readFileSync(pagePath, 'utf8')
      const hash = contentHash(text)
      const links = extractWikilinks(text)
      for (const link of links) {
        const targetSlug = link.split('/').pop().toLowerCase()
        const targetId = entityMap.get(targetSlug)
        if (!targetId || targetId === srcId) continue
        try {
          await wiki.assert({
            s: srcId,
            p: 'related_to',
            o: targetId,
            ev: [{ src: `legacy:${rel}`, hash: hash.slice(0, 16), loc: 'wikilink' }],
            t: { asserted_at: new Date().toISOString() },
            conf: 0.6, // 旧库迁移的断言置信度低一些
          })
          stats.claims++
        } catch (err) {
          stats.errors.push({ page: rel, link, err: err.message })
        }
      }
    }
  }

  return stats
}

function extractTitle(text, fallback) {
  const fm = text.match(/^---\s*\n([\s\S]*?)\n---/)
  if (fm) {
    const m = fm[1].match(/^title:\s*["']?(.+?)["']?\s*$/m)
    if (m) return m[1].trim()
  }
  const h = text.match(/^#\s+(.+)$/m)
  if (h) return h[1].trim()
  return fallback
}

function extractSummary(text) {
  // 取 frontmatter 之后的前 200 字
  const body = text.replace(/^---\s*\n[\s\S]*?\n---\s*\n/, '')
  return body.slice(0, 200).trim()
}

function extractWikilinks(text) {
  const re = /\[\[([^\]|#]+)(?:\|[^\]]+)?\]\]/g
  const out = []
  let m
  while ((m = re.exec(text)) !== null) {
    out.push(m[1].trim())
  }
  return [...new Set(out)]
}

function mapType(oldType) {
  const map = {
    entity: 'Library',
    concept: 'Concept',
    source: 'Paper',
    query: 'Concept',
    comparison: 'Concept',
    synthesis: 'Concept',
  }
  return map[oldType] ?? 'Concept'
}

/** 从 Obsidian 库导入（保留目录结构）。 */
export async function importObsidianVault(wiki, obsidianRoot, opts = {}) {
  const { maxNotes = 200, dryRun = false } = opts
  const stats = {
    scanned: 0,
    entities: 0,
    claims: 0,
    skipped: 0,
    errors: [],
  }

  const notes = []
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      if (ent.name.startsWith('.')) continue
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile() && ent.name.endsWith('.md')) notes.push(full)
    }
  }
  walk(obsidianRoot)
  stats.scanned = notes.length

  const selected = notes.slice(0, maxNotes)
  const entityMap = new Map()

  for (const notePath of selected) {
    const rel = path.relative(obsidianRoot, notePath).replace(/\\/g, '/')
    const slug = path.basename(notePath, '.md')
    const text = fs.readFileSync(notePath, 'utf8')
    const title = extractTitle(text, slug)

    if (dryRun) {
      stats.entities++
      continue
    }

    try {
      // 先查是否已存在
      const existing = Object.values(wiki.entities()).find(
        (e) => e.canonical.toLowerCase() === title.toLowerCase()
      )
      if (existing) {
        entityMap.set(slug.toLowerCase(), existing.id)
        entityMap.set(title.toLowerCase(), existing.id)
        stats.skipped++
        continue
      }
      const entity = {
        id: `ent_${ulid().toLowerCase()}`,
        canonical: title,
        type: 'Concept',
        aliases: [],
        disambig: [],
        created: new Date().toISOString().slice(0, 10),
        summary: extractSummary(text),
        obsidianPath: rel,
      }
      wiki.upsertEntity(entity)
      // 同时用文件名和标题做 key，兼容两种 wikilink 写法
      entityMap.set(slug.toLowerCase(), entity.id)
      entityMap.set(title.toLowerCase(), entity.id)
      stats.entities++
    } catch (err) {
      stats.errors.push({ note: rel, err: err.message })
    }
  }

  if (!dryRun) {
    for (const notePath of selected) {
      const rel = path.relative(obsidianRoot, notePath).replace(/\\/g, '/')
      const slug = path.basename(notePath, '.md')
      const srcId = entityMap.get(slug.toLowerCase())
      if (!srcId) continue
      const text = fs.readFileSync(notePath, 'utf8')
      const hash = contentHash(text)
      const links = extractWikilinks(text)
      for (const link of links) {
        const targetSlug = link.split('/').pop().toLowerCase()
        const targetId = entityMap.get(targetSlug)
        if (!targetId || targetId === srcId) continue
        try {
          await wiki.assert({
            s: srcId,
            p: 'related_to',
            o: targetId,
            ev: [{ src: `obsidian:${rel}`, hash: hash.slice(0, 16), loc: 'wikilink' }],
            t: { asserted_at: new Date().toISOString() },
            conf: 0.7,
          })
          stats.claims++
        } catch (err) {
          stats.errors.push({ note: rel, link, err: err.message })
        }
      }
    }
  }

  return stats
}
