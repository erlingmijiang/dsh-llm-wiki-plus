import test from 'node:test'
import assert from 'node:assert/strict'

import { SearchIndex, makeDoc } from '../search-index.js'
import {
  DEFAULT_RRF_K,
  weightedRRF,
  buildShadowRoutes,
  compareRankings,
} from '../retrieval-fusion.js'

const closeTo = (actual, expected, epsilon = 1e-12) => {
  assert.ok(Math.abs(actual - expected) < epsilon, `${actual} 应接近 ${expected}`)
}

function seedIndex() {
  const idx = new SearchIndex()
  idx.add(makeDoc({
    id: 'entity:ent_kv',
    kind: 'entity',
    title: 'KV Cache',
    body: '键值缓存\n推理加速',
    ref: { entity: 'ent_kv', type: 'Concept' },
  }))
  idx.add(makeDoc({
    id: 'claim:clm_kv',
    kind: 'claim',
    title: 'KV Cache uses 显存',
    body: '{"stage":"decode"}',
    ref: { claim: 'clm_kv', s: 'ent_kv', p: 'uses', o: 'ent_mem', status: 'asserted' },
  }))
  idx.add(makeDoc({
    id: 'page:wiki/kv.md',
    kind: 'page',
    title: 'KV Cache 页面',
    body: '页面正文',
    ref: { path: 'wiki/kv.md' },
  }))
  return idx
}

test('weightedRRF：排名公式使用 1-based rank 与 k', () => {
  const result = weightedRRF([
    { name: 'base', hits: [{ id: 'a' }, { id: 'b' }] },
  ], { k: 60 })

  assert.equal(result.shadow, true)
  assert.equal(result.not_default, true)
  assert.deepEqual(result.hits.map((h) => h.id), ['a', 'b'])
  closeTo(result.hits[0].score, 1 / 61)
  closeTo(result.hits[1].score, 1 / 62)
  assert.equal(result.hits[0].contributions[0].rank, 1)
})

test('weightedRRF：路权重参与总分且保留逐项贡献', () => {
  const result = weightedRRF([
    { name: 'strong', weight: 2, hits: [{ id: 'x', title: '保留字段' }] },
    { name: 'other', weight: 1, hits: [{ id: 'y' }, { id: 'x' }] },
  ], { k: 60 })
  const x = result.hits.find((h) => h.id === 'x')

  closeTo(x.score, 2 / 61 + 1 / 62)
  assert.equal(x.title, '保留字段')
  assert.deepEqual(x.contributions.map((c) => [c.route, c.rank, c.weight]), [
    ['strong', 1, 2],
    ['other', 2, 1],
  ])
  closeTo(x.contributions[0].contribution, 2 / 61)
  closeTo(x.contributions[1].contribution, 1 / 62)
})

test('weightedRRF：路内重复只取最好名次，跨路同 id 合并且不重复计数', () => {
  const result = weightedRRF([
    { name: 'a', hits: [{ id: 'x' }, { id: 'a' }, { id: 'x' }] },
    { name: 'b', hits: [{ id: 'z' }, { id: 'x' }, { id: 'x' }] },
  ], { k: 60 })
  const x = result.hits.find((h) => h.id === 'x')

  closeTo(x.score, 1 / 61 + 1 / 62)
  assert.equal(x.contributions.length, 2)
  assert.deepEqual(x.contributions.map((c) => c.rank), [1, 2])
  assert.equal(result.routeStats[0].uniqueHits, 2)
  assert.equal(result.hits.filter((h) => h.id === 'x').length, 1)
  assert.ok(result.hits.every((h) => Number.isFinite(h.score)))
})

test('weightedRRF：同分按 id 排序，与输入路顺序无关', () => {
  const a = weightedRRF([
    { name: 'one', hits: [{ id: 'b' }] },
    { name: 'two', hits: [{ id: 'a' }] },
  ])
  const b = weightedRRF([
    { name: 'two', hits: [{ id: 'a' }] },
    { name: 'one', hits: [{ id: 'b' }] },
  ])

  assert.deepEqual(a.hits.map((h) => h.id), ['a', 'b'])
  assert.deepEqual(b.hits.map((h) => h.id), ['a', 'b'])
  assert.equal(a.hits[0].score, a.hits[1].score)
})

test('weightedRRF：空输入与空查询路返回带 shadow 标记的空结果', () => {
  for (const input of [[], null, { routes: [] }, [{ name: 'empty', hits: [] }]]) {
    const result = weightedRRF(input)
    assert.deepEqual(result.hits, [])
    assert.equal(result.shadow, true)
    assert.equal(result.not_default, true)
  }
})

test('weightedRRF：NaN/Infinity/负数/零权重被忽略，非法 k 不产生 NaN', () => {
  const invalid = weightedRRF([
    { name: 'nan', weight: Number.NaN, hits: [{ id: 'nan' }] },
    { name: 'infinity', weight: Number.POSITIVE_INFINITY, hits: [{ id: 'inf' }] },
    { name: 'negative', weight: -2, hits: [{ id: 'neg' }] },
    { name: 'zero', weight: 0, hits: [{ id: 'zero' }] },
    { name: 'string', weight: '2', hits: [{ id: 'string' }] },
  ], { k: -10 })
  assert.deepEqual(invalid.hits, [])
  assert.equal(invalid.k, DEFAULT_RRF_K)
  assert.ok(invalid.routeStats.every((r) => r.ignored))

  const valid = weightedRRF([
    { name: 'negative', weight: -100, hits: [{ id: 'x' }] },
    { name: 'default-weight', hits: [{ id: 'x' }] },
  ], { k: Number.NaN })
  assert.equal(valid.hits.length, 1)
  closeTo(valid.hits[0].score, 1 / 61)
  assert.ok(Number.isFinite(valid.hits[0].score))
})

test('weightedRRF：limit 控制 top-k，limit=0 返回空且不修改输入', () => {
  const routes = [{ name: 'base', hits: [{ id: 'c' }, { id: 'a' }, { id: 'b' }] }]
  const snapshot = structuredClone(routes)
  const top2 = weightedRRF(routes, { limit: 2, k: 0 })
  assert.deepEqual(top2.hits.map((h) => h.id), ['c', 'a'])
  assert.equal(top2.limit, 2)
  assert.deepEqual(weightedRRF(routes, { limit: 0 }).hits, [])
  assert.deepEqual(routes, snapshot)
})

test('buildShadowRoutes：主索引路 + 实体/断言元数据路，融合带 shadow 标记', () => {
  const idx = seedIndex()
  const shadow = buildShadowRoutes({ index: idx, query: '键值缓存', limit: 10 })

  assert.equal(shadow.shadow, true)
  assert.equal(shadow.not_default, true)
  assert.deepEqual(shadow.routes.map((r) => r.name), ['search-index', 'entity-claim-metadata'])
  assert.equal(shadow.routes[0].hits[0].id, 'entity:ent_kv')
  assert.ok(shadow.routes[1].hits.some((h) => h.id === 'entity:ent_kv'))
  assert.ok(shadow.routes[1].hits.every((h) => ['entity', 'claim'].includes(h.doc.kind)))

  const fused = weightedRRF(shadow, { limit: 5 })
  assert.equal(fused.shadow, true)
  assert.equal(fused.not_default, true)
  assert.ok(fused.hits.every((h) => h.shadow && h.not_default))
  assert.ok(fused.hits.find((h) => h.id === 'entity:ent_kv').contributions.length >= 1)
})

test('buildShadowRoutes：断言关系元数据可产生候选，页面不进入元数据路', () => {
  const idx = seedIndex()
  const shadow = buildShadowRoutes({ index: idx, query: 'uses', limit: 10 })
  const metadata = shadow.routes[1].hits

  assert.ok(metadata.some((h) => h.id === 'claim:clm_kv'))
  assert.ok(metadata.every((h) => h.doc.kind !== 'page'))
})

test('buildShadowRoutes：调用前后默认 SearchIndex.search 结果深等，索引文档不变', () => {
  const idx = seedIndex()
  const beforeHits = idx.search('KV Cache', { limit: 10 })
  const beforeDocs = structuredClone([...idx.docs.entries()])

  const shadow = buildShadowRoutes({ index: idx, query: 'KV Cache', limit: 10 })
  weightedRRF(shadow, { limit: 10 })
  const afterHits = idx.search('KV Cache', { limit: 10 })

  assert.deepEqual(afterHits, beforeHits)
  assert.deepEqual([...idx.docs.entries()], beforeDocs)
  assert.deepEqual(shadow.routes[0].hits, beforeHits.map((h) => ({ ...h, id: h.doc.id })))
})

test('compareRankings：输出 Hit@1/Hit@5/MRR@5 及 top-5 进出变化', () => {
  const baseline = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => ({ id }))
  const fused = ['f', 'e', 'd', 'c', 'b', 'a'].map((id) => ({ id }))
  const result = compareRankings(baseline, fused, ['f'])

  assert.equal(result.shadow, true)
  assert.equal(result.not_default, true)
  assert.equal(result.evaluated, true)
  assert.equal(result.baseline.firstRelevantRank, 6)
  assert.equal(result.baseline.hitAt1, 0)
  assert.equal(result.baseline.hitAt5, 0)
  assert.equal(result.baseline.mrrAt5, 0)
  assert.equal(result.fused.firstRelevantRank, 1)
  assert.equal(result.fused.hitAt1, 1)
  assert.equal(result.fused.hitAt5, 1)
  assert.equal(result.fused.mrrAt5, 1)
  assert.deepEqual(result.delta, { hitAt1: 1, hitAt5: 1, mrrAt5: 1 })
  assert.deepEqual(result.topK.entered, ['f'])
  assert.deepEqual(result.topK.exited, ['a'])
  assert.ok(result.topKChanges.some((r) => r.id === 'f' && r.change === 'entered'))
  assert.ok(result.topKChanges.some((r) => r.id === 'a' && r.change === 'exited'))
})

test('compareRankings：匹配 P0 expect.claim/entity/path/titleIncludes', () => {
  const hits = [
    { id: 'claim:x', doc: { id: 'claim:x', title: '其他', ref: { claim: 'x' } } },
    { id: 'claim:target', doc: { id: 'claim:target', title: 'KV Cache 原理', ref: { claim: 'target', path: 'wiki/kv.md' } } },
  ]
  const byClaim = compareRankings(hits, hits, {
    id: 'q01', kind: 'search', query: 'KV Cache', expect: { claim: 'target' },
  })
  assert.equal(byClaim.baseline.firstRelevantRank, 2)
  assert.equal(byClaim.baseline.hitAt5, 1)
  assert.equal(byClaim.baseline.mrrAt5, 0.5)

  const byFields = compareRankings(hits, hits, {
    relevantIds: ['claim:target'],
  })
  assert.equal(byFields.fused.hitAt1, 0)
  assert.equal(byFields.fused.hitAt5, 1)

  const byTitle = compareRankings(hits, hits, { expect: { titleIncludes: 'cache 原理' } })
  assert.equal(byTitle.baseline.firstRelevantRank, 2)
  const byEntity = compareRankings(
    [{ id: 'entity:e1', doc: { id: 'entity:e1', ref: { entity: 'e1' } } }],
    [{ id: 'entity:e1', doc: { id: 'entity:e1', ref: { entity: 'e1' } } }],
    { expect: { entity: 'e1' } },
  )
  assert.equal(byEntity.fused.hitAt1, 1)
  const byPath = compareRankings(hits, hits, { expect: { path: 'wiki/kv.md' } })
  assert.equal(byPath.fused.firstRelevantRank, 2)
})

test('compareRankings：无 golden/source 待解析时不伪造指标；负例按零命中比较', () => {
  const hits = [{ id: 'a' }]
  const noGolden = compareRankings(hits, hits)
  assert.equal(noGolden.evaluated, false)
  assert.equal(noGolden.baseline.hitAt1, null)
  assert.equal(noGolden.delta.mrrAt5, null)

  const source = compareRankings(hits, hits, { expect: { source: 'notes/a.md' } })
  assert.equal(source.evaluated, false)
  assert.match(source.relevanceReason, /matchGolden|relevantIds/)

  const matcher = compareRankings(hits, [{ id: 'b' }, ...hits], () => true)
  assert.equal(matcher.baseline.hitAt1, 1)
  assert.equal(matcher.fused.firstRelevantRank, 1)

  const negative = compareRankings([], [{ id: 'x' }], { expect: { none: true } })
  assert.equal(negative.negative.baselinePassed, true)
  assert.equal(negative.negative.fusedPassed, false)
})
