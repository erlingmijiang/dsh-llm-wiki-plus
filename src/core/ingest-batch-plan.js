// 批量摄入规划：把用户/Agent 指定的 notes/ 路径解析成队列条目。
// - 文本笔记 → {source, kind:'note'}（走笔记增量同步，不复制进 sources）
// - PDF → {source, kind:'pdf'}（队列直接读取原 PDF 的文本层/低文本页图像）
// - .scroll.html → {source, kind:'scroll'}（直接读取自包含包内 article.md，不转码）
// - 其它复杂材料 → {source, kind:'material'}（交给 worker 按格式灵活读取原文件）
import path from 'node:path'
import { listIntakeCandidates } from './intake-candidates.js'
import { isPdfSource, isScrollSource } from './page-source.js'

export function planNoteIngestBatch(vaultRoot, noteTargets = [], { ignored = [], includeProcessed = false } = {}) {
  const ignoredSet = ignored instanceof Set ? ignored : new Set(ignored)
  const targets = (noteTargets ?? []).map((item) => path.resolve(String(item)))
  const matches = (abs) => targets.some((target) => abs === target || abs.startsWith(target + path.sep))
  const listed = listIntakeCandidates(vaultRoot)
  const items = []
  const seen = new Set()
  const addItem = (source, kind) => {
    const key = `${kind}\u0000${source}`
    if (seen.has(key)) return
    seen.add(key)
    items.push({ source, kind })
  }
  if (targets.length) {
    for (const candidate of listed.candidates) {
      if (candidate.origin !== 'notes' || ignoredSet.has(candidate.path)) continue
      if (!includeProcessed && candidate.processed) continue
      const abs = path.join(vaultRoot, ...candidate.path.split('/'))
      if (matches(abs)) {
        addItem(candidate.path, candidate.kind === 'pdf' ? 'pdf' : (candidate.kind === 'scroll' ? 'scroll' : 'note'))
      }
    }
    for (const material of listed.needsProcessing ?? []) {
      if (material.origin !== 'notes' || ignoredSet.has(material.path)) continue
      const abs = path.join(vaultRoot, ...material.path.split('/'))
      if (!matches(abs)) continue
      addItem(material.path, isPdfSource(material.path) ? 'pdf' : (isScrollSource(material.path) ? 'scroll' : 'material'))
    }
  }
  return {
    items,
    counts: {
      eligibleText: listed.candidates.length,
      pdf: listed.candidates.filter((item) => item.kind === 'pdf').length,
      scroll: listed.candidates.filter((item) => item.kind === 'scroll').length,
      needsProcessing: (listed.needsProcessing ?? []).length,
    },
    needsProcessing: (listed.needsProcessing ?? []).filter((item) => {
      const abs = path.join(vaultRoot, ...item.path.split('/'))
      return matches(abs)
    }),
  }
}

/**
 * 按执行路由拆分批量项：
 * - PDF / .scroll.html 直接由队列读取原始文件或自包含数据包；
 * - 其它复杂材料交给 worker 按格式灵活读取原文件；不再有 temp 缓存。
 */
export function partitionBatchRoutes(items = []) {
  const autoItems = []
  const workerTasks = []
  for (const item of items) {
    if (item?.kind === 'material') {
      workerTasks.push({
        path: item.source,
        source: item.source,
        kind: 'material',
        reason: 'material-needs-worker',
        suggestedFlow: 'worker 按格式读取原始文件并优先保证信息完整性（不强制转 Markdown；必要时才写 notes/ 正式笔记后再 wiki_ingest_batch 入队；不写 temp 缓存）',
      })
    } else {
      autoItems.push(item)
    }
  }
  return { autoItems, workerTasks }
}
