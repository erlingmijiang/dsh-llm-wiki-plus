import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { readLedger } from '../question-ledger.js'
import { listResearchTasks } from '../research-task.js'
import {
  readExpansionConfig,
  readExpansionOverview,
  runBoundaryExpansion,
  saveExpansionConfig,
} from '../boundary-expansion.js'

function tempVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-boundary-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  wiki.upsertEntity({ id: 'ent_alpha', canonical: 'Alpha', type: 'Artifact' })
  wiki.upsertEntity({ id: 'ent_beta', canonical: 'Beta', type: 'Artifact' })
  return { root, wiki }
}

async function addClaim(wiki, subject = 'ent_alpha', object = 'ent_beta') {
  return wiki.assert({
    s: subject,
    p: 'uses',
    o: object,
    conf: 0.8,
    status: 'asserted',
    source_class: 'literature',
    modality: 'fact',
    t: { asserted_at: new Date().toISOString() },
    ev: [{ src: 'sources/test.md', hash: 'abcdef1234567890', loc: 'auto' }],
  })
}

test('边界扩展配置：默认 5 问题/3 层，越界收敛并持久化', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-boundary-config-'))
  try {
    const defaults = readExpansionConfig(root)
    assert.equal(defaults.maxQuestions, 5)
    assert.equal(defaults.maxDepth, 3)
    const saved = saveExpansionConfig(root, { maxQuestions: 99, maxDepth: -2 })
    assert.equal(saved.maxQuestions, 20)
    assert.equal(saved.maxDepth, 1)
    assert.equal(readExpansionConfig(root).maxQuestions, 20)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('规则扩展：新断言生成问题，带推导元数据，不发起研究、不写断言', async (t) => {
  const { root, wiki } = tempVault(t)
  const claim = await addClaim(wiki)
  const beforeClaims = (await wiki.allClaims()).length
  const event = await runBoundaryExpansion(wiki, { mode: 'rule', maxQuestions: 1, maxDepth: 3 })
  assert.equal(event.status, 'ok')
  assert.equal(event.registered, 1)
  assert.equal(event.mode, 'rule')
  assert.equal(event.refresh.pages, true)
  assert.equal(event.refresh.index, true)
  assert.equal(event.refresh.navigation, true)
  const ledger = readLedger(root)
  assert.equal(ledger.questions.length, 1)
  const question = ledger.questions[0]
  assert.equal(question.source, 'boundary-rule')
  assert.equal(question.derivedFrom.mode, 'rule')
  assert.equal(question.derivedFrom.depth, 1)
  assert.deepEqual(question.derivedFrom.claimIds, [claim.id])
  assert.deepEqual(question.derivedFrom.expansionIds, [event.id])
  assert.match(question.text, /Alpha.*Beta/)
  assert.equal((await wiki.allClaims()).length, beforeClaims, '扩展不得写断言')
  assert.equal((await listResearchTasks(root)).length, 0, '扩展不得自动研究')
  const overview = readExpansionOverview(root)
  assert.equal(overview.totalHistory, 1)
  assert.equal(overview.state.baselineEstablished, true)
  assert.ok(overview.state.knownClaims >= 1)
})

test('规则扩展：遵守问题数与深度上限，重复文本不复制', async (t) => {
  const { root, wiki } = tempVault(t)
  wiki.upsertEntity({ id: 'ent_gamma', canonical: 'Gamma', type: 'Artifact' })
  wiki.upsertEntity({ id: 'ent_delta', canonical: 'Delta', type: 'Artifact' })
  await addClaim(wiki, 'ent_alpha', 'ent_beta')
  await addClaim(wiki, 'ent_gamma', 'ent_delta')
  const event = await runBoundaryExpansion(wiki, { mode: 'rule', maxQuestions: 2, maxDepth: 1 })
  assert.ok(event.registered <= 2)
  assert.equal(event.registered, 2, '两条新断言应优先占满额度')
  const questions = readLedger(root).questions
  assert.equal(new Set(questions.map((q) => q.text)).size, questions.length)
  for (const question of questions) assert.ok((question.derivedFrom?.depth ?? 1) <= 1)
})

test('模型扩展：解析成功才登记，记录 token；失败零问题、零基线更新', async (t) => {
  const { root, wiki } = tempVault(t)
  const claim = await addClaim(wiki)
  const success = await runBoundaryExpansion(wiki, {
    mode: 'model',
    maxQuestions: 1,
    maxDepth: 3,
    chat: async () => ({
      text: JSON.stringify({ questions: [{ question: '请研究 Alpha 使用 Beta 的边界与反例。', why: '新断言带来边界', parentQuestionId: null, claimIds: [claim.id], gapIds: [] }] }),
      promptTokens: 11,
      completionTokens: 7,
    }),
  })
  assert.equal(success.status, 'ok')
  assert.equal(success.model.promptTokens, 11)
  const modeled = readLedger(root).questions.find((q) => q.source === 'boundary-model')
  assert.ok(modeled)
  assert.equal(modeled.derivedFrom.mode, 'model')

  const otherRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-boundary-model-fail-'))
  try {
    const other = openVault(otherRoot, { autoInit: true })
    other.upsertEntity({ id: 'ent_a', canonical: 'A', type: 'Artifact' })
    other.upsertEntity({ id: 'ent_b', canonical: 'B', type: 'Artifact' })
    await addClaim(other, 'ent_a', 'ent_b')
    const before = readLedger(otherRoot).questions.length
    await assert.rejects(
      () => runBoundaryExpansion(other, {
        mode: 'model',
        maxQuestions: 1,
        maxDepth: 3,
        chat: async () => { throw new Error('模型服务不可用') },
      }),
      /模型服务不可用/,
    )
    assert.equal(readLedger(otherRoot).questions.length, before, '模型失败必须零问题写入')
    const overview = readExpansionOverview(otherRoot)
    assert.equal(overview.state.baselineEstablished, false, '失败不得推进已知断言基线')
    assert.equal(overview.history[0].status, 'failed')
  } finally {
    fs.rmSync(otherRoot, { recursive: true, force: true })
  }
})
