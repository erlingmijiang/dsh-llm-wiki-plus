// M2 验收：深查 + 图索引 + 查询模板。

import fs from 'node:fs'
import path from 'node:path'
import { openVault, Wiki } from '../src/core/lib.js'
import { buildGraph } from '../src/core/graph-index.js'
import { deepQuery, QUERY_TEMPLATES } from '../src/core/query-templates.js'

const VAULT = 'D:/桌面/AgentWorspace/llm_wiki优化/.m2-test-vault'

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
console.log('[M2] vault:', VAULT)

// ── 造测试数据 ────────────────────────────────────────────────
// 依赖链：App → Framework → Library → Core
wiki.upsertEntity({ id: 'ent_app', canonical: 'MyApp', type: 'Artifact' })
wiki.upsertEntity({ id: 'ent_framework', canonical: 'React', type: 'Library' })
wiki.upsertEntity({ id: 'ent_lib', canonical: 'Redux', type: 'Library' })
wiki.upsertEntity({ id: 'ent_core', canonical: 'JavaScript', type: 'Library' })
wiki.upsertEntity({ id: 'ent_theory_a', canonical: '理论A', type: 'Theory' })
wiki.upsertEntity({ id: 'ent_theory_b', canonical: '理论B', type: 'Theory' })
wiki.upsertEntity({ id: 'ent_theory_c', canonical: '理论C', type: 'Theory' })
wiki.upsertEntity({ id: 'ent_isolated', canonical: '孤岛概念', type: 'Concept' })

// 依赖链
await wiki.assert({ s: 'ent_app', p: 'depends_on', o: 'ent_framework', ev: [{ src: 'a.md', hash: 'h1' }], conf: 0.95, t: { asserted_at: '2024-01-01' } })
await wiki.assert({ s: 'ent_framework', p: 'depends_on', o: 'ent_lib', ev: [{ src: 'b.md', hash: 'h2' }], conf: 0.9, t: { asserted_at: '2024-02-01' } })
await wiki.assert({ s: 'ent_lib', p: 'depends_on', o: 'ent_core', ev: [{ src: 'c.md', hash: 'h3' }], conf: 0.95, t: { asserted_at: '2024-03-01' } })
await wiki.assert({ s: 'ent_app', p: 'uses', o: 'ent_lib', ev: [{ src: 'd.md', hash: 'h4' }], conf: 0.9, t: { asserted_at: '2024-04-01' } })

// 分歧
await wiki.assert({ s: 'ent_theory_a', p: 'argues_for', o: 'ent_theory_b', ev: [{ src: 'e.md', hash: 'h5' }], conf: 0.8, status: 'contested', t: { asserted_at: '2024-05-01' } })
await wiki.assert({ s: 'ent_theory_a', p: 'argues_for', o: 'ent_theory_c', ev: [{ src: 'f.md', hash: 'h6' }], conf: 0.8, status: 'contested', t: { asserted_at: '2024-06-01' } })

// 低置信度（不连孤岛，让孤岛真正孤立）
await wiki.assert({ s: 'ent_app', p: 'related_to', o: 'ent_core', ev: [{ src: 'g.md', hash: 'h7' }], conf: 0.3, t: { asserted_at: '2024-07-01' } })

console.log('[M2] 测试数据准备完成')

// ── 测试 1：图索引构建 ─────────────────────────────────────────
console.log('\n--- 测试 1：图索引 ---')
const entities = wiki.entities()
const claims = await wiki.allClaims()
const graph = buildGraph(claims, entities)
const stats = graph.stats()
console.log('图统计:', stats)
console.assert(stats.nodes >= 7, '至少 7 个节点')
console.assert(stats.edges >= 6, '至少 6 条边')

// ── 测试 2：影响面查询 ─────────────────────────────────────────
console.log('\n--- 测试 2：影响面 ---')
const impact = await deepQuery(wiki, { template: 'impact', seed: 'JavaScript', query: 'JavaScript 的影响面' })
console.log('答案:', impact.answer)
console.log('受影响实体:', impact.affected?.map((a) => `${a.name}(hop${a.hop})`))
console.assert(impact.affected?.length >= 2, 'JavaScript 应影响 Redux 和 React（2 跳）')

// ── 测试 3：沿革查询 ───────────────────────────────────────────
console.log('\n--- 测试 3：沿革 ---')
const history = await deepQuery(wiki, { template: 'history', seed: 'MyApp', query: 'MyApp 的演变' })
console.log('答案:', history.answer)
console.log('时间线:', history.items?.map((i) => `${i.time?.slice(0, 10)} ${i.statement}`))
console.assert(history.items?.length >= 2, 'MyApp 至少 2 条记录')

// ── 测试 4：分歧查询 ───────────────────────────────────────────
console.log('\n--- 测试 4：分歧 ---')
const dispute = await deepQuery(wiki, { template: 'dispute', query: '库里的分歧' })
console.log('答案:', dispute.answer)
console.assert(dispute.items?.length >= 1, '至少 1 组分歧')

// ── 测试 5：缺口查询 ───────────────────────────────────────────
console.log('\n--- 测试 5：缺口 ---')
const gap = await deepQuery(wiki, { template: 'gap', query: '库里的缺口' })
console.log('答案:', gap.answer)
console.log('孤岛:', gap.isolatedEntities?.map((e) => e.name))
console.assert(gap.isolatedEntities?.some((e) => e.name === '孤岛概念'), '应发现孤岛')
console.assert(gap.lowConfClaims?.length >= 1, '应发现低置信度断言')

// ── 测试 6：自动模板识别 ───────────────────────────────────────
console.log('\n--- 测试 6：自动模板识别 ---')
const auto1 = await deepQuery(wiki, { query: 'JavaScript 的依赖影响面', seed: 'JavaScript' })
console.assert(auto1.template === 'impact', '应识别为 impact')
const auto2 = await deepQuery(wiki, { query: '库里有哪些分歧' })
console.assert(auto2.template === 'dispute', '应识别为 dispute')

// ── 测试 7：种子解析 ───────────────────────────────────────────
console.log('\n--- 测试 7：种子解析 ---')
const noSeed = await deepQuery(wiki, { template: 'impact', seed: '不存在的实体', query: '不存在的实体' })
console.assert(noSeed.error, '找不到种子应报错')
console.log('找不到种子时的返回:', noSeed.error)

// ── 总结 ───────────────────────────────────────────────────────
console.log('\n========== M2 验收核对 ==========')
const pass = []
const fail = []
function check(name, cond) {
  (cond ? pass : fail).push(name)
  console.log(`${cond ? '✓' : '✗'} ${name}`)
}
check('图索引构建', stats.nodes >= 7 && stats.edges >= 6)
check('影响面查询', impact.affected?.length >= 2)
check('沿革查询', history.items?.length >= 2)
check('分歧查询', dispute.items?.length >= 1)
check('缺口查询', gap.isolatedEntities?.length >= 1)
check('自动模板识别', auto1.template === 'impact' && auto2.template === 'dispute')
check('种子解析错误处理', !!noSeed.error)

console.log(`\n通过 ${pass.length} 项，失败 ${fail.length} 项`)
if (fail.length) {
  console.log('失败项:', fail)
  process.exit(1)
}
console.log('\n[M2] 验收通过。')
