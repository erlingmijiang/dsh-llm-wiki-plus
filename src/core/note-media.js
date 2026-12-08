// 笔记内图片引用：把 ![[...]] / ![](...) 解析成可随笔记一起发送的本地图片。
// 约束：
//   - 只处理 notes/ 内的本地图片，外链（http/https/data:）一律忽略；
//   - 支持 png/jpeg/webp/gif（与 DSH attachments 的图片策略一致）；
//   - 找不到文件、格式不支持、超出上限都只产出警告，绝不阻断正文摄入。
import fs from 'node:fs'
import path from 'node:path'

export const IMAGE_EXTENSIONS = Object.freeze({
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
})

const WIKI_LINK = /!\[\[([^\]]+?)\]\]/g
const MD_LINK = /!\[[^\]]*\]\(([^)]+)\)/g

/** 从笔记正文里抽取图片引用（保留字符位置，供分块时判断图片属于哪一块）。 */
export function extractImageRefs(text) {
  const src = String(text ?? '')
  const refs = []
  for (const regex of [WIKI_LINK, MD_LINK]) {
    regex.lastIndex = 0
    let match
    while ((match = regex.exec(src))) {
      let target = String(match[1] ?? '').trim()
      if (!target) continue
      // Obsidian 允许 ![[file.png|300]] 或 ![[file.png#anchor]]；markdown 允许路径后带 "title"
      target = String(target).replace(/\s+("[^"]*"|'[^']*')\s*$/, '')
      target = target.split('|')[0].split('#')[0].trim()
      if (!target) continue
      if (target.startsWith('<') && target.endsWith('>')) target = target.slice(1, -1).trim()
      if (/^(https?:|data:|ftp:)/i.test(target)) continue
      refs.push({ index: match.index, target, syntax: regex === WIKI_LINK ? 'wikilink' : 'markdown' })
    }
  }
  refs.sort((a, b) => a.index - b.index)
  return refs
}

/** 相对笔记所在目录解析图片路径；越界（不在 vault 内）返回 null。 */
export function resolveNoteImage(vaultRoot, noteRel, target) {
  const vaultAbs = path.resolve(vaultRoot)
  const noteDir = path.dirname(path.join(vaultAbs, ...String(noteRel).split('/')))
  const candidate = path.resolve(noteDir, ...String(target).replace(/\\/g, '/').split('/'))
  const rel = path.relative(vaultAbs, candidate).split(path.sep).join('/')
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null
  const mediaType = IMAGE_EXTENSIONS[path.extname(candidate).toLowerCase()]
  if (!mediaType) return null
  return { abs: candidate, rel, mediaType }
}

/**
 * 收集一篇笔记引用的本地图片。
 * @returns {{images:Array<{rel:string,abs:string,mediaType:string,index:number,bytes:number}>, warnings:string[]}}
 */
export function collectNoteImages(vaultRoot, noteRel, { maxImages = 4, maxBytes = 8 * 1024 * 1024 } = {}) {
  const images = []
  const warnings = []
  const noteAbs = path.join(vaultRoot, ...String(noteRel).split('/'))
  let text = ''
  try {
    text = fs.readFileSync(noteAbs, 'utf8')
  } catch (error) {
    return { images, warnings: [`读取笔记失败：${error.message}`] }
  }
  const notesRoot = path.join(vaultRoot, 'notes')
  const seen = new Set()
  for (const ref of extractImageRefs(text)) {
    if (images.length >= maxImages) {
      warnings.push(`图片超过 ${maxImages} 张，其余忽略`)
      break
    }
    const resolved = resolveNoteImage(vaultRoot, noteRel, ref.target)
    if (!resolved) {
      warnings.push(`跳过图片 ${ref.target}（不是 notes/ 内的受支持本地图片）`)
      continue
    }
    if (!resolved.abs.startsWith(path.resolve(notesRoot))) {
      warnings.push(`跳过图片 ${ref.target}（不在 notes/ 目录内）`)
      continue
    }
    if (seen.has(resolved.rel)) continue
    seen.add(resolved.rel)
    let stat
    try {
      stat = fs.statSync(resolved.abs)
    } catch {
      warnings.push(`图片不存在：${ref.target}`)
      continue
    }
    if (!stat.isFile()) { warnings.push(`图片不是文件：${ref.target}`); continue }
    if (stat.size > maxBytes) {
      warnings.push(`图片超过上限 ${Math.round(maxBytes / 1024 / 1024)}MB：${ref.target}`)
      continue
    }
    images.push({ ...resolved, index: ref.index, bytes: stat.size })
  }
  return { images, warnings }
}
