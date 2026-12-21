// 批量摄入规划：把用户/Agent 指定的 notes/ 路径解析成队列条目。
// - 文本笔记 → {source, kind:'note'}（走笔记增量同步，不复制进 sources）
// - 无缓存的可转换材料 → {source, kind:'material'}（队列执行时先转换 temp 缓存再摄入）
// - 已有缓存的材料 → 只把缓存 markdown 作为 note 候选，不重复转换
import path from 'node:path'
import { listIntakeCandidates } from './intake-candidates.js'
import { isCacheableMaterial, findMaterialCache } from './material-cache.js'

export function planNoteIngestBatch(vaultRoot, noteTargets = [], { ignored = [], includeProcessed = false } = {}) {
  const ignoredSet = ignored instanceof Set ? ignored : new Set(ignored)
  const targets = (noteTargets ?? []).map((item) => path.resolve(String(item)))
  const matches = (abs) => targets.some((target) => abs === target || abs.startsWith(target + path.sep))
  const listed = listIntakeCandidates(vaultRoot)
  const candidateByPath = new Map(listed.candidates.map((candidate) => [candidate.path, candidate]))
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
      if (matches(abs)) addItem(candidate.path, 'note')
    }
    for (const materialRel of listed.cachedMaterials ?? []) {
      const abs = path.join(vaultRoot, ...materialRel.split('/'))
      if (!matches(abs)) continue
      const cache = findMaterialCache(vaultRoot, materialRel)
      const candidate = cache ? candidateByPath.get(cache.mdRel) : null
      if (cache && candidate && (includeProcessed || !candidate.processed) && !ignoredSet.has(cache.mdRel)) {
        addItem(cache.mdRel, 'note')
      }
    }
    for (const material of listed.needsProcessing ?? []) {
      if (material.origin !== 'notes' || ignoredSet.has(material.path) || !isCacheableMaterial(material.path)) continue
      const abs = path.join(vaultRoot, ...material.path.split('/'))
      if (!matches(abs)) continue
      const cache = findMaterialCache(vaultRoot, material.path)
      if (cache) {
        // 正常情况下 needsProcessing 不会包含有缓存材料；这里兜底避免重复转换。
        const candidate = candidateByPath.get(cache.mdRel)
        if (candidate && !ignoredSet.has(cache.mdRel)) addItem(cache.mdRel, 'note')
        continue
      }
      addItem(material.path, 'material')
    }
  }
  return {
    items,
    counts: {
      eligibleText: listed.candidates.length,
      materialCached: (listed.cachedMaterials ?? []).length,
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
 * - materialMode='worker'（Agent 默认）：未缓存材料不进宿主自动转换队列，返回给 worker 执行；
 * - materialMode='auto'：保持旧行为，材料交给宿主持久队列自动转换；
 * - note/source 文本始终直接入队；已缓存材料在 planner 里已转成缓存 note，不会出现在这里。
 */
export function partitionBatchRoutes(items = [], { materialMode = 'worker' } = {}) {
  const autoItems = []
  const workerTasks = []
  for (const item of items) {
    if (item?.kind === 'material' && materialMode !== 'auto') {
      workerTasks.push({
        path: item.source,
        source: item.source,
        kind: 'material',
        reason: 'material-needs-worker',
        cache: false,
        suggestedFlow: 'wiki_material action=analyze → 自主选择 convert 或 render_pages+read_image → save_markdown → wiki_ingest_batch 提交缓存',
      })
    } else {
      autoItems.push(item)
    }
  }
  return { autoItems, workerTasks }
}
