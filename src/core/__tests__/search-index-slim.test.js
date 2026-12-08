// P1-A 回归：索引瘦身 v4——只持久化页面派生物；断言/实体文档加载时从真相现算。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../lib.js'
import { SearchIndex, makeDoc, snippetOf, addTruthDocs, searchIndexPath } from '../search-index.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }
const T = { asserted_at: '2026-01-01T00:00:00.000Z' }

async function seedVault() {
  const wiki = openVault(tmp('slim'), { autoInit: true })
  wiki.upsertEntity({ id: 'ent_kv', canonical: 'KV Cache', type: 'Concept', aliases: ['键值缓存'] })
  wiki.upsertEntity({ id: 'ent_mem', canonical: '显存', type: 'Artifact' })
  await wiki.assert({
    s: 'ent_kv', p: 'uses', o: 'ent_mem', conf: 0.9,
    ev: [{ src: 'notes/a.md', hash: 'testhash00000000', loc: 'chunk:0' }], t: T,
  })
  fs.mkdirSync(path.join(wiki.vaultRoot, 'wiki', 'digests'), { recursive: true })
  fs.writeFileSync(path.join(wiki.vaultRoot, 'wiki/digests/x.md'), '---\ntype: digest\n---\n# KV Cache 摘要\n缓存键值对，降低推理延迟。\n', 'utf8')
  await wiki.rebuildIndex()
  return wiki
}

test('v4 落盘：只含页面文档与倒排，不含断言/实体/正文', async () => {
  const wiki = await seedVault()
  const j = JSON.parse(fs.readFileSync(searchIndexPath(wiki.vaultRoot), 'utf8'))
  assert.equal(j.v, 4)
  assert.ok(Array.isArray(j.pages))
  assert.ok(j.pages.every((d) => d[0].startsWith('page:')))
  assert.ok(j.pages.every((d) => d.length === 3 && (d[2] ?? '').length <= 160))
  const flat = JSON.stringify(j)
  assert.ok(!flat.includes('claim:'), '断言文档不应落盘')
  assert.ok(!flat.includes('entity:'), '实体文档不应落盘')
})

test('v4 加载：现算补齐断言/实体文档，检索与全量内存索引一致', async () => {
  const wiki = await seedVault()
  const loaded = wiki.loadSearchIndex()
  // 参照：全量内存索引（页面 + 真相文档）
  const ref = new SearchIndex()
  const text = fs.readFileSync(path.join(wiki.vaultRoot, 'wiki/digests/x.md'), 'utf8')
  ref.add(makeDoc({ id: 'page:wiki/digests/x.md', kind: 'page', title: 'KV Cache 摘要', body: text.replace(/^---[\s\S]*?---\s*/, '').slice(0, 2000), ref: { path: 'wiki/digests/x.md' } }))
  addTruthDocs(ref, wiki.entities(), await wiki.allClaims())
  for (const q of ['KV Cache', '键值缓存', '显存', '推理 延迟', 'uses']) {
    const a = ref.search(q, { limit: 10 }).map((h) => [h.doc.id, Number(h.score.toFixed(6))])
    const b = loaded.search(q, { limit: 10 }).map((h) => [h.doc.id, Number(h.score.toFixed(6))])
    assert.deepEqual(b, a, `查询「${q}」加载后应与全量索引一致`)
  }
  assert.ok(loaded.docs.size >= 3, '应含页面+实体+断言文档')
})

test('v4 新鲜度：新断言无需重建索引即可被加载检索（真相现算）', async () => {
  const wiki = await seedVault()
  wiki.upsertEntity({ id: 'ent_wm', canonical: '世界模型', type: 'Concept' })
  await wiki.assert({
    s: 'ent_wm', p: 'related_to', o: 'ent_kv', conf: 0.8,
    ev: [{ src: 'notes/a.md', hash: 'testhash00000000', loc: 'chunk:1' }], t: T,
  })
  const loaded = wiki.loadSearchIndex()
  const hits = loaded.search('世界模型', { kinds: ['claim'] })
  assert.ok(hits.length >= 1, '新断言应立即可检索')
})

test('v4 体积：显著小于全量文档 dump（v1 口径）', async () => {
  const wiki = await seedVault()
  const loaded = wiki.loadSearchIndex()
  const diskBytes = fs.statSync(searchIndexPath(wiki.vaultRoot)).size
  const fullDump = JSON.stringify({ docs: [...loaded.docs.values()] }).length
  assert.ok(diskBytes < fullDump * 0.6, `落盘 ${diskBytes}B 应小于全量 dump ${fullDump}B 的 60%`)
})

test('v1/v2/v3 兼容：旧格式仍可加载检索', () => {
  const doc = { id: 'claim:1', kind: 'claim', title: 'KV Cache uses 显存', body: '缓存', ref: { claim: '1' } }
  const v1 = SearchIndex.fromJSON({ docs: [doc], savedAt: 'x' })
  assert.ok(v1.search('KV Cache').length >= 1)
  const v2 = SearchIndex.fromJSON({ v: 2, docs: [{ id: doc.id, kind: 'claim', title: doc.title, ref: doc.ref, snippet: '缓存', len: 3 }], postings: { kv: [0], cache: [0] } })
  assert.ok(v2.search('KV Cache').length >= 1)
  const v3 = SearchIndex.fromJSON({ v: 3, docs: [[doc.id, doc.title, { s: 'ent_a', p: 'uses', o: 'ent_b', status: 'asserted' }, null]], postings: { kv: [0], cache: [0] } })
  assert.ok(v3.search('KV Cache').length >= 1)
  assert.equal(v3.docs.get('claim:1').ref.claim, '1', 'v3 claim id 应派生补齐')
})

test('remove 后落盘：页面 postings 不再含已删文档', async () => {
  const wiki = await seedVault()
  const idx = wiki.loadSearchIndex()
  idx.remove('page:wiki/digests/x.md')
  const json = idx.toJSON()
  assert.equal(json.pages.length, 0)
  assert.deepEqual(json.postings, {}, '页面删光后 postings 应为空')
})

test('snippetOf：折叠空白并截断到 160 字符', () => {
  assert.equal(snippetOf('  a\n\n b  '), 'a b')
  assert.equal(snippetOf('x'.repeat(500)).length, 160)
  assert.equal(snippetOf(null), '')
})