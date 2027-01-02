// 统一摄入候选：外部 sources 与有效 notes 都直接读取，绝不把 notes 复制成第二份。
// UI 与 Host 共用这一份白名单，避免路径穿越、二进制误摄入和根目录草稿误入库。
import fs from 'node:fs'
import path from 'node:path'
import { listSourceFiles } from './source-layout.js'
import { classifyFile, TEXT_EXTS } from './source-intake.js'
import { loadNotesPolicy, classifyNotesTree } from './notes-policy.js'
import { vaultPaths } from './store.js'
import { ledgerSourceIndexSync, LEDGER_OPS, isSourceSettled } from './ingest-ledger.js'
import { sourceIdentity, fileContentHash } from './content-hash.js'
import { extractImageRefs, resolveNoteImage } from './note-media.js'
import { isPdfSource, isScrollSource } from './page-source.js'

const TEXT_SET = new Set(TEXT_EXTS)

function visible(relative) {
  const parts = String(relative).replace(/\\/g, '/').split('/')
  return !parts.some((part) => part.startsWith('.') || part.startsWith('@'))
    && path.posix.basename(String(relative)).toLowerCase() !== 'manifest.jsonl'
}

function sizeOf(vaultRoot, relative) {
  try { return fs.statSync(path.join(vaultRoot, ...relative.split('/'))).size } catch { return 0 }
}

export function listIntakeCandidates(vaultRoot) {
  const candidates = []
  const needsProcessing = []
  for (const item of listSourceFiles(vaultRoot)) {
    if (!visible(item.path)) continue
    const extension = path.posix.extname(item.path).toLowerCase()
    const base = {
      path: item.path,
      size: item.size,
      origin: 'source',
      class: 'source',
      staging: false,
      legacy: item.legacy === true,
    }
    if (TEXT_SET.has(extension)) candidates.push({ ...base, eligible: true })
    else if (isPdfSource(item.path)) candidates.push({ ...base, eligible: true, kind: 'pdf', document: true })
    else if (isScrollSource(item.path)) candidates.push({ ...base, eligible: true, kind: 'scroll', document: true })
    else needsProcessing.push({ ...base, kind: classifyFile(item.path) })
  }

  const P = vaultPaths(vaultRoot)
  let classification = { files: [], rootFiles: [], unmatched: [], warnings: [] }
  if (fs.existsSync(P.notes)) {
    const policy = loadNotesPolicy(vaultRoot, { create: false })
    classification = classifyNotesTree(P.notes, policy)
  }
  // 先扫一遍有效笔记里引用的本地图片：它们随笔记摄入，不再单独进「需要先转换」。
  const referencedNoteImages = new Set()
  for (const file of classification.files ?? []) {
    if (file.note !== true) continue
    const relative = `notes/${file.path}`
    try {
      const text = fs.readFileSync(path.join(vaultRoot, ...relative.split('/')), 'utf8')
      for (const ref of extractImageRefs(text)) {
        const resolved = resolveNoteImage(vaultRoot, relative, ref.target)
        if (resolved) referencedNoteImages.add(resolved.rel)
      }
    } catch { /* 读不到就跳过，不影响分类 */ }
  }
  for (const file of classification.files ?? []) {
    const relative = `notes/${file.path}`
    if (!visible(relative)) continue
    // 历史 temp/ 缓存目录（升级前的旧产物）一律不作为摄入候选或待处理材料。
    if (relative.includes('/temp/')) continue
    const base = {
      path: relative,
      size: sizeOf(vaultRoot, relative),
      origin: 'notes',
      class: file.class,
      staging: file.staging === true,
      legacy: false,
    }
    if (file.note === true) candidates.push({ ...base, eligible: true })
    // 被忽略规则排除的文件绝不进入摄入候选或待转换清单。
    else if (file.class === 'excluded') {
      continue
    }
    // 笔记引用的本地图片会随笔记一起发送（多模态模型），不再单独列为「需要先转换」。
    else if (file.class !== 'technical' && !referencedNoteImages.has(relative)) {
      if (isPdfSource(relative)) candidates.push({ ...base, eligible: true, kind: 'pdf', document: true })
      else if (isScrollSource(relative)) candidates.push({ ...base, eligible: true, kind: 'scroll', document: true })
      else needsProcessing.push({ ...base, kind: classifyFile(relative) })
    }
  }
  // 哈希检测：已摄入且内容未变的源标记 processed（UI 变灰/降序/默认不可选）。
  // 只对「台账里出现过」的源读文件算哈希，未摄入的不读，控制扫描成本。
  // 判定与摄入跳过共用 isSourceSettled：两边永远同一结论，不会出现
  // 「清单里能选、一摄却跳过」的错位。
  const ledger = ledgerSourceIndexSync(vaultRoot)
  for (const item of candidates) {
    const rec = ledger.get(item.path)
    item.processed = false
    item.contentChanged = false
    item.lastClaims = 0
    item.lastIngestClaims = 0
    item.zeroClaimRetry = false
    item.ingestedAt = null
    if (!rec || rec.lastStateOp !== LEDGER_OPS.SOURCE_INGESTED) continue
    item.lastClaims = rec.lastClaims ?? 0
    item.lastIngestClaims = rec.lastClaims ?? 0
    item.ingestedAt = rec.lastIngestTs ?? rec.lastTs ?? null
    let currentHash = null
    if (item.kind === 'pdf' || item.kind === 'scroll') {
      try { currentHash = fileContentHash(path.join(vaultRoot, ...item.path.split('/'))) } catch { currentHash = null }
    } else if (item.origin === 'source') {
      // sources/<hash16>/… 目录名即内容哈希前缀，无需读文件
      const seg = item.path.split('/')[1] ?? ''
      if (/^[0-9a-f]{8,64}$/i.test(seg) && rec.lastHash && rec.lastHash.toLowerCase().startsWith(seg.toLowerCase())) {
        currentHash = rec.lastHash
      }
    }
    if (currentHash === null) {
      try { currentHash = sourceIdentity(fs.readFileSync(path.join(vaultRoot, ...item.path.split('/')), 'utf8')).hash } catch { currentHash = null }
    }
    if (isSourceSettled(rec, currentHash)) {
      item.processed = true
    } else if (currentHash && rec.lastHash && currentHash === rec.lastHash) {
      // 内容没变，但上次摄入产出 0 条断言（抽取失败/被闸门拒光）→ 允许重抽，
      // 界面给专用徽章，避免用户以为「清单在骗人」。
      item.zeroClaimRetry = true
    } else {
      item.contentChanged = true
    }
  }
  // 未处理优先；已处理且未变的沉底（仍可经「允许重摄」开关选中）
  candidates.sort((a, b) => (Number(a.processed) - Number(b.processed)) || a.path.localeCompare(b.path))
  needsProcessing.sort((a, b) => a.path.localeCompare(b.path))
  return {
    candidates,
    needsProcessing,
    rootFiles: classification.rootFiles ?? [],
    unmatched: classification.unmatched ?? [],
    warnings: classification.warnings ?? [],
    counts: {
      eligible: candidates.length,
      notes: candidates.filter((item) => item.origin === 'notes').length,
      sources: candidates.filter((item) => item.origin === 'source').length,
      pdf: candidates.filter((item) => item.kind === 'pdf').length,
      scroll: candidates.filter((item) => item.kind === 'scroll').length,
      needsProcessing: needsProcessing.length,
      processed: candidates.filter((item) => item.processed).length,
      zeroClaim: candidates.filter((item) => item.zeroClaimRetry).length,
      changed: candidates.filter((item) => item.contentChanged).length,
      rootFiles: (classification.rootFiles ?? []).length,
      unmatched: (classification.unmatched ?? []).length,
    },
  }
}

/** 启动前重新核对白名单；候选在扫描后被删除或改分类也不能进入队列。 */
export function validateIntakeSources(vaultRoot, sources, { all = false, maxFiles = 20 } = {}) {
  const input = Array.isArray(sources) ? sources : []
  const unique = [...new Set(input
    .filter((item) => typeof item === 'string' && item.trim())
    .map((item) => item.trim().replace(/\\/g, '/').replace(/^\.\//, '')))]
  if (!unique.length) throw new Error('先勾选至少一个可摄入文件')
  if (unique.length > maxFiles && !all) {
    const error = new Error(`本次选择了 ${unique.length} 个文件，超过单次上限 ${maxFiles}；确认全部摄入请显式带 all=true`)
    error.code = 'INTAKE_TOO_MANY'
    error.count = unique.length
    error.maxFiles = maxFiles
    throw error
  }
  const eligible = new Set(listIntakeCandidates(vaultRoot).candidates.map((item) => item.path))
  const invalid = unique.filter((item) => item.includes('\0') || item.includes('../') || item.startsWith('../') || path.isAbsolute(item) || !eligible.has(item))
  if (invalid.length) {
    const error = new Error(`以下路径不可摄入或已失效：${invalid.join('、')}`)
    error.code = 'INTAKE_SOURCE_INVALID'
    error.details = invalid
    throw error
  }
  return unique
}
