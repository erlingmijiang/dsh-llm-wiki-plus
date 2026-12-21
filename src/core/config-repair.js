// 插件配置的规范化与修复：纯函数，Host 只负责读写磁盘。
// 原则：只修「结构性坏脏数据」（重复库项、活动库不在列表、数值越界），
// 不删除用户配置里的未知字段，也不猜用户想删哪个库。

export const DEFAULT_SETTINGS = Object.freeze({
  searchOpenMode: 'preview',      // preview | external | none
  graphShowLabels: true,
  graphMaxNodes: 400,
  autoRenderAfterIngest: true,
  reviewLimit: 10,
  maxIngestConcurrency: 1,
  maxProviderConcurrency: 1,
  watchNotes: true,
  autoIngestOnSave: false,
  // 摄入默认模型（v0.1.25）：{provider, model} 或 null（=DSH 默认）。
  // 单次调用显式传参优先；Agent 约定默认设为当前会话同款模型。
  ingestModel: null,
  // 新鲜度默认天数（用户 2026-12-03 确认）：到期只标 stale 进待复验，不自动退休。
  freshnessDefaults: { note: 180, literature: 730, reflection: 90 },
})

export const SETTINGS_KEYS = Object.freeze(Object.keys(DEFAULT_SETTINGS))

function clampInt(v, min, max, fallback) {
  const n = Number(v)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.round(n)))
}

function normalizeModel(v) {
  if (!v || typeof v !== 'object') return null
  const provider = typeof v.provider === 'string' ? v.provider.trim() : ''
  const model = typeof v.model === 'string' ? v.model.trim() : ''
  if (!provider || !model) return null
  return { provider, model }
}

/** 新鲜度默认天数归一化：逐键 clamp（1–3650 天），坏键回退默认，不整体丢弃。 */
function normalizeFreshness(v) {
  const base = DEFAULT_SETTINGS.freshnessDefaults
  const src = v && typeof v === 'object' ? v : {}
  return {
    note: clampInt(src.note, 1, 3650, base.note),
    literature: clampInt(src.literature, 1, 3650, base.literature),
    reflection: clampInt(src.reflection, 1, 3650, base.reflection),
  }
}

/** 把一份 settings 归一化到合法范围。返回 { settings, changes }。 */
export function normalizeSettings(input = {}) {
  const s = { ...DEFAULT_SETTINGS, ...(input ?? {}) }
  const changes = []
  if (!['preview', 'external', 'none'].includes(s.searchOpenMode)) {
    changes.push(`searchOpenMode 非法（${String(s.searchOpenMode)}），改回 preview`)
    s.searchOpenMode = 'preview'
  }
  const before = {
    graphMaxNodes: s.graphMaxNodes,
    reviewLimit: s.reviewLimit,
    maxIngestConcurrency: s.maxIngestConcurrency,
    maxProviderConcurrency: s.maxProviderConcurrency,
  }
  s.graphShowLabels = s.graphShowLabels !== false
  s.autoRenderAfterIngest = s.autoRenderAfterIngest !== false
  s.watchNotes = s.watchNotes !== false
  s.autoIngestOnSave = s.autoIngestOnSave === true
  s.graphMaxNodes = clampInt(s.graphMaxNodes, 50, 3000, 400)
  s.reviewLimit = clampInt(s.reviewLimit, 1, 100, 10)
  s.maxIngestConcurrency = clampInt(s.maxIngestConcurrency, 1, 3, 1)
  s.maxProviderConcurrency = clampInt(s.maxProviderConcurrency, 1, 3, 1)
  // 模型必须按单次操作选择；不再保留插件级默认模型。
  delete s.defaultModel
  // 摄入默认模型：非法形状归一为 null（回落 DSH 默认），不报错。
  const ingestModelBefore = JSON.stringify(s.ingestModel ?? null)
  s.ingestModel = normalizeModel(s.ingestModel)
  if (ingestModelBefore !== JSON.stringify(s.ingestModel)) changes.push('ingestModel 形状非法，已归一为 null')
  const freshBefore = JSON.stringify(s.freshnessDefaults ?? null)
  s.freshnessDefaults = normalizeFreshness(s.freshnessDefaults)
  if (freshBefore !== JSON.stringify(s.freshnessDefaults)) changes.push('freshnessDefaults 越界或缺失，已归一化')
  for (const k of Object.keys(before)) {
    if (String(before[k]) !== String(s[k])) changes.push(`${k} 越界（${String(before[k])} → ${s[k]}）`)
  }
  return { settings: s, changes }
}

/** 只接受白名单字段的局部更新，其它字段原样忽略。 */
export function sanitizeSettingsPatch(patch = {}) {
  const picked = {}
  const rejected = []
  for (const [k, v] of Object.entries(patch ?? {})) {
    if (!SETTINGS_KEYS.includes(k)) {
      rejected.push(k)
      continue
    }
    picked[k] = v
  }
  const { settings, changes } = normalizeSettings({ ...DEFAULT_SETTINGS, ...picked })
  return { patch: settings, rejected, changes }
}

/**
 * 修复插件配置：
 * - vaults 去重（同 path 只留第一条，名字取非空者）
 * - activeVault 指向的库不在列表时补回列表（不删原字段）
 * - settings 归一化
 */
export function repairPluginConfig(cfg = {}) {
  const next = { ...(cfg ?? {}) }
  const changes = []
  const seen = new Set()
  const vaults = []
  for (const v of Array.isArray(next.vaults) ? next.vaults : []) {
    if (!v || typeof v.path !== 'string' || !v.path) {
      changes.push('丢弃了没有 path 的库项')
      continue
    }
    if (seen.has(v.path)) {
      changes.push(`合并重复库项：${v.path}`)
      continue
    }
    seen.add(v.path)
    vaults.push({ ...v, name: v.name || v.path.split(/[\\/]/).filter(Boolean).pop() || v.path })
  }
  next.vaults = vaults

  const active = typeof next.activeVault === 'string' && next.activeVault ? next.activeVault : null
  if (active && !seen.has(active)) {
    vaults.push({ path: active, name: active.split(/[\\/]/).filter(Boolean).pop() || active, addedAt: new Date().toISOString() })
    next.activeVault = active
    changes.push(`活动库不在列表里，已补回：${active}`)
  } else if (!active) {
    next.activeVault = null
  } else {
    next.activeVault = active
  }

  const norm = normalizeSettings(next.settings)
  if (norm.changes.length) changes.push(...norm.changes)
  next.settings = norm.settings
  return { config: next, changes }
}
