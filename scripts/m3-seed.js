// M3 验收：审阅队列 + 五钩子 + 体检。

import fs from 'node:fs'
import path from 'node:path'
import { openVault, Wiki } from '../src/core/lib.js'
import { enqueue, pendingItems, accept, reject, defer, queueStats, shouldThrottle, REVIEW_KINDS, REVIEW_SEVERITY } from '../src/core/review-queue.js'
import { afterWrite, afterIngest, afterSession, scheduledScan, manualHealthCheck } from '../src/core/hooks.js'

const VAULT = 'D:/桌面/AgentWorspace/llm_wiki优化/.m3-test-vault'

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
console.log('[M3] vault:', VAULT)

// 准备实体
wiki.upsertEntity({ id: 'ent_a', canonical: 'React', type: 'Library' })
wiki.upsertEntity({ id: 'ent_b', canonical: 'Redux', type: 'Library' })
wiki.upsertEntity({ id: 'ent_c', canonical: 'Vue', type: 'Library' })

// ── 测试 1：审阅队列基本操作 ────────────────────────────────────
console.log('\n--- 测试 1：审阅队列 ---')
enqueue(VAULT, { kind: REVIEW_KINDS.CONFLICT, severity: REVIEW_SEVERITY.CONFLICT, title: '冲突A', detail: {} })
enqueue(VAULT, { kind: REVIEW_KINDS.GAP, severity: REVIEW_SEVERITY.GAP, title: '缺口B', detail: {} })
enqueue(VAULT, { kind: REVIEW_KINDS.CLAIM_UPDATE, severity: REVIEW_SEVERITY.CONSTRAINT, title: '约束违规C', detail: {} })

let items = await pendingItems(VAULT, { limit: 10 })
console.log('待审项:', items.map((i) => `${i.title}(${i.severity})`))
console.assert(items.length === 3, '3 条待审')
console.assert(items[0].severity === REVIEW_SEVERITY.CONSTRAINT, '约束违规应排最前')

// 接受一条
await accept(VAULT, items[0].id, '已处理')
items = await pendingItems(VAULT, { limit: 10 })
console.assert(items.length === 2, '接受后剩 2 条')

// 驳回一条
await reject(VAULT, items[0].id, '误报')
items = await pendingItems(VAULT, { limit: 10 })
console.assert(items.length === 1, '驳回后剩 1 条')

// 延后一条
await defer(VAULT, items[0].id, null, '下周再看')
items = await pendingItems(VAULT, { limit: 10 })
console.assert(items.length === 0, '延后后清空')

// 统计
const stats = await queueStats(VAULT)
console.log('队列统计:', stats)
console.assert(stats.accepted === 1 && stats.rejected === 1 && stats.deferred === 1, '统计正确')

// ── 测试 2：限流（放到最后，避免影响后续测试）────────────────────
// 先记录当前状态，测试 2 在末尾跑

// ── 测试 3：写入后钩子（查重）────────────────────────────────────
console.log('\n--- 测试 3：写入后钩子 ---')
await wiki.assert({ s: 'ent_a', p: 'uses', o: 'ent_b', ev: [{ src: 'x.md', hash: 'h1' }], conf: 0.9, t: { asserted_at: new Date().toISOString() } })
// 再写一条完全相同的（同主语同谓词同宾语）
const dup = await wiki.assert({ s: 'ent_a', p: 'uses', o: 'ent_b', ev: [{ src: 'y.md', hash: 'h2' }], conf: 0.9, t: { asserted_at: new Date().toISOString() } })
console.log('重复检测:', dup._afterWrite)
console.assert(dup._afterWrite?.actions?.some((a) => a.type === 'duplicate'), '应检测到重复')

// ── 测试 4：摄入后钩子 ──────────────────────────────────────────
console.log('\n--- 测试 4：摄入后钩子 ---')
const afterIng = await afterIngest(wiki, { status: 'ok', claims: 1 })
console.log('摄入后动作:', afterIng.summary)
console.assert(afterIng.actions.some((a) => a.type === 'render'), '应触发渲染')
console.assert(afterIng.actions.some((a) => a.type === 'reindex'), '应触发重建索引')

// ── 测试 5：会话结束钩子 ────────────────────────────────────────
console.log('\n--- 测试 5：会话结束钩子 ---')
const afterSess = await afterSession(wiki, [
  { s: 'ent_a', p: 'related_to', o: 'ent_c', conf: 0.7 },
])
console.log('会话结束:', afterSess.summary)
console.assert(afterSess.actions.length === 1, '1 条候选入队')

// ── 测试 6：定时扫描钩子 ────────────────────────────────────────
console.log('\n--- 测试 6：定时扫描 ---')
// 造一条过期断言
await wiki.assert({
  s: 'ent_a', p: 'uses', o: 'ent_c',
  ev: [{ src: 'old.md', hash: 'h3' }],
  t: { effective_from: '2020-01-01', effective_to: '2023-01-01', asserted_at: '2023-01-01' },
  conf: 0.8,
})
const scan = await scheduledScan(wiki)
console.log('定时扫描:', scan.summary)
console.assert(scan.actions.some((a) => a.type === 'expired'), '应发现过期断言')

// ── 测试 7：体检 ────────────────────────────────────────────────
console.log('\n--- 测试 7：体检 ---')
const health = await manualHealthCheck(wiki)
console.log('体检:', {
  pages: health.pages,
  claims: health.claims,
  density: health.claimDensityPerPage,
  review: health.review,
  suggestions: health.suggestions,
})
console.assert(health.review !== undefined, '体检应含审阅统计')

// ── 测试 2：限流（最后跑，避免影响其他测试）─────────────────────
console.log('\n--- 测试 2：限流 ---')
for (let i = 0; i < 60; i++) {
  enqueue(VAULT, { kind: REVIEW_KINDS.CLAIM_UPDATE, severity: REVIEW_SEVERITY.SUGGESTION, title: `建议${i}`, detail: {} })
}
const throttled = await shouldThrottle(VAULT, 50)
console.assert(throttled === true, '60 条积压应触发限流')
console.log('限流状态:', throttled)

// ── 总结 ───────────────────────────────────────────────────────
console.log('\n========== M3 验收核对 ==========')
const pass = []
const fail = []
function check(name, cond) {
  (cond ? pass : fail).push(name)
  console.log(`${cond ? '✓' : '✗'} ${name}`)
}
check('审阅队列基本操作', stats.accepted === 1 && stats.rejected === 1 && stats.deferred === 1)
check('限流', throttled === true)
check('写入后查重', dup._afterWrite?.actions?.some((a) => a.type === 'duplicate'))
check('摄入后钩子', afterIng.actions.some((a) => a.type === 'render'))
check('会话结束钩子', afterSess.actions.length === 1)
check('定时扫描', scan.actions.some((a) => a.type === 'expired'))
check('体检含审阅统计', health.review !== undefined)

console.log(`\n通过 ${pass.length} 项，失败 ${fail.length} 项`)
if (fail.length) {
  console.log('失败项:', fail)
  process.exit(1)
}
console.log('\n[M3] 验收通过。')
