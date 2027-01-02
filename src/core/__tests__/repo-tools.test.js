import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { planIntake, applyIntake } from '../source-intake.js'
import { repairPluginConfig, normalizeSettings, sanitizeSettingsPatch } from '../config-repair.js'
import { lintVault } from '../lint.js'
import { openVault } from '../lib.js'
import { IngestJobQueue } from '../job-queue.js'

function tmpDir(tag) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`))
}

function makeVault(tag) {
  const dir = tmpDir(tag)
  fs.mkdirSync(dir, { recursive: true })
  const wiki = openVault(dir, { autoInit: true })
  return { dir, wiki }
}

test('source-intake：库外文件与目录复制进 sources，原件不动', () => {
  const { dir: vault } = makeVault('intake')
  const outside = tmpDir('outside')
  const a = path.join(outside, 'a.md')
  fs.writeFileSync(a, '# A\n内容 A\n', 'utf8')
  const sub = path.join(outside, 'notes')
  fs.mkdirSync(sub)
  fs.writeFileSync(path.join(sub, 'b.md'), '# B\n内容 B\n', 'utf8')
  fs.writeFileSync(path.join(sub, 'img.png'), 'not a text file', 'utf8')

  const plan = planIntake(vault, [a, sub])
  assert.equal(plan.sources.length, 2, '只把 md/txt 入队，png 交回 needsProcessing')
  assert.ok(plan.needsProcessing.some((r) => r.path.endsWith('img.png') && r.kind === 'image'))
  fs.writeFileSync(path.join(outside, 'paper.pdf'), '%PDF-1.4 fake', 'utf8')
  const plan2 = planIntake(vault, [path.join(outside, 'paper.pdf')])
  assert.equal(plan2.sources.length, 0)
  assert.equal(plan2.documents.length, 1, 'PDF 应直接进入文档列表')
  assert.equal(plan2.documents[0].kind, 'pdf')
  assert.ok(plan2.documents[0].source.startsWith('sources/'))
  assert.equal(plan2.needsProcessing.length, 0)
  const copied = applyIntake(plan)
  assert.equal(copied.length, 2)
  const copiedPdf = applyIntake(plan2)
  assert.equal(copiedPdf.length, 1)
  assert.ok(fs.existsSync(plan2.documents[0].target))
  assert.ok(plan.items.every((item) => item.source.startsWith('sources/') && fs.existsSync(item.target)))
  assert.ok(fs.existsSync(a), '原文件不能被移走')

  const again = planIntake(vault, [a, sub])
  assert.equal(again.sources.length, 0, '同内容第二次应被哈希去重')
  assert.equal(again.duplicates.length, 2)
})

test('source-intake：超过单次上限要 all=true', () => {
  const { dir: vault } = makeVault('intake-cap')
  const outside = tmpDir('outside-cap')
  const files = []
  for (let i = 0; i < 25; i++) {
    const f = path.join(outside, `f${i}.md`)
    fs.writeFileSync(f, `# 文件 ${i}\n唯一内容 ${i}\n`, 'utf8')
    files.push(f)
  }
  assert.throws(() => planIntake(vault, files, { maxFiles: 20 }), /超过单次上限/)
  const plan = planIntake(vault, files, { maxFiles: 20, all: true })
  assert.equal(plan.sources.length, 25)
})

test('source-intake：拒绝 .wiki/wiki 内部目录', () => {
  const { dir: vault } = makeVault('intake-internal')
  const plan = planIntake(vault, [path.join(vault, 'wiki')])
  assert.equal(plan.sources.length, 0)
  assert.ok(plan.rejected.some((r) => /内部目录/.test(r.reason)))
})

test('config-repair：去重库项、补回活动库、夹紧数值', () => {
  const { config, changes } = repairPluginConfig({
    activeVault: 'D:/b',
    vaults: [
      { path: 'D:/a', name: 'A' },
      { path: 'D:/a', name: 'A2' },
      { name: '没有 path' },
    ],
    settings: { graphMaxNodes: 99999, reviewLimit: 0, maxIngestConcurrency: 9, searchOpenMode: 'bad' },
  })
  assert.equal(config.vaults.filter((v) => v.path === 'D:/a').length, 1)
  assert.ok(config.vaults.some((v) => v.path === 'D:/b'), '活动库应补回列表')
  assert.equal(config.settings.graphMaxNodes, 3000)
  assert.equal(config.settings.reviewLimit, 1)
  assert.equal(config.settings.maxIngestConcurrency, 3)
  assert.equal(config.settings.searchOpenMode, 'preview')
  assert.ok(changes.length >= 4)
})

test('config-repair：settings 只收白名单字段', () => {
  const { rejected } = sanitizeSettingsPatch({ graphMaxNodes: 500, secret: 'x' })
  assert.deepEqual(rejected, ['secret'])
  const { settings } = normalizeSettings({ defaultModel: { provider: 'p', model: 'm' } })
  assert.equal(settings.defaultModel, undefined)
  const bad = normalizeSettings({ defaultModel: { provider: 'p' } }).settings
  assert.equal(bad.defaultModel, undefined)
})

test('lint：报出无证据断言、缺页、索引缺失、本体外谓词', async () => {  const { dir: vault, wiki } = makeVault('lint')
  fs.writeFileSync(path.join(vault, '.wiki/entities.jsonl'),
    JSON.stringify({ id: 'ent_a', type: 'Concept', canonical: '甲' }) + '\n', 'utf8')
  const claimDir = path.join(vault, '.wiki/claims/2026/11')
  fs.mkdirSync(claimDir, { recursive: true })
  fs.writeFileSync(path.join(claimDir, 'x.jsonl'), JSON.stringify({
    id: 'clm_test1', s: 'ent_a', p: 'not_in_ontology', o: 'ent_b',
    q: null, ev: [], t: { effective_from: null, effective_to: null, asserted_at: '2026-01-01T00:00:00.000Z' },
    conf: 0.5, status: 'asserted', supersedes: [], superseded_by: null, derived: null, pages: [],
  }) + '\n', 'utf8')

  const res = await lintVault(wiki, { limit: 100 })
  assert.ok(res.counts.claim_without_evidence >= 1)
  assert.ok(res.counts.claim_object_missing >= 1)
  assert.ok(res.counts.entity_page_missing >= 1)
  assert.ok(res.counts.predicate_unknown >= 1)
  assert.ok(res.counts.index_drift >= 1)
  assert.ok(res.total >= 5)
})

async function waitFor(fn, ms = 4000) {
  const t0 = Date.now()
  while (Date.now() - t0 < ms) {
    if (fn()) return
    await new Promise((r) => setTimeout(r, 20))
  }
  throw new Error('timeout waiting for queue state')
}

test('job-queue：中断恢复后 resume 只重排未完成项', async () => {
  const { dir } = makeVault('queue')
  const jobsDir = path.join(dir, '.wiki/jobs')
  fs.mkdirSync(jobsDir, { recursive: true })
  fs.writeFileSync(path.join(jobsDir, 'job_test.json'), JSON.stringify({
    id: 'job_test',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    status: 'interrupted',
    total: 3,
    done: 1,
    failed: 1,
    skipped: 0,
    items: [
      { source: 'raw/sources/a.md', status: 'done', percent: 100 },
      { source: 'raw/sources/b.md', status: 'interrupted', percent: 40 },
      { source: 'raw/sources/c.md', status: 'failed', percent: 0 },
    ],
  }), 'utf8')

  const q = new IngestJobQueue(dir, () => { throw new Error('fake llm down') }, () => false, { getLimit: () => 1 })
  assert.equal(q.get('job_test').status, 'interrupted')
  q.resume('job_test')
  await waitFor(() => ['completed', 'completed_with_errors', 'failed'].includes(q.get('job_test').status))
  const after = q.get('job_test')
  assert.equal(after.items[0].status, 'done', '已完成项不重跑')
  assert.equal(after.items[1].status, 'failed')
  assert.equal(after.items[2].status, 'failed')
  assert.equal(after.done, 1, '完成计数保留')
  const retryJob = q.retry('job_test')
  await waitFor(() => ['completed', 'completed_with_errors', 'failed'].includes(q.get(retryJob.id).status))
  assert.equal(q.get(retryJob.id).total, 2, '只重试失败项')
})

test('job-queue：取消排队/运行中的批次', async () => {
  const { dir } = makeVault('queue-cancel')
  const q = new IngestJobQueue(dir, () => { throw new Error('fake llm down') }, () => false, { getLimit: () => 1 })
  const job = q.start(['raw/sources/a.md', 'raw/sources/b.md'])
  const c = q.cancel(job.id)
  assert.ok(['cancelled', 'cancelling'].includes(c.status))
  await waitFor(() => ['cancelled', 'completed_with_errors', 'failed'].includes(q.get(job.id).status))
  assert.ok(['cancelled', 'completed_with_errors', 'failed'].includes(q.get(job.id).status))
})
