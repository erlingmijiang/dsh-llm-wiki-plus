import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { readLedger, registerQuestion } from '../question-ledger.js'
import {
  appendResearchEvent,
  createResearchTask,
  updateResearchTask,
} from '../research-task.js'
import { enqueue } from '../review-queue.js'
import {
  makeGapId,
  saveSemanticGapScan,
  buildUnknownMap,
  refreshQuestionsForReview,
} from '../unknown-map.js'

function tempVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-unknown-map-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, wiki: openVault(root, { autoInit: true }) }
}

const scan = {
  gaps: [{
    kind: 'question',
    title: '缺少持久关联说明',
    why: '现有知识没有解释问题如何关联研究任务',
    suggested_question: '未知问题如何关联研究任务？',
  }],
  promptTokens: 10,
  completionTokens: 20,
}

test('语义扫描：稳定 gapId + questionId，重复扫描不复制问题', async (t) => {
  const { root, wiki } = tempVault(t)
  const first = await saveSemanticGapScan(wiki, scan)
  const second = await saveSemanticGapScan(wiki, scan)
  assert.equal(first.gaps.length, 1)
  assert.equal(second.gaps[0].id, first.gaps[0].id)
  assert.equal(second.gaps[0].questionId, first.gaps[0].questionId)
  assert.equal(second.gaps[0].firstSeenAt, first.gaps[0].firstSeenAt)
  const ledger = readLedger(root)
  assert.equal(ledger.questions.length, 1)
  assert.deepEqual(ledger.questions[0].gapIds, [first.gaps[0].id])
  assert.ok(ledger.questions[0].claimsHash.startsWith('sha256:'))
})

test('结构缺口 ID 不随显示标题变化，refs 顺序不影响身份', () => {
  const a = makeGapId('structural', { kind: 'isolated_entity', title: '孤岛 A', refs: ['ent_b', 'ent_a'] })
  const b = makeGapId('structural', { kind: 'isolated_entity', title: '改名后的孤岛', refs: ['ent_a', 'ent_b'] })
  const c = makeGapId('structural', { kind: 'missing_page', title: '孤岛 A', refs: ['ent_b', 'ent_a'] })
  assert.equal(a, b)
  assert.notEqual(a, c)
})

test('地图联接任务与审阅：已归档 + 待审阅 ≠ 问题已解决', async (t) => {
  const { root, wiki } = tempVault(t)
  const question = await registerQuestion(wiki, { text: '尚未研究的未知问题', source: 'user', gapIds: ['gap_origin'] })
  const task = await createResearchTask(root, {
    question: question.text,
    questionId: question.id,
    gapIds: ['gap_origin'],
  })
  await updateResearchTask(root, { id: task.id, patch: { status: 'archived', noteRel: 'notes/inbox/未知.md' } })
  const review = enqueue(root, {
    kind: 'claim_update',
    title: '测试研究提案',
    research: { taskId: task.id, questionId: question.id, gapIds: ['gap_origin'] },
    payload: { op: 'assert', claim: {} },
  })
  await appendResearchEvent(root, { id: task.id, proposalIds: [review.id] })
  const map = await buildUnknownMap(wiki)
  const node = map.questions.find((item) => item.id === question.id)
  assert.equal(node.status, 'open')
  assert.equal(node.stage, 'awaiting_review')
  assert.equal(node.tasks[0].questionId, question.id)
  assert.deepEqual(node.tasks[0].gapIds, ['gap_origin'])
  assert.equal(node.proposals.pending, 1)
  assert.ok(map.links.some((link) => link.from === task.id && link.to === review.id))
})

test('活跃任务在地图中显示 researching，而不是 open', async (t) => {
  const { root, wiki } = tempVault(t)
  const question = await registerQuestion(wiki, { text: '正在排队的问题' })
  await createResearchTask(root, { question: question.text, questionId: question.id })
  const map = await buildUnknownMap(wiki)
  assert.equal(map.questions.find((item) => item.id === question.id).stage, 'researching')
  assert.equal(map.stats.researching, 1)
})

test('人工接受后重算覆盖；退休断言后问题重新打开', async (t) => {
  const { root, wiki } = tempVault(t)
  wiki.upsertEntity({ id: 'ent_kv', canonical: 'KV Cache', type: 'Artifact' })
  wiki.upsertEntity({ id: 'ent_mem', canonical: '显存', type: 'Artifact' })
  const question = await registerQuestion(wiki, { text: 'KV Cache', source: 'user' })
  assert.equal(question.status, 'open')
  const claim = await wiki.assert({
    s: 'ent_kv', p: 'uses', o: 'ent_mem', conf: 0.9,
    ev: [{ src: 'notes/a.md', hash: 'testhash00000000', loc: 'chunk:0' }],
    t: { asserted_at: '2026-01-01T00:00:00.000Z' },
  })
  const review = enqueue(root, {
    kind: 'claim_update',
    title: '已接受的研究提案',
    research: { questionId: question.id },
    payload: { op: 'assert', claim },
  })
  const refreshed = await refreshQuestionsForReview(wiki, review)
  assert.equal(refreshed.resolved, 1)
  assert.equal(readLedger(root).questions[0].status, 'resolved')
  await wiki.markRetired(claim.id, '测试历史断言不得覆盖')
  const reopened = await refreshQuestionsForReview(wiki, review)
  assert.equal(reopened.open, 1)
  assert.equal(readLedger(root).questions[0].status, 'open')
})
