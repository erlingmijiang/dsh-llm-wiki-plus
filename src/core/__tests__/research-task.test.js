// 研究任务模型：建档、逐轮记账、归档（笔记+证据）、预算护栏。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import {
  RESEARCH_BACKENDS,
  RESEARCH_STATUS,
  RESEARCH_BUDGET,
  normalizeResearchBudget,
  createResearchTask,
  addResearchRound,
  getResearchTask,
  listResearchTasks,
  updateResearchTask,
  archiveResearch,
} from '../research-task.js'

function tempVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-research-task-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, wiki: openVault(root, { autoInit: true }) }
}

test('预算归一化：默认值与硬上限', () => {
  assert.deepEqual(normalizeResearchBudget(), { maxRounds: RESEARCH_BUDGET.maxRounds, maxSources: RESEARCH_BUDGET.maxSources })
  assert.deepEqual(normalizeResearchBudget({ maxRounds: 999, maxSources: 999 }), {
    maxRounds: RESEARCH_BUDGET.maxRoundsCap,
    maxSources: RESEARCH_BUDGET.maxSourcesCap,
  })
  assert.deepEqual(normalizeResearchBudget({ maxRounds: -3, maxSources: 0 }), { maxRounds: 1, maxSources: 1 })
})

test('研究任务：建档 → 逐轮记账 → 来源去重 → 超轮数拒写', async (t) => {
  const { root } = tempVault(t)
  const task = await createResearchTask(root, { question: 'SFT 与 RLHF 的区别', budget: { maxRounds: 2, maxSources: 5 } })
  assert.equal(task.backend, RESEARCH_BACKENDS.AGENT)
  assert.equal(task.status, RESEARCH_STATUS.OPEN)
  assert.equal(task.question, 'SFT 与 RLHF 的区别')

  const afterRound1 = await addResearchRound(root, {
    id: task.id,
    query: 'SFT RLHF 对比',
    findings: 'SFT 是监督微调，RLHF 是偏好对齐',
    sources: [
      { url: 'https://a.example/1', title: 'A', snippet: 'a' },
      { url: 'https://a.example/1', title: 'A dup', snippet: 'a2' },
    ],
    nextQueries: ['RLHF 实操'],
  })
  assert.equal(afterRound1.rounds.length, 1)
  assert.equal(afterRound1.status, RESEARCH_STATUS.RESEARCHING)
  assert.equal(afterRound1.sources.length, 1, '同 url 去重')
  assert.equal(afterRound1.rounds[0].nextQueries[0], 'RLHF 实操')

  await addResearchRound(root, { id: task.id, query: 'q2', findings: 'f2' })
  await assert.rejects(
    () => addResearchRound(root, { id: task.id, query: 'q3' }),
    /已达到最大轮数/,
  )
  const loaded = await getResearchTask(root, task.id)
  assert.equal(loaded.rounds.length, 2)
})

test('归档：笔记写 notes/inbox（untrusted），证据写 sources，任务转 archived', async (t) => {
  const { root, wiki } = tempVault(t)
  const task = await createResearchTask(root, { question: '问题', questionId: 'q_test', gapIds: ['gap_test'] })
  await addResearchRound(root, { id: task.id, query: 'q', sources: [{ url: 'https://a.example/1', title: 'A' }] })

  const result = await archiveResearch(wiki, {
    taskId: task.id,
    title: '研究笔记：问题',
    markdown: '# 研究笔记\n\n结论：A。\n\n- 来源 https://a.example/1',
    sources: [
      { url: 'https://a.example/1', title: 'A', content: 'A 的正文内容' },
      { url: 'https://b.example/2', title: 'B' },
    ],
  })
  assert.equal(result.task.status, RESEARCH_STATUS.ARCHIVED)
  assert.equal(result.noteRel, "notes/inbox/问题.md")
  const note = fs.readFileSync(path.join(root, ...result.noteRel.split('/')), 'utf8')
  assert.match(note, /untrusted: true/)
  assert.match(note, /source: research/)
  assert.match(note, /question_id: q_test/)
  assert.match(note, /gap_ids: gap_test/)
  assert.match(note, /# 研究笔记/)
  assert.equal(result.evidence.length, 1, '只有带正文的来源写证据')
  assert.match(result.evidence[0].rel, /^sources\/[0-9a-f]{64}\/问题-/)
  assert.equal(result.skippedEvidence.length, 1)
})

test('updateResearchTask：状态与关联路径可更新；未知任务报错', async (t) => {
  const { root } = tempVault(t)
  const task = await createResearchTask(root, { question: 'q' })
  const updated = await updateResearchTask(root, { id: task.id, patch: { status: 'failed', error: '测试失败' } })
  assert.equal(updated.status, 'failed')
  assert.equal(updated.error, '测试失败')
  await assert.rejects(() => updateResearchTask(root, { id: 'nope', patch: { status: 'archived' } }), /不存在/)

  const list = await listResearchTasks(root)
  assert.equal(list.length, 1)
  assert.equal(list[0].id, task.id)
})

test('研究任务：取消与删除（墓碑）后列表不再出现', async (t) => {
  const { root } = tempVault(t)
  const task = await createResearchTask(root, { question: '待删除任务' })
  const cancelled = await updateResearchTask(root, { id: task.id, patch: { status: 'cancelled' } })
  assert.equal(cancelled.status, 'cancelled')
  const { appendResearchEvent } = await import('../research-task.js')
  await appendResearchEvent(root, { id: task.id, deleted: true })
  const list = await listResearchTasks(root)
  assert.equal(list.length, 0)
  assert.equal(await getResearchTask(root, task.id), null)
})
