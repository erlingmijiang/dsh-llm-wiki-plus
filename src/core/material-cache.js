// 原始材料转换缓存（转换后的 Markdown + 图像）：
//   约定缓存目录 = 原始材料同目录下的 temp/<原始文件名（含扩展名）>/
//   主 markdown 文件名 = 原始材料主文件名 + .md；图像放 images/ 子目录（可选）。
// 有了缓存后，intake 候选/摄入优先使用缓存，不再把原材料列为「需要先转换」，
// 后续重建库时也无需重复跑 PDF/EPUB/Scrollcase 转换。
import fs from 'node:fs'
import path from 'node:path'

export const MATERIAL_CACHE_DIR = 'temp'
const MATERIAL_EXTS = new Set(['.pdf', '.epub', '.pptx', '.ppt', '.docx', '.doc', '.html', '.htm'])

/** 是否属于可用 temp/ 缓存承载转换结果的原始材料类型。 */
export function isCacheableMaterial(rel) {
  const s = String(rel ?? '').replace(/\\/g, '/').toLowerCase()
  if (!s) return false
  if (s.endsWith('.scroll.html')) return true
  return MATERIAL_EXTS.has(path.posix.extname(s))
}

/** 原始材料主文件名：`.scroll.html` 去掉整段后缀，其余去掉最后一个扩展名。 */
export function materialStem(rel) {
  const base = path.posix.basename(String(rel ?? '').replace(/\\/g, '/'))
  if (/\.scroll\.html$/i.test(base)) return base.replace(/\.scroll\.html$/i, '')
  return base.replace(/\.[^.]+$/, '')
}

/** 缓存目录绝对路径：<材料所在目录>/temp/<原始文件名含扩展名>。 */
export function materialCacheDir(vaultRoot, materialRel) {
  const rel = String(materialRel ?? '').replace(/\\/g, '/')
  const dir = path.posix.dirname(rel)
  const parts = dir === '.' || dir === '' ? [] : dir.split('/').filter(Boolean)
  return path.join(vaultRoot, ...parts, MATERIAL_CACHE_DIR, path.posix.basename(rel))
}

/** 查找原始材料的缓存；不存在缓存 markdown 时返回 null。 */
export function findMaterialCache(vaultRoot, materialRel) {
  if (!isCacheableMaterial(materialRel)) return null
  const dir = materialCacheDir(vaultRoot, materialRel)
  if (!fs.existsSync(dir)) return null
  const stem = materialStem(materialRel)
  const primary = path.join(dir, `${stem}.md`)
  let mdAbs = fs.existsSync(primary) ? primary : null
  if (!mdAbs) {
    let names = []
    try { names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith('.md')).sort() } catch { names = [] }
    if (names.length) mdAbs = path.join(dir, names[0])
  }
  if (!mdAbs) return null
  const relOf = (abs) => path.relative(vaultRoot, abs).replace(/\\/g, '/')
  const imagesDir = path.join(dir, 'images')
  return {
    dir,
    dirRel: relOf(dir),
    mdAbs,
    mdRel: relOf(mdAbs),
    imagesDir,
    hasImages: fs.existsSync(imagesDir),
  }
}

/** 将模型/子代理整理出的 Markdown 写入 temp 缓存（多模态兜底路径）。 */
export function writeMaterialMarkdown(vaultRoot, materialRel, markdown, { append = false } = {}) {
  const rel = String(materialRel ?? '').replace(/\\/g, '/')
  if (!isCacheableMaterial(rel)) throw new Error(`不是可转换材料：${rel}`)
  const text = String(markdown ?? '')
  if (!text.trim()) throw new Error('markdown 内容不能为空')
  const dir = materialCacheDir(vaultRoot, rel)
  fs.mkdirSync(dir, { recursive: true })
  const mdAbs = path.join(dir, `${materialStem(rel)}.md`)
  const normalized = text.endsWith('\n') ? text : `${text}\n`
  if (append && fs.existsSync(mdAbs)) {
    const current = fs.readFileSync(mdAbs, 'utf8')
    const separator = current.endsWith('\n\n') ? '' : (current.endsWith('\n') ? '\n' : '\n\n')
    fs.writeFileSync(mdAbs, current + separator + normalized, 'utf8')
  } else {
    fs.writeFileSync(mdAbs, normalized, 'utf8')
  }
  return findMaterialCache(vaultRoot, rel)
}
