import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  QUERY_CACHE_MAX_ENTRIES,
  SOFT_MIN_SIMILARITY,
  QueryCache,
  normalizeQuery,
  queryCacheKey,
} from '../query-cache.js'

function temporaryVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-query-cache-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// 标准绑定与条目夹具：只含证据位置，不含任何答案。
const binding = {
  query: 'React 性能优化',
  sourceHashes: ['hash-a', 'hash-b'],
  claimsHash: 'sha256:claims-v1',
  ontologyVersion: 1,
  model: 'model-a',
  promptVersion: 'prompt-v1',
}
const sampleEntry = {
  rewrittenQuery: 'react 性能优化',
  candidates: [
    { path: 'sources/a.md', srcHash: 'hash-a', locator: 'L10-L20', charStart: 0, charEnd: 120 },
  ],
  evidenceLocs: [{ src: 'sources/a.md', hash: 'hash-a', locator: 'L10' }],
  stats: { filesScanned: 3 },
}

test('normalizeQuery：trim/全半角/空白折叠/小写，中文不变', () => {
  assert.equal(normalizeQuery('  Ｒｅａｃｔ　性能优化  '), 'react 性能优化')
  assert.equal(normalizeQuery('ABC\tDEF\n GHI'), 'abc def ghi')
  assert.equal(normalizeQuery('（测试）'), '(测试)')
  assert.equal(normalizeQuery('中文保持原样'), '中文保持原样')
  assert.equal(normalizeQuery(null), '')
  assert.equal(normalizeQuery(undefined), '')
})

test('queryCacheKey：键稳定（字段序/源哈希序/查询规范化无关），任一绑定变化都换键', () => {
  assert.equal(QUERY_CACHE_MAX_ENTRIES, 500)
  assert.equal(SOFT_MIN_SIMILARITY, 0.5)
  const base = queryCacheKey(binding)
  assert.match(base, /^[a-f0-9]{64}$/)

  // 对象字段顺序、源哈希顺序与重复、查询的全半角/空白/大小写差异都不影响 key。
  const reordered = queryCacheKey({
    promptVersion: 'prompt-v1',
    model: 'model-a',
    ontologyVersion: 1,
    claimsHash: 'sha256:claims-v1',
    sourceHashes: ['hash-b', 'hash-a', 'hash-a'],
    query: '  ＲＥＡＣＴ　性能优化 ',
  })
  assert.equal(reordered, base)

  const changed = [
    { ...binding, query: 'React 渲染优化' },
    { ...binding, sourceHashes: ['hash-a', 'hash-c'] },
    { ...binding, claimsHash: 'sha256:claims-v2' },
    { ...binding, ontologyVersion: 2 },
    { ...binding, model: 'model-b' },
    { ...binding, promptVersion: 'prompt-v2' },
  ]
  for (const input of changed) {
    assert.notEqual(queryCacheKey(input), base)
  }
})

test('hard hit/miss：完全同 key 才命中，未写入的 key 一律 miss', (t) => {
  const cache = new QueryCache(temporaryVault(t))
  const key = queryCacheKey(binding)
  assert.deepEqual(cache.get(key), { status: 'miss', key, reason: 'not_found' })

  const written = cache.put(key, sampleEntry, binding)
  assert.equal(written.key, key)
  const hit = cache.get(key)
  assert.equal(hit.status, 'hit')
  assert.deepEqual(hit.entry, sampleEntry)

  // 任一绑定字段变化 → 不同 key → miss（版本变化由 key 自然失效）。
  const otherKey = queryCacheKey({ ...binding, claimsHash: 'sha256:claims-v2' })
  assert.equal(cache.get(otherKey).status, 'miss')
})

test('schema 守卫：任何层级的答案类字段与白名单外字段都拒绝写入', (t) => {
  const cache = new QueryCache(temporaryVault(t))
  const key = queryCacheKey(binding)
  const badEntries = [
    { answer: '最终答案' },
    { finalAnswer: 'x' },
    { final_answer: 'x' },
    { conclusion: 'x' },
    { rewrittenQuery: 'q', 结论: 'x' },
    { stats: { 答案: 'x' } },
    { candidates: [{ path: 'a.md', srcHash: 'h', 最终结论: 'x' }] },
    { evidenceLocs: [{ src: 'a.md', answer: 'x' }] },
    { rewrittenQuery: 'q', extraField: 1 }, // 白名单外字段
    { candidates: 'not-an-array' },
    { candidates: [{ path: 'a.md' }] }, // 缺 srcHash
    { candidates: [{ path: 'a.md', srcHash: 'h', charStart: -1 }] },
    { candidates: [{ path: 'a.md', srcHash: 'h', charStart: 9, charEnd: 3 }] },
    { rewrittenQuery: 42 },
    null,
    'not-an-object',
  ]
  for (const bad of badEntries) {
    assert.throws(() => cache.put(key, bad, binding), TypeError)
  }
  // 非法 key 也拒绝。
  assert.throws(() => cache.put('not-a-key', sampleEntry, binding), TypeError)
  // 拒绝后磁盘上没有残留。
  assert.equal(fs.existsSync(cache.pathFor(key)), false)
})

test('softMatch：同版本绑定下按 token 重叠命中近似查询，标 soft:true', (t) => {
  const cache = new QueryCache(temporaryVault(t))
  const key = queryCacheKey(binding)
  cache.put(key, sampleEntry, binding)

  // 近似查询（多一个词）：同绑定 → soft 命中。
  const soft = cache.softMatch('React 性能优化 方案', binding)
  assert.equal(soft.status, 'soft')
  assert.equal(soft.soft, true)
  assert.equal(soft.key, key)
  assert.deepEqual(soft.entry, sampleEntry)
  assert.ok(soft.similarity >= SOFT_MIN_SIMILARITY && soft.similarity <= 1)

  // 完全相同的规范化查询（全半角差异）→ 相似度 1。
  const exact = cache.softMatch('ＲＥＡＣＴ　性能优化', binding)
  assert.equal(exact.status, 'soft')
  assert.equal(exact.similarity, 1)

  // 毫不相关的查询 → miss。
  assert.equal(cache.softMatch('数据库索引原理', binding).status, 'miss')
  // 空查询 → miss。
  assert.equal(cache.softMatch('   ', binding).status, 'miss')
})

test('softMatch：版本绑定任一不同绝不 soft；未提供 meta 的条目不参与 soft', (t) => {
  const cache = new QueryCache(temporaryVault(t))
  cache.put(queryCacheKey(binding), sampleEntry, binding)

  const variants = [
    { ...binding, claimsHash: 'sha256:claims-v2' },
    { ...binding, ontologyVersion: 2 },
    { ...binding, sourceHashes: ['hash-a'] },
    { ...binding, sourceHashes: ['hash-a', 'hash-b', 'hash-c'] },
  ]
  for (const variant of variants) {
    // 即使查询完全相同，版本不同也绝不 soft。
    assert.equal(cache.softMatch(binding.query, variant).status, 'miss')
  }

  // 只写 hard key、不带 meta 的条目不参与 softMatch（独立库避免其他条目干扰）。
  const lonely = new QueryCache(temporaryVault(t))
  const other = { ...binding, query: 'Vue 性能优化', model: 'model-b' }
  lonely.put(queryCacheKey(other), sampleEntry)
  assert.equal(lonely.softMatch('Vue 性能优化', other).status, 'miss')
})

test('损坏降级：坏 JSON / 坏形状 / 盘上答案字段都按 miss 处理，soft 扫描跳过损坏', (t) => {
  const cache = new QueryCache(temporaryVault(t))
  const key = queryCacheKey(binding)
  const { path: filePath } = cache.put(key, sampleEntry, binding)

  fs.writeFileSync(filePath, '{broken json', 'utf8')
  assert.deepEqual(cache.get(key), { status: 'miss', key, reason: 'invalid_json' })
  assert.equal(cache.softMatch(binding.query, binding).status, 'miss')

  fs.writeFileSync(filePath, JSON.stringify({ schema: 1, key }), 'utf8')
  assert.deepEqual(cache.get(key), { status: 'miss', key, reason: 'invalid_shape' })

  // 盘上被篡改为含答案字段：读盘校验同样拒绝。
  const record = JSON.parse(JSON.stringify({
    schema: 1,
    key,
    createdAt: new Date().toISOString(),
    lastUsedAt: new Date().toISOString(),
    query: normalizeQuery(binding.query),
    binding: { sourceHashes: ['hash-a', 'hash-b'], claimsHash: binding.claimsHash, ontologyVersion: 1 },
    entry: { ...sampleEntry, answer: '偷渡的答案' },
  }))
  fs.writeFileSync(filePath, JSON.stringify(record), 'utf8')
  assert.deepEqual(cache.get(key), { status: 'miss', key, reason: 'invalid_value' })
  assert.equal(cache.softMatch(binding.query, binding).status, 'miss')

  // key 与文件名不一致也降级。
  record.entry = sampleEntry
  record.key = '0'.repeat(64)
  fs.writeFileSync(filePath, JSON.stringify(record), 'utf8')
  assert.equal(cache.get(key).reason, 'invalid_shape')
})

test('LRU：超过容量按 lastUsedAt 淘汰最旧，get 命中会刷新使用时间', async (t) => {
  const cache = new QueryCache(temporaryVault(t), { maxEntries: 3 })
  const keys = ['a', 'b', 'c', 'd'].map((name) => queryCacheKey({ ...binding, query: `查询 ${name}` }))

  cache.put(keys[0], sampleEntry, binding)
  await sleep(10)
  cache.put(keys[1], sampleEntry, binding)
  await sleep(10)
  cache.put(keys[2], sampleEntry, binding)
  await sleep(10)
  // 刷新 a 的使用时间，使 b 成为最旧。
  assert.equal(cache.get(keys[0]).status, 'hit')
  await sleep(10)
  cache.put(keys[3], sampleEntry, binding)

  assert.equal(fs.existsSync(cache.pathFor(keys[0])), true) // a 刚被使用
  assert.equal(fs.existsSync(cache.pathFor(keys[1])), false) // b 最旧，被淘汰
  assert.equal(fs.existsSync(cache.pathFor(keys[2])), true)
  assert.equal(fs.existsSync(cache.pathFor(keys[3])), true) // 新写入永不淘汰
  assert.equal(cache.get(keys[1]).status, 'miss')
})

test('原子写：重复写入后无临时文件残留，文件名即 key', (t) => {
  const cache = new QueryCache(temporaryVault(t))
  const key = queryCacheKey(binding)
  const first = cache.put(key, sampleEntry, binding)
  const second = cache.put(key, { ...sampleEntry, stats: { filesScanned: 9 } }, binding)
  assert.equal(first.path, second.path)
  assert.equal(path.basename(first.path), `${key}.json`)
  assert.deepEqual(fs.readdirSync(cache.directory), [`${key}.json`])
  const record = JSON.parse(fs.readFileSync(first.path, 'utf8'))
  assert.equal(record.schema, 1)
  assert.equal(record.key, key)
  assert.deepEqual(record.entry.stats, { filesScanned: 9 })
})