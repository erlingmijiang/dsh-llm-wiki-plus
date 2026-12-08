// 插件内研究子智能体：工具循环 → 记账 → 归档（不依赖 DSH agents）。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { runAgentResearch, buildResearchTools } from '../../host/research-runner.js'
import { createResearchTask, getResearchTask } from '../research-task.js'

function tempVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-research-runner-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function fakeCtx(sequence) {
  let call = 0
  return {
    llm: {
      async *stream() {
        const chunks = sequence[Math.min(call, sequence.length - 1)]
        call++
        for (const chunk of chunks) yield chunk
      },
    },
  }
}

function toolCall(id, name, args) {
  return [
    { type: 'tool-call-delta', id, name, argumentsDelta: JSON.stringify(args) },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

test('research-runner：检索 → 读页 → 记账 → 归档（证据自动带上抓取正文）', async (t) => {
  const vault = tempVault(t)
  const task = await createResearchTask(vault, { question: '测试研究问题', budget: { maxRounds: 3, maxSources: 5 } })
  const ctx = fakeCtx([
    toolCall('c1', 'web_search', { query: '测试' }),
    toolCall('c2', 'fetch_url', { url: 'https://example.com/a' }),
    toolCall('c3', 'save_round', { query: '测试', findings: '发现一', sources: [{ url: 'https://example.com/a', title: 'A' }], nextQueries: ['再查'] }),
    toolCall('c4', 'finish', { title: '测试笔记', markdown: '# 测试笔记\n\n结论一 [1]' }),
    [{ type: 'text-delta', text: '完成' }, { type: 'finish', reason: { kind: 'stop' } }],
  ])
  const result = await runAgentResearch(ctx, {
    vaultRoot: vault,
    task,
    search: async () => ({ provider: 'fake', results: [{ url: 'https://example.com/a', title: 'A', snippet: 's' }] }),
    fetch: async () => ({ statusCode: 200, text: '正文内容', url: 'https://example.com/a' }),
  })
  assert.equal(result.ok, true)
  assert.equal(result.noteRel, "notes/inbox/测试研究问题.md")
  assert.ok(fs.existsSync(path.join(vault, ...result.noteRel.split('/'))))
  assert.ok(result.evidenceCount >= 1)
  const loaded = await getResearchTask(vault, task.id)
  assert.equal(loaded.status, 'archived')
  assert.equal(loaded.rounds.length, 1)
})

test('research-runner：未调用 finish 时报错，但已记录的轮次保留', async (t) => {
  const vault = tempVault(t)
  const task = await createResearchTask(vault, { question: '未完成', budget: { maxRounds: 2, maxSources: 3 } })
  const ctx = fakeCtx([
    toolCall('c1', 'save_round', { findings: '只记了一轮' }),
    [{ type: 'text-delta', text: '结束' }, { type: 'finish', reason: { kind: 'stop' } }],
  ])
  await assert.rejects(
    () => runAgentResearch(ctx, { vaultRoot: vault, task, search: async () => ({ results: [] }), fetch: async () => ({ text: '' }) }),
    /没有调用 finish/,
  )
  const loaded = await getResearchTask(vault, task.id)
  assert.equal(loaded.rounds.length, 1)
})

test('buildResearchTools：超过轮数后 save_round 拒绝', async (t) => {
  const vault = tempVault(t)
  const task = await createResearchTask(vault, { question: '轮数上限', budget: { maxRounds: 1, maxSources: 2 } })
  const { handlers } = buildResearchTools({}, { vaultRoot: vault, task })
  await handlers.save_round({ findings: '第一轮' })
  await assert.rejects(() => handlers.save_round({ findings: '第二轮' }), /最大轮数/)
})
