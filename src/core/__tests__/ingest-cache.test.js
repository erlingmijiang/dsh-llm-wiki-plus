import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../lib.js'
import { ingestSource } from '../ingest-pipeline.js'
import { ExtractionCache } from '../extraction-cache.js'

function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-ingest-cache-'))
  const wiki = openVault(root, { autoInit: true })
  const text = '# BM25\n\nBM25 使用词频计算相关性。\n'
  for (const name of ['a.md', 'b.md', 'c.md', 'd.md']) fs.writeFileSync(path.join(root, 'sources', name), text)
  return { root, wiki, text }
}

function fakeLlm(sourceRel, counter) {
  return async ({ phase }) => {
    counter.calls++
    if (phase === 'outline') return { outline: '# BM25', promptTokens: 10, completionTokens: 5 }
    if (phase === 'extract') return {
      claims: [{ s: 'BM25', p: 'uses', o: '词频', conf: 0.9, ev: [{ src: sourceRel, loc: 'chunk:0', quote: 'BM25 使用词频计算相关性。' }] }],
      promptTokens: 100,
      completionTokens: 20,
    }
    return { claims: [], digest: '' }
  }
}

test('摄入缓存：cold→warm 零重复 LLM；跨路径复用会重定向证据且保留字符区间', async () => {
  const { root, wiki, text } = fixture()
  const coldCounter = { calls: 0 }
  const cold = await ingestSource(wiki, 'sources/a.md', { llm: fakeLlm('sources/a.md', coldCounter), provider: 'p', model: 'm', resume: false })
  assert.equal(cold.status, 'ok')
  assert.equal(cold.llmCalls, 2)
  assert.equal(coldCounter.calls, 2)
  assert.equal(cold.cache.misses, 2)
  assert.equal(cold.cache.writes, 2)
  assert.equal(cold.grounding.exact, 1)

  const sameWarmCounter = { calls: 0 }
  const sameWarm = await ingestSource(wiki, 'sources/a.md', { llm: fakeLlm('sources/a.md', sameWarmCounter), provider: 'p', model: 'm', resume: false, force: true })
  assert.equal(sameWarm.llmCalls, 0, 'force 允许重跑，但 warm 缓存仍应避免重复 LLM')
  assert.equal(sameWarm.cache.hits, 2)
  assert.equal(sameWarmCounter.calls, 0)

  const warmCounter = { calls: 0 }
  const warm = await ingestSource(wiki, 'sources/b.md', { llm: fakeLlm('sources/b.md', warmCounter), provider: 'p', model: 'm', resume: false })
  assert.equal(warm.status, 'ok')
  assert.equal(warm.llmCalls, 0)
  assert.equal(warmCounter.calls, 0)
  assert.equal(warm.cache.hits, 2)
  assert.equal(warm.cache.avoidedLlmCalls, 2)
  assert.equal(warm.cache.savedTokens, 135)
  const latest = (await wiki.allClaims()).filter((c) => warm.claimIds.includes(c.id))
  assert.equal(latest.length, 1)
  assert.equal(latest[0].ev[0].src, 'sources/b.md')
  assert.equal(latest[0].ev[0].version_hash, warm.hash)
  assert.equal(text.slice(latest[0].ev[0].char_start, latest[0].ev[0].char_end), 'BM25 使用词频计算相关性。')
})

test('同步模式：同 (s,p,o,q) 复用 active 断言，不重复落库', async () => {
  const { root, wiki } = fixture()
  const coldCounter = { calls: 0 }
  await ingestSource(wiki, 'sources/a.md', { llm: fakeLlm('sources/a.md', coldCounter), provider: 'p', model: 'm', resume: false })
  const before = await wiki.allClaims()
  const syncCounter = { calls: 0 }
  const result = await ingestSource(wiki, 'sources/a.md', { llm: fakeLlm('sources/a.md', syncCounter), provider: 'p', model: 'm', resume: false, force: true, syncMode: true })
  assert.equal(result.claims, 0)
  assert.deepEqual(result.reusedClaimIds, before.map((c) => c.id))
  assert.equal(result.llmCalls, 0, '同内容 warm 同步不调用 LLM')
  assert.equal((await wiki.allClaims()).length, before.length)
})

test('摄入缓存：模型/prompt/本体任一变化都 miss；损坏缓存自动重算', async () => {
  const { root, wiki } = fixture()
  const base = { provider: 'p', model: 'm', resume: false }
  const one = { calls: 0 }
  await ingestSource(wiki, 'sources/a.md', { ...base, llm: fakeLlm('sources/a.md', one) })

  const changedModel = { calls: 0 }
  const modelResult = await ingestSource(wiki, 'sources/b.md', { ...base, model: 'other', llm: fakeLlm('sources/b.md', changedModel) })
  assert.equal(modelResult.llmCalls, 2)
  assert.equal(changedModel.calls, 2)

  const changedPrompt = { calls: 0 }
  const promptResult = await ingestSource(wiki, 'sources/c.md', { ...base, promptVersion: 'test-new-prompt', llm: fakeLlm('sources/c.md', changedPrompt) })
  assert.equal(promptResult.llmCalls, 2)

  const changedOntology = { calls: 0 }
  const originalOntology = wiki.readOntology()
  wiki.writeOntology({ ...originalOntology, version: (originalOntology.version ?? 1) + 1 })
  const ontologyResult = await ingestSource(wiki, 'sources/d.md', { ...base, llm: fakeLlm('sources/d.md', changedOntology) })
  assert.equal(ontologyResult.llmCalls, 2)

  // 单独损坏当前测试键对应的缓存文件，读取失败/坏 JSON 都不能阻断摄入。
  const cache = new ExtractionCache(root)
  const input = {
    provider: 'p', model: 'm', promptVersion: '2026-12-03.p15.1', ontologyHash: 'irrelevant', phase: 'outline', sourceHash: 'x',
  }
  const probe = cache.set(input, { outline: 'ok' }, { kind: 'outline' })
  fs.writeFileSync(probe.path, '{broken')
  assert.equal(cache.get(input, { kind: 'outline' }).hit, false)
  assert.equal(cache.get(input, { kind: 'outline' }).reason, 'invalid_json')
})

test('可选外部引文对齐：使用成功结果；失败自动回退 Node 并补 quote_hash', async () => {
  const { wiki } = fixture()
  const externalCounter = { calls: 0 }
  const used = await ingestSource(wiki, 'sources/a.md', {
    llm: fakeLlm('sources/a.md', externalCounter), provider: 'p', model: 'm', resume: false,
    alignmentBackend: async ({ claims }) => claims.map((claim) => ({
      ...claim,
      conf: 0.6,
      ev: claim.ev.map((e) => ({ ...e, alignment: 'fuzzy', char_start: 8, char_end: 23, char_loc: 'char:8-23' })),
    })),
  })
  assert.equal(used.externalAlignment.used, true)
  const usedClaim = (await wiki.allClaims()).find((c) => used.claimIds.includes(c.id))
  assert.equal(usedClaim.conf, 0.6)
  assert.match(usedClaim.ev[0].quote_hash, /^sha256:/)

  const fallback = await ingestSource(wiki, 'sources/b.md', {
    llm: fakeLlm('sources/b.md', externalCounter), provider: 'p', model: 'm', resume: false,
    alignmentBackend: async () => { throw new Error('worker unavailable') },
  })
  assert.equal(fallback.externalAlignment.error, 'worker unavailable')
  assert.equal(fallback.externalAlignment.used, false)
  assert.equal(fallback.grounding.exact, 1)
})
