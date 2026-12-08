// M4 验收：成本台账 + 多机同步 + 导入器 + 评估集。

import fs from 'node:fs'
import path from 'node:path'
import { openVault, Wiki } from '../src/core/lib.js'
import { recordCost, costReport, estimateSourceCost, aggregateCosts } from '../src/core/cost-ledger.js'
import { deviceIdentity, detectSyncConflict, markSynced, scanSyncConflicts, syncConflictReport } from '../src/core/sync.js'
import { importLegacyWiki, importObsidianVault } from '../src/core/importer.js'
import { ingestSource } from '../src/core/ingest-pipeline.js'

const VAULT = 'D:/桌面/AgentWorspace/llm_wiki优化/.m4-test-vault'

// 清库
if (fs.existsSync(VAULT)) {
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) { walk(full); try { fs.rmdirSync(full) } catch {} }
      else { try { fs.unlinkSync(full) } catch {} }
    }
  }
  walk(VAULT)
  try { fs.rmdirSync(VAULT) } catch {}
}
fs.mkdirSync(VAULT, { recursive: true })
const wiki = openVault(VAULT, { autoInit: true })
console.log('[M4] vault:', VAULT)

// ── 测试 1：成本台账 ────────────────────────────────────────────
console.log('\n--- 测试 1：成本台账 ---')
recordCost(VAULT, { operation: 'ingest_outline', source: 'raw/sources/a.md', model: 'gpt-4', promptTokens: 1000, completionTokens: 200, durationMs: 5000 })
recordCost(VAULT, { operation: 'ingest_extract', source: 'raw/sources/a.md', model: 'gpt-4', promptTokens: 2000, completionTokens: 500, durationMs: 8000, metadata: { sourceLength: 10000 } })
recordCost(VAULT, { operation: 'ingest_extract', source: 'raw/sources/b.md', model: 'gpt-4', promptTokens: 1800, completionTokens: 400, durationMs: 7000, metadata: { sourceLength: 8000 } })
recordCost(VAULT, { operation: 'deep_query', source: null, model: 'gpt-4', promptTokens: 500, completionTokens: 300, durationMs: 3000 })

const report = await costReport(VAULT)
console.log('成本报告:', {
  totalCalls: report.total.calls,
  totalTokens: report.total.totalTokens,
  byOp: report.byOperation.map((o) => `${o.key}:${o.calls}次/${o.totalTokens}tok`),
})
console.assert(report.total.calls === 4, '4 次调用')
console.assert(report.total.totalTokens === 6700, '总 token 6700')

// 按操作聚合
const byOp = await aggregateCosts(VAULT, 'operation')
console.assert(byOp.find((o) => o.key === 'ingest_extract')?.calls === 2, 'ingest_extract 2 次')

// ── 测试 2：成本预估 ────────────────────────────────────────────
console.log('\n--- 测试 2：成本预估 ---')
const est = await estimateSourceCost(VAULT, 12000)
console.log('预估:', est)
console.assert(est.estimatedTokens > 0, '预估 token > 0')
console.assert(est.confidence === 'medium', '有历史数据，置信度 medium')

// ── 测试 3：设备身份 ────────────────────────────────────────────
console.log('\n--- 测试 3：设备身份 ---')
const dev = deviceIdentity(VAULT)
console.log('设备:', dev)
console.assert(dev.deviceId.startsWith('dev_'), '设备 ID 格式正确')

// ── 测试 4：同步冲突检测 ────────────────────────────────────────
console.log('\n--- 测试 4：同步冲突检测 ---')
// 先标记一个文件已同步
const testFile = 'wiki/entities/test.md'
const full = path.join(VAULT, testFile)
fs.mkdirSync(path.dirname(full), { recursive: true })
fs.writeFileSync(full, '# Test\noriginal content\n', 'utf8')
markSynced(VAULT, testFile, 'dev_other')

// 无冲突
let conflict = detectSyncConflict(VAULT, testFile)
console.assert(conflict === null, '未修改时应无冲突')

// 模拟外部修改（改内容 + 改 mtime）
fs.writeFileSync(full, '# Test\nmodified by another device\n', 'utf8')
const futureTime = new Date(Date.now() + 10000)
fs.utimesSync(full, futureTime, futureTime)
conflict = detectSyncConflict(VAULT, testFile)
console.log('冲突:', conflict)
console.assert(conflict !== null, '应检测到冲突')
console.assert(conflict.lastDevice === 'dev_other', '记录上次设备')

// 扫描
const conflicts = scanSyncConflicts(VAULT)
const syncReport = syncConflictReport(conflicts)
console.log('同步报告:', syncReport.summary)
console.assert(syncReport.hasConflict, '应有冲突')

// ── 测试 5：旧库导入器 ──────────────────────────────────────────
console.log('\n--- 测试 5：旧库导入器 ---')
// 造一个迷你旧库
const legacyRoot = path.join(VAULT, 'legacy')
fs.mkdirSync(path.join(legacyRoot, 'wiki', 'entities'), { recursive: true })
fs.mkdirSync(path.join(legacyRoot, 'wiki', 'concepts'), { recursive: true })
fs.writeFileSync(path.join(legacyRoot, 'wiki', 'entities', 'react.md'), `---
type: entity
title: React
---
# React
前端框架，与 [[Redux]] 配合。
`, 'utf8')
fs.writeFileSync(path.join(legacyRoot, 'wiki', 'concepts', 'redux.md'), `---
type: concept
title: Redux
---
# Redux
状态管理，被 [[React]] 使用。
`, 'utf8')

const importStats = await importLegacyWiki(wiki, legacyRoot, { maxPages: 10 })
console.log('导入统计:', importStats)
console.assert(importStats.entities >= 2, '至少导入 2 个实体')
console.assert(importStats.claims >= 1, '至少 1 条断言')

// ── 测试 6：Obsidian 导入器 ─────────────────────────────────────
console.log('\n--- 测试 6：Obsidian 导入器 ---')
const obsRoot = path.join(VAULT, 'obsidian')
fs.mkdirSync(obsRoot, { recursive: true })
fs.writeFileSync(path.join(obsRoot, 'note1.md'), '# 笔记一\n链到 [[笔记二]]。\n', 'utf8')
fs.writeFileSync(path.join(obsRoot, 'note2.md'), '# 笔记二\n链回 [[笔记一]]。\n', 'utf8')

const obsStats = await importObsidianVault(wiki, obsRoot, { maxNotes: 10 })
console.log('Obsidian 导入:', obsStats)
console.assert(obsStats.entities >= 2, '至少 2 个实体')
console.assert(obsStats.claims >= 1, '至少 1 条断言')

// ── 测试 7：摄入带成本记录 ──────────────────────────────────────
console.log('\n--- 测试 7：摄入带成本 ---')
const SRC = 'raw/sources/cost-test.md'
const srcFull = path.join(VAULT, SRC)
fs.mkdirSync(path.dirname(srcFull), { recursive: true })
fs.writeFileSync(srcFull, '# 测试\n内容。'.repeat(100), 'utf8')

wiki.upsertEntity({ id: 'ent_x', canonical: 'X', type: 'Library' })
wiki.upsertEntity({ id: 'ent_y', canonical: 'Y', type: 'Library' })

const mockLlm = async ({ phase }) => {
  if (phase === 'outline') return { outline: '测试大纲', promptTokens: 100, completionTokens: 50 }
  return { claims: [], promptTokens: 200, completionTokens: 100 }
}
const ingestResult = await ingestSource(wiki, SRC, { llm: mockLlm, model: 'test-model' })
console.log('摄入结果:', { status: ingestResult.status, llmCalls: ingestResult.llmCalls })
console.assert(ingestResult.status === 'ok', '摄入成功')

// 验证成本已记录
const costs = await costReport(VAULT)
const ingestCosts = costs.byOperation.filter((o) => o.key.startsWith('ingest_'))
console.log('摄入成本:', ingestCosts.map((o) => `${o.key}:${o.calls}次`))
console.assert(ingestCosts.length > 0, '应有摄入成本记录')

// ── 总结 ───────────────────────────────────────────────────────
console.log('\n========== M4 验收核对 ==========')
const pass = []
const fail = []
function check(name, cond) {
  (cond ? pass : fail).push(name)
  console.log(`${cond ? '✓' : '✗'} ${name}`)
}
check('成本台账', report.total.calls === 4 && report.total.totalTokens === 6700)
check('成本预估', est.estimatedTokens > 0 && est.confidence === 'medium')
check('设备身份', dev.deviceId.startsWith('dev_'))
check('同步冲突检测', conflict !== null && conflict.lastDevice === 'dev_other')
check('旧库导入', importStats.entities >= 2 && importStats.claims >= 1)
check('Obsidian 导入', obsStats.entities >= 2 && obsStats.claims >= 1)
check('摄入带成本', ingestCosts.length > 0)

console.log(`\n通过 ${pass.length} 项，失败 ${fail.length} 项`)
if (fail.length) {
  console.log('失败项:', fail)
  process.exit(1)
}
console.log('\n[M4] 验收通过。')
