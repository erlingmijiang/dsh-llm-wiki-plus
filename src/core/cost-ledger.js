// 成本台账：LLM 调用记录 + 按源/操作/模型聚合。
// 存储：.wiki/cost-ledger.jsonl（append-only）。

import fs from 'node:fs'
import path from 'node:path'
import { vaultPaths, appendJsonl, readJsonl } from './store.js'

const COST_FILE = '.wiki/cost-ledger.jsonl'

function costPath(vaultRoot) {
  return path.join(vaultRoot, COST_FILE)
}

/** 记一次 LLM 调用。 */
export function recordCost(vaultRoot, entry) {
  const rec = {
    ts: new Date().toISOString(),
    operation: entry.operation,   // 'ingest_outline' | 'ingest_extract' | 'deep_query' | 'embed' | ...
    source: entry.source ?? null,
    model: entry.model ?? 'unknown',
    provider: entry.provider ?? 'unknown',
    promptTokens: entry.promptTokens ?? 0,
    completionTokens: entry.completionTokens ?? 0,
    totalTokens: entry.totalTokens ?? (entry.promptTokens ?? 0) + (entry.completionTokens ?? 0),
    durationMs: entry.durationMs ?? 0,
    success: entry.success ?? true,
    error: entry.error ?? null,
    metadata: entry.metadata ?? {},
  }
  appendJsonl(costPath(vaultRoot), rec)
  return rec
}

/** 读全部成本记录。 */
export async function readCosts(vaultRoot, filter = {}) {
  const p = costPath(vaultRoot)
  if (!fs.existsSync(p)) return []
  const all = []
  await readJsonl(p, (rec) => all.push(rec))
  return all.filter((r) => {
    if (filter.source && r.source !== filter.source) return false
    if (filter.operation && r.operation !== filter.operation) return false
    if (filter.model && r.model !== filter.model) return false
    if (filter.since && r.ts < filter.since) return false
    if (filter.until && r.ts > filter.until) return false
    return true
  })
}

/** 聚合：按源/操作/模型分组求和。 */
export async function aggregateCosts(vaultRoot, groupBy = 'operation') {
  const all = await readCosts(vaultRoot)
  const groups = new Map()
  for (const r of all) {
    const key = r[groupBy] ?? 'unknown'
    if (!groups.has(key)) {
      groups.set(key, {
        key,
        calls: 0,
        promptTokens: 0,
        completionTokens: 0,
        totalTokens: 0,
        durationMs: 0,
        failures: 0,
      })
    }
    const g = groups.get(key)
    g.calls++
    g.promptTokens += r.promptTokens
    g.completionTokens += r.completionTokens
    g.totalTokens += r.totalTokens
    g.durationMs += r.durationMs
    if (!r.success) g.failures++
  }
  return [...groups.values()].sort((a, b) => b.totalTokens - a.totalTokens)
}

/** 单源成本预估：根据历史记录估算摄入一个源的平均成本。 */
export async function estimateSourceCost(vaultRoot, sourceLength) {
  const all = await readCosts(vaultRoot, { operation: 'ingest_extract' })
  if (!all.length) {
    // 无历史：按经验值估（每 1000 字 ≈ 1 次调用，每次 ~2000 token）
    const estimated = Math.ceil(sourceLength / 1000) * 2000
    return {
      estimatedTokens: estimated,
      estimatedCalls: Math.ceil(sourceLength / 1000),
      confidence: 'low',
      basis: '无历史数据，按经验值估',
    }
  }
  // 有历史：按 token/字符 比率估
  const totalTokens = all.reduce((s, r) => s + r.totalTokens, 0)
  const totalChars = all.reduce((s, r) => s + (r.metadata?.sourceLength ?? 6000), 0)
  const ratio = totalChars ? totalTokens / totalChars : 0.5
  return {
    estimatedTokens: Math.ceil(sourceLength * ratio),
    estimatedCalls: Math.ceil(sourceLength / 6000),
    confidence: 'medium',
    basis: `基于 ${all.length} 次历史摄入，token/字符比 ${ratio.toFixed(3)}`,
  }
}

/** 成本报告：按时间段汇总。 */
export async function costReport(vaultRoot, { since = null, until = null } = {}) {
  const all = await readCosts(vaultRoot, { since, until })
  const byOp = await aggregateCosts(vaultRoot, 'operation')
  const byModel = await aggregateCosts(vaultRoot, 'model')
  const bySource = await aggregateCosts(vaultRoot, 'source')
  const total = {
    calls: all.length,
    totalTokens: all.reduce((s, r) => s + r.totalTokens, 0),
    promptTokens: all.reduce((s, r) => s + r.promptTokens, 0),
    completionTokens: all.reduce((s, r) => s + r.completionTokens, 0),
    durationMs: all.reduce((s, r) => s + r.durationMs, 0),
    failures: all.filter((r) => !r.success).length,
  }
  return {
    period: { since, until },
    total,
    byOperation: byOp,
    byModel,
    bySource: bySource.slice(0, 20), // 只显示 top 20 源
  }
}
