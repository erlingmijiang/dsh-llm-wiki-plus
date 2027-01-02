// 批量摄入的「源纳管」：库外原件只复制，新副本进入 sources/<内容哈希>/。
// 旧库的 raw/sources 继续原地读取与摄入，不自动搬迁；notes 由笔记同步纳管，绝不复制成第二份。
// 只接受文本（.md/.markdown/.txt）；单次默认最多 20 个，超出要显式 all=true。
import fs from 'node:fs'
import path from 'node:path'
import { vaultPaths } from './store.js'
import { sourceIdentity, normalizeContent, fileContentHash } from './content-hash.js'
import { isPdfSource, isScrollSource } from './page-source.js'

export const TEXT_EXTS = Object.freeze(['.md', '.markdown', '.txt'])
export const DEFAULT_MAX_FILES = 20

// 非文本文件不硬拒，交回给 Agent 决定怎么处理（提取/转写/转换后再摄入）。
const NEEDS_KINDS = Object.freeze({
  '.pdf': 'pdf',
  '.png': 'image', '.jpg': 'image', '.jpeg': 'image', '.webp': 'image', '.gif': 'image',
  '.bmp': 'image', '.tif': 'image', '.tiff': 'image', '.svg': 'image',
  '.mp3': 'audio', '.wav': 'audio', '.m4a': 'audio', '.flac': 'audio', '.ogg': 'audio', '.aac': 'audio',
  '.mp4': 'video', '.mov': 'video', '.mkv': 'video', '.webm': 'video',
  '.ppt': 'slides', '.pptx': 'slides', '.key': 'slides',
  '.doc': 'document', '.docx': 'document',
  '.xls': 'spreadsheet', '.xlsx': 'spreadsheet', '.csv': 'spreadsheet',
  '.html': 'markup', '.htm': 'markup', '.epub': 'ebook',
})

/** 非文本文件的类型标签；不认识的一律 binary。 */
export function classifyFile(p) {
  return NEEDS_KINDS[path.extname(p).toLowerCase()] ?? 'binary'
}

function extOf(p) {
  return path.extname(p).toLowerCase()
}

function isUnder(child, parent) {
  const rel = path.relative(parent, child)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function isTextFile(p) {
  return TEXT_EXTS.includes(extOf(p))
}

function walkDir(dir, recursive, out, needs, documents) {
  let entries
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch (err) {
    return
  }
  for (const ent of entries) {
    if (ent.name.startsWith('.')) continue
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) {
      if (recursive) walkDir(full, recursive, out, needs, documents)
      continue
    }
    if (!ent.isFile()) continue
    if (!isTextFile(full)) {
      if (isPdfSource(full)) documents.push({ path: full, kind: 'pdf' })
      else if (isScrollSource(full)) documents.push({ path: full, kind: 'scroll' })
      else needs.push({ path: full, kind: classifyFile(full) })
      continue
    }
    out.push(full)
  }
}

function resolveInput(vaultRoot, p) {
  if (path.isAbsolute(p)) return p
  const inVault = path.join(vaultRoot, p)
  if (fs.existsSync(inVault)) return inVault
  return path.resolve(p)
}

function listExistingSources(sourceDirs) {
  const map = new Map()
  const walk = (dir) => {
    let names = []
    try { names = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of names) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) { walk(full); continue }
      if (!ent.isFile() || !isTextFile(ent.name)) continue
      try {
        const hash = sourceIdentity(fs.readFileSync(full, 'utf8')).hash
        if (!map.has(hash)) map.set(hash, full)
      } catch { /* 单个文件坏掉不影响整体 */ }
    }
  }
  for (const dir of sourceDirs) if (fs.existsSync(dir)) walk(dir)
  return map
}

function listExistingDocumentSources(sourceDirs) {
  const map = new Map()
  const walk = (dir) => {
    let names = []
    try { names = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of names) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) { walk(full); continue }
      if (!ent.isFile() || (!isPdfSource(ent.name) && !isScrollSource(ent.name))) continue
      try {
        const hash = fileContentHash(full)
        if (!map.has(hash)) map.set(hash, full)
      } catch { /* 单个文件坏掉不影响整体 */ }
    }
  }
  for (const dir of sourceDirs) if (fs.existsSync(dir)) walk(dir)
  return map
}

/** 新副本按内容哈希分目录；同内容天然同址，旧版本永不覆盖。 */
function contentTarget(sourcesDir, abs, hash) {
  return path.join(sourcesDir, hash.slice(0, 16), path.basename(abs))
}

/**
 * 规划一次批量纳管，不写盘。
 * @param {string} vaultRoot
 * @param {string[]} paths 文件/目录，绝对或相对（相对先按 vault 内解析，再按进程 cwd）
 * @param {{recursive?: boolean, maxFiles?: number, all?: boolean}} opts
 * @returns {{items: Array, duplicates: Array, rejected: Array, needsProcessing: Array, sources: string[], sourcesDir: string}}
 */
export function planIntake(vaultRoot, paths, opts = {}) {
  const recursive = opts.recursive !== false
  const maxFiles = Math.max(1, Math.min(2000, Number(opts.maxFiles) || DEFAULT_MAX_FILES))
  const all = opts.all === true
  const P = vaultPaths(vaultRoot)
  // 新库写 sources；只有尚未建立 sources 的旧库才继续写 raw/sources。
  const sourcesDir = fs.existsSync(P.sources) || !fs.existsSync(P.rawSources) ? P.sources : P.rawSources
  const sourceDirs = [P.sources, P.rawSources]
  const internalDirs = [P.dot, P.wiki]

  const found = []
  const documents = []
  const rejected = []
  const needsProcessing = []
  for (const raw of paths ?? []) {
    if (!raw || typeof raw !== 'string') continue
    const abs = resolveInput(vaultRoot, raw)
    if (!fs.existsSync(abs)) {
      rejected.push({ path: raw, reason: '路径不存在' })
      continue
    }
    if (internalDirs.some((d) => isUnder(abs, d))) {
      rejected.push({ path: raw, reason: '这是插件生成的内部目录（.wiki/wiki），不能作为摄入源' })
      continue
    }
    if (isUnder(abs, P.notes)) {
      rejected.push({ path: raw, reason: 'notes 是可写笔记区，应由笔记同步纳管；为避免双份存储，不复制进 sources' })
      continue
    }
    const st = fs.statSync(abs)
    if (st.isDirectory()) {
      const before = found.length
      const docsBefore = documents.length
      const needsBefore = needsProcessing.length
      walkDir(abs, recursive, found, needsProcessing, documents)
      if (found.length === before && documents.length === docsBefore && needsProcessing.length === needsBefore) {
        rejected.push({ path: raw, reason: '目录里没有可摄入的文件' })
      }
      continue
    }
    if (!isTextFile(abs)) {
      if (isPdfSource(abs)) documents.push({ path: abs, kind: 'pdf' })
      else if (isScrollSource(abs)) documents.push({ path: abs, kind: 'scroll' })
      else needsProcessing.push({ path: abs, kind: classifyFile(abs) })
      continue
    }
    found.push(abs)
  }

  const seen = new Set()
  const unique = []
  for (const f of found) {
    if (seen.has(f)) continue
    seen.add(f)
    unique.push(f)
  }

  const existing = listExistingSources(sourceDirs)
  const items = []
  const duplicates = []
  for (const abs of unique) {
    let text
    try {
      text = fs.readFileSync(abs, 'utf8')
    } catch (err) {
      rejected.push({ path: abs, reason: '读取失败：' + err.message })
      continue
    }
    if (!normalizeContent(text).trim()) {
      rejected.push({ path: abs, reason: '空文件，跳过' })
      continue
    }
    const hash = sourceIdentity(text).hash
    const hit = existing.get(hash)
    if (hit) {
      duplicates.push({ path: abs, existing: path.relative(vaultRoot, hit).replace(/\\/g, '/') })
      continue
    }
    const insideSources = sourceDirs.some((dir) => isUnder(abs, dir))
    const target = insideSources ? abs : contentTarget(sourcesDir, abs, hash)
    const rel = path.relative(vaultRoot, target).replace(/\\/g, '/')
    items.push({ from: abs, target, source: rel, copy: !insideSources, hash })
    existing.set(hash, target)
  }

  const existingDocuments = listExistingDocumentSources(sourceDirs)
  const seenDocs = new Set()
  const directDocuments = []
  for (const document of documents) {
    if (seenDocs.has(document.path)) continue
    seenDocs.add(document.path)
    const abs = document.path
    const hash = fileContentHash(abs)
    const hit = existingDocuments.get(hash)
    if (hit) {
      duplicates.push({ path: abs, existing: path.relative(vaultRoot, hit).replace(/\\/g, '/') })
      continue
    }
    const insideSources = sourceDirs.some((dir) => isUnder(abs, dir))
    const target = insideSources ? abs : contentTarget(sourcesDir, abs, hash)
    const rel = path.relative(vaultRoot, target).replace(/\\/g, '/')
    directDocuments.push({ from: abs, target, source: rel, copy: !insideSources, hash, kind: document.kind })
    existingDocuments.set(hash, target)
  }

  if (items.length + directDocuments.length > maxFiles && !all) {
    const err = new Error(`本次将摄入 ${items.length + directDocuments.length} 个文件，超过单次上限 ${maxFiles}；确认要跑就带 all=true 重试`)
    err.code = 'INTAKE_TOO_MANY'
    err.count = items.length + directDocuments.length
    err.maxFiles = maxFiles
    throw err
  }
  return {
    items,
    documents: directDocuments,
    duplicates,
    rejected,
    needsProcessing,
    sources: items.map((i) => i.source),
    sourcesDir,
  }
}

/** 按规划复制库外/库内非源码；目标可能是新 sources 或旧 raw/sources。 */
export function applyIntake(plan) {
  const copied = []
  for (const item of [...(plan.items ?? []), ...(plan.documents ?? [])]) {
    if (!item.copy) continue
    fs.mkdirSync(path.dirname(item.target), { recursive: true })
    if (fs.existsSync(item.target)) continue
    fs.copyFileSync(item.from, item.target)
    copied.push(item.source)
  }
  return copied
}
