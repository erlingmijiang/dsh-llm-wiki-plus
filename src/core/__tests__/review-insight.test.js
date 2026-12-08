// 审阅解读测试：确定性事实 / 缓存键 / 模型 JSON 解析 / 失败静默 / 限额。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import {
  reviewFacts,
  reviewInsightKey,
  readReviewInsight,
  generateReviewInsight,
  ensureReviewInsights,
} from '../review-insight.js'

function makeVault(t, tag = 'insight') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `wiki-review-${tag}-`))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  wiki.upsertEntity({ id: 'ent_a', type: 'Concept', canonical: '过拟合' })
  wiki.upsertEntity({ id: 'ent_b', type: 'Concept', canonical: '泛化能力' })
  return { root, wiki }
}

const item = {
  id: 'rev_1',
  kind: 'claim_update',
  severity: 2,
  title: '更新断言：过拟合 related_to 泛化能力',
  reason: '笔记段落变化，旧断言需要复核',
  payload: {
    op: 'revert',
    claim: {
      id: 'claim_x',
      s: 'ent_a',
      p: 'related_to',
      o: 'ent_b',
      conf: 0.9,
      status: 'asserted',
      t: { asserted_at: '2026-01-01T00:00:00.000Z' },
      ev: [{ src: 'notes/【大模型】/过拟合.md', loc: 'chunk:0', version_hash: 'sha256:abc123', quote: '过拟合意味着模型在训练集上表现过好，泛化能力下降。' }],
    },
  },
}

test('reviewFacts：把真实库的 canonical 名与证据引文提炼成确定性事实', async (t) => {
  const { wiki } = makeVault(t)
  const facts = await reviewFacts(wiki, item)
  assert.equal(facts.kind, 'claim_update')
  assert.equal(facts.claim.subject, '过拟合')
  assert.equal(facts.claim.object, '泛化能力')
  assert.equal(facts.claim.evidence.length, 1)
  assert.match(facts.claim.evidence[0].quote, /泛化能力下降/)
  assert.equal(facts.claim.evidence[0].version_hash, 'sha256:abc123'.slice(0, 16))
})

test('generateReviewInsight：模型 JSON 入库缓存，第二次不再调用模型', async (t) => {
  const { root, wiki } = makeVault(t, 'cache')
  let calls = 0
  const chat = async () => {
    calls++
    return { text: '{"what":"把 claim_x 更新为过拟合→泛化能力","why":"证据引文显示泛化能力下降","how":"核对原文后接受"}' }
  }
  const first = await generateReviewInsight(wiki, item, { chat, model: 'fake-model' })
  assert.equal(calls, 1)
  assert.equal(first.cached, false)
  assert.equal(first.model, 'fake-model')
  assert.equal(first.what, '把 claim_x 更新为过拟合→泛化能力')
  assert.ok(fs.existsSync(path.join(root, '.wiki', 'review', 'insights', 'rev_1.json')))

  const cached = readReviewInsight(root, item)
  assert.equal(cached.what, first.what)
  assert.equal(cached.key, reviewInsightKey(item))

  const second = await generateReviewInsight(wiki, item, { chat, model: 'fake-model' })
  assert.equal(calls, 1, '缓存命中不得重复调用模型')
  assert.equal(second.cached, true)
})

test('generateReviewInsight：payload 变化即缓存失效；坏 JSON 抛错；ensure 失败静默', async (t) => {
  const { wiki } = makeVault(t, 'invalidate')
  let calls = 0
  const chat = async () => {
    calls++
    return { text: '{"what":"w","why":"y","how":"h"}' }
  }
  await generateReviewInsight(wiki, item, { chat })
  const changed = { ...item, reason: '另一个理由' }
  assert.notEqual(reviewInsightKey(changed), reviewInsightKey(item))
  await generateReviewInsight(wiki, changed, { chat })
  assert.equal(calls, 2, 'payload 变化后应重新生成')

  const bad = { ...item, id: 'rev_bad' }
  await assert.rejects(
    () => generateReviewInsight(wiki, bad, { chat: async () => ({ text: '只有散文，没有 JSON' }) }),
    /未返回可解析的解读 JSON/,
  )

  const result = await ensureReviewInsights(wiki, [
    { ...item, id: 'rev_2' },
    { ...item, id: 'rev_3' },
    { ...item, id: 'rev_4' },
  ], { chat, limit: 1 })
  assert.equal(result.generated, 1, 'limit=1 只生成一条')
  assert.equal(result.failed, 0)

  const failing = await ensureReviewInsights(wiki, [{ ...item, id: 'rev_5' }], {
    chat: async () => { throw new Error('network down') },
    limit: 2,
  })
  assert.equal(failing.generated, 0)
  assert.equal(failing.failed, 1, '模型失败应计入 failed 而不是抛出')
})
