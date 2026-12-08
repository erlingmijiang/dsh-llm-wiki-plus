// P1-B 回归：缺口台账——拆解、覆盖判定、去重、研究动作、摘要。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../lib.js'
import { SearchIndex, makeDoc } from '../search-index.js'
import {
  decomposeQuestion, coverageOfRequirement, registerQuestion, ledgerSummary, readLedger,
} from '../question-ledger.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }
const T = { asserted_at: '2026-01-01T00:00:00.000Z' }

test('decomposeQuestion：连词/标点拆分 + 去疑问脚手架', () => {
  const reqs = decomposeQuestion('什么是 KV Cache 的原理与优化方法？')
  assert.deepEqual(reqs.map((r) => r.text), ['KV Cache 的原理', '优化方法'])
})

test('decomposeQuestion：短问题整体保留；空文本返回空', () => {
  const reqs = decomposeQuestion('世界模型')
  assert.equal(reqs.length, 1)
  assert.equal(reqs[0].text, '世界模型')
  assert.deepEqual(decomposeQuestion('  '), [])
})

test('coverageOfRequirement：强命中但断言缺证据 → 降级 partial', () => {
  const idx = new SearchIndex()
  idx.add(makeDoc({ id: 'claim:x', kind: 'claim', title: '世界模型 定义', body: '', ref: { claim: 'clm_x' } }))
  const cov = coverageOfRequirement(idx, { id: 'req_1', text: '世界模型' }, new Map())
  assert.equal(cov.status, 'partial')
})

async function seedWiki() {
  const wiki = openVault(tmp('ledger'), { autoInit: true })
  wiki.upsertEntity({ id: 'ent_kv', canonical: 'KV Cache', type: 'Artifact' })
  wiki.upsertEntity({ id: 'ent_mem', canonical: '显存', type: 'Artifact' })
  await wiki.assert({
    s: 'ent_kv', p: 'uses', o: 'ent_mem', conf: 0.9,
    ev: [{ src: 'notes/a.md', hash: 'testhash00000000', loc: 'chunk:0' }], t: T,
  })
  await wiki.rebuildIndex()
  return wiki
}

test('registerQuestion：covered → resolved；归一化去重不重复登记', async () => {
  const wiki = await seedWiki()
  const q1 = await registerQuestion(wiki, { text: 'KV Cache', source: 'user' })
  assert.equal(q1.coverage[0].status, 'covered')
  assert.equal(q1.status, 'resolved')
  assert.equal(q1.actions.length, 0)
  const q2 = await registerQuestion(wiki, { text: 'kv cache', source: 'ask-gap' })
  assert.equal(q2.id, q1.id, '大小写/空白归一后应复用同一问题')
  assert.equal(readLedger(wiki.vaultRoot).questions.length, 1)
})

test('registerQuestion：missing → open + 研究动作', async () => {
  const wiki = await seedWiki()
  const q = await registerQuestion(wiki, { text: '量子纠缠退相干', source: 'user' })
  assert.equal(q.coverage[0].status, 'missing')
  assert.equal(q.status, 'open')
  assert.equal(q.actions.length, 1)
  assert.equal(q.actions[0].type, 'research')
  assert.ok(q.actions[0].text.includes('量子纠缠退相干'))
})

test('registerQuestion：missing 要求附原文旁路候选（带 ingested 标记）', async () => {
  const wiki = await seedWiki()
  fs.writeFileSync(path.join(wiki.vaultRoot, 'notes', 'b.md'), '# BM25\nBM25 打分函数与 IDF。\n', 'utf8')
  const q = await registerQuestion(wiki, { text: 'BM25 打分函数', source: 'lint' })
  assert.equal(q.coverage[0].status, 'missing')
  const cand = q.actions[0].rawCandidates
  assert.ok(cand.some((c) => c.path === 'notes/b.md'), '应找到原文候选')
  assert.equal(cand.find((c) => c.path === 'notes/b.md').ingested, false)
})

test('ledgerSummary：计数与新→旧排序', async () => {
  const wiki = await seedWiki()
  await registerQuestion(wiki, { text: 'KV Cache' })
  await registerQuestion(wiki, { text: '量子纠缠退相干' })
  const s = ledgerSummary(wiki.vaultRoot)
  assert.equal(s.total, 2)
  assert.equal(s.open, 1)
  assert.equal(s.resolved, 1)
  assert.equal(s.missing, 1)
  assert.equal(s.questions[0].text, '量子纠缠退相干')
})