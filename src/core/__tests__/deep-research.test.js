// 重型深研：任务创建/轮询/报告落库/提案只入队不落库/预算守卫。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { sourceIdentity } from '../content-hash.js'
import { enqueue, readQueue } from '../review-queue.js'
import {
  RESEARCH_DEFAULTS,
  createResearchTask,
  queryResearchTask,
  saveResearchReport,
  proposeFromResearchReport,
  listResearchTasks,
  appendResearchRecord,
} from '../deep-research.js'

function tempVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-research-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  return { root, wiki }
}

test('createResearchTask：参数映射到 UniFuncs 请求体，超预算拒绝', async () => {
  let body = null
  const fetchImpl = async (url, init) => {
    body = JSON.parse(init.body)
    return { ok: true, status: 200, text: async () => JSON.stringify({ code: 0, data: { task_id: 't1', status: 'pending', created_at: '2026-12-05T00:00:00Z' } }) }
  }
  const created = await createResearchTask({
    apiKey: 'k', query: '研究问题', fetchImpl,
    params: { model: 'u3-pro', maxDepth: 30, budget: 1000000, outputLength: 12000, planApproval: true, domainScope: 'arxiv.org' },
  })
  assert.equal(created.taskId, 't1')
  assert.equal(body.model, 'u3-pro')
  assert.equal(body.max_depth, 30)
  assert.equal(body.research_token_budget, 1000000)
  assert.equal(body.output_length, 12000)
  assert.equal(body.plan_approval, true)
  assert.equal(body.domain_scope, 'arxiv.org')
  assert.equal(body.messages[0].content, '研究问题')

  await assert.rejects(
    () => createResearchTask({ apiKey: 'k', query: 'q', fetchImpl, params: { budget: RESEARCH_DEFAULTS.budgetHardMax + 1 } }),
    /超过硬上限/,
  )
  await assert.rejects(() => createResearchTask({ apiKey: '', query: 'q', fetchImpl }), /未配置 UniFuncs/)
})

test('queryResearchTask：解析进度、报告与统计', async () => {
  const fetchImpl = async (url) => {
    assert.match(String(url), /query_task\?task_id=t1/)
    return {
      ok: true, status: 200,
      text: async () => JSON.stringify({
        code: 0,
        data: {
          task_id: 't1', status: 'completed',
          progress: { current: 100, total: 100, message: '任务已完成' },
          result: { content: '# 报告\n结论 A。', reasoning_content: '推理' },
          statistics: { iterations: 3, search_count: 5 },
          session: { title: '标题', summary: '摘要', question: '问题', model: 'u3-pro' },
        },
      }),
    }
  }
  const result = await queryResearchTask({ apiKey: 'k', taskId: 't1', fetchImpl })
  assert.equal(result.status, 'completed')
  assert.equal(result.progress.current, 100)
  assert.match(result.result.content, /结论 A/)
  assert.equal(result.statistics.search_count, 5)
})

test('saveResearchReport：写入 sources 内容寻址目录并标记 untrusted', (t) => {
  const { root } = tempVault(t)
  const saved = saveResearchReport(root, { taskId: 'task-1', query: '问题', model: 'u3-pro', content: '# 报告正文' })
  assert.match(saved.rel, /^sources\/[0-9a-f]{64}\/deepresearch-task-1\.md$/)
  const text = fs.readFileSync(path.join(root, ...saved.rel.split('/')), 'utf8')
  assert.match(text, /untrusted: true/)
  assert.match(text, /source: deepresearch/)
  assert.match(text, /# 报告正文/)
})

test('proposeFromResearchReport：只入审阅队列，claims 不增加；重复运行幂等', async (t) => {
  const { root, wiki } = tempVault(t)
  const saved = saveResearchReport(root, { taskId: 'task-2', query: 'q', model: 'u3-pro', content: '报告：A 使用 B。' })
  const chat = async () => ({ text: '{"s":"A","p":"uses","o":"B","conf":0.8,"ev":[{"quote":"A 使用 B"}]}\n{"s":"C","p":"related_to","o":"D","conf":0.6,"ev":[{"quote":"C 与 D 相关"}]}' })
  const before = (await wiki.allClaims()).length
  const result = await proposeFromResearchReport(wiki, {
    reportRel: saved.rel,
    chat,
    taskId: 'rt_test',
    questionId: 'q_test',
    gapIds: ['gap_test'],
  })
  assert.equal(result.queued, 2)
  assert.equal(result.reviewIds.length, 2)
  assert.equal((await wiki.allClaims()).length, before, '提案不得直接写 claims')
  const queue = await readQueue(root)
  const proposals = queue.filter((item) => item.kind === 'claim_update' && item.payload?.op === 'assert')
  assert.equal(proposals.length, 2)
  assert.equal(proposals[0].payload.claim.ev[0].src, saved.rel)
  const reportIdentity = sourceIdentity(fs.readFileSync(path.join(root, ...saved.rel.split('/')), 'utf8'))
  assert.equal(proposals[0].payload.claim.ev[0].hash, reportIdentity.hash.slice(0, 16), '新研究提案必须自带证据 hash')
  assert.equal(proposals[0].payload.claim.ev[0].version_hash, reportIdentity.hash, '版本 hash 应对应完整报告内容')
  assert.equal(proposals[0].research.taskId, 'rt_test')
  assert.equal(proposals[0].research.questionId, 'q_test')
  assert.deepEqual(proposals[0].research.gapIds, ['gap_test'])
  assert.equal(proposals[0].research.sourceRel, saved.rel, '记录来源路径，供旧提案回填兜底')
  assert.match(proposals[0].reason, /不可信/)

  const again = await proposeFromResearchReport(wiki, { reportRel: saved.rel, chat })
  assert.equal(again.queued, 0)
  assert.equal(again.skipped, 2)
})

test('appendResearchRecord / listResearchTasks：按 taskId 取最新状态', async (t) => {
  const { root } = tempVault(t)
  await appendResearchRecord(root, { taskId: 't1', status: 'pending', query: 'q' })
  await new Promise((r) => setTimeout(r, 5))
  await appendResearchRecord(root, { taskId: 't1', status: 'completed', reportRel: 'sources/x/deepresearch-t1.md' })
  await appendResearchRecord(root, { taskId: 't2', status: 'pending', query: 'q2' })
  const tasks = await listResearchTasks(root)
  const t1 = tasks.find((item) => item.taskId === 't1')
  assert.equal(t1.status, 'completed')
  assert.equal(t1.reportRel, 'sources/x/deepresearch-t1.md')
  assert.equal(tasks.length, 2)
})
