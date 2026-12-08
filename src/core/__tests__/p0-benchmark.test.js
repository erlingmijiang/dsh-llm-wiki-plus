import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { hashMatches, CHUNK_LOC } from '../../../scripts/p0-benchmark.mjs'
import { SearchIndex, makeDoc } from '../search-index.js'
import { openVault } from '../lib.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }

test('hashMatches：只认 64 位全等或 16 位前缀全等', () => {
  const actual = 'a'.repeat(64)
  assert.equal(hashMatches(actual, actual), true)
  assert.equal(hashMatches('a'.repeat(16), actual), true)
  // 前 16 位相同、后续不同的 64 位哈希必须失败
  assert.equal(hashMatches('a'.repeat(16) + 'b'.repeat(48), actual), false)
  // 任意短前缀不接受
  assert.equal(hashMatches('a'.repeat(8), actual), false)
  assert.equal(hashMatches('a'.repeat(16), 'b'.repeat(64)), false)
  assert.equal(hashMatches(null, actual), false)
})

test('CHUNK_LOC：全串锚定，拒绝畸形定位', () => {
  assert.ok(CHUNK_LOC.test('chunk:0'))
  assert.ok(CHUNK_LOC.test('chunk:0,2,13'))
  assert.equal(CHUNK_LOC.test('chunk:,'), false)
  assert.equal(CHUNK_LOC.test('notchunk:0'), false)
  assert.equal(CHUNK_LOC.test('chunk:0x'), false)
  assert.equal(CHUNK_LOC.test('chunk:0 extra'), false)
})

test('快查打分：精确实体名命中不得被单个高 IDF 泛词压过（协同因子+标题加权）', () => {
  const idx = new SearchIndex()
  // bm25 出现在 5 个文档；「原理」只出现在 3 个文档 → IDF(原理) > IDF(bm25)，复现原缺陷条件
  idx.add(makeDoc({ id: 'entity:bm25', kind: 'entity', title: 'bm25', body: '词袋模型 排序函数', ref: { entity: 'ent_bm25' } }))
  for (let i = 0; i < 4; i++) idx.add(makeDoc({ id: `claim:b${i}`, kind: 'claim', title: `bm25 uses 特性${i}`, body: '来源 notes/x.md', ref: { claim: `b${i}` } }))
  for (let i = 0; i < 3; i++) idx.add(makeDoc({ id: `claim:p${i}`, kind: 'claim', title: `KV Cache related_to 对象${i}`, body: '原理讲解 内容', ref: { claim: `p${i}` } }))
  const hits = idx.search('BM25 原理', { limit: 10 })
  const firstBm25 = hits.findIndex((h) => /bm25/i.test(h.doc.title))
  const firstOnlyPrinciple = hits.findIndex((h) => h.doc.id.startsWith('claim:p'))
  assert.ok(firstBm25 >= 0, 'bm25 文档必须命中')
  assert.ok(firstBm25 < firstOnlyPrinciple, 'bm25 命中必须排在仅匹配「原理」的文档之前')
})

test('快查打分：覆盖更多查询词的文档优先（协同因子）', () => {
  const idx = new SearchIndex()
  idx.add(makeDoc({ id: 'both', kind: 'page', title: '混合检索', body: 'bm25 与稠密向量 融合', ref: { path: 'wiki/a.md' } }))
  idx.add(makeDoc({ id: 'one', kind: 'page', title: '别的页', body: 'bm25', ref: { path: 'wiki/b.md' } }))
  const hits = idx.search('bm25 混合检索', { limit: 5 })
  assert.equal(hits[0].doc.id, 'both')
})

test('rebuildIndex：导航文件 index.md / index.full.md 不进快查', async () => {
  const vault = tmp('navexcl')
  const wiki = openVault(vault, { autoInit: true })
  wiki.upsertEntity({ id: 'ent_x', canonical: '测试实体', type: 'Artifact' })
  fs.mkdirSync(path.join(vault, 'wiki'), { recursive: true })
  fs.writeFileSync(path.join(vault, 'wiki', 'index.md'), '# Wiki Index\n导航内容\n', 'utf8')
  fs.writeFileSync(path.join(vault, 'wiki', 'index.full.md'), '# Wiki Full Index\n完整目录\n', 'utf8')
  await wiki.rebuildIndex()
  const idx = wiki.loadSearchIndex()
  assert.ok(!idx.docs.has('page:wiki/index.md'))
  assert.ok(!idx.docs.has('page:wiki/index.full.md'))
  assert.ok(idx.docs.has('entity:ent_x'))
})
