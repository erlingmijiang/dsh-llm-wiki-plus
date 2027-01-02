import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { partitionBatchRoutes } from '../ingest-batch-plan.js'
import { ingestSlot, ingestSlots, resetIngestSlots } from '../job-queue.js'
import { DEFAULT_SETTINGS, normalizeSettings } from '../config-repair.js'

test('批量路由：PDF 直接入队，非 PDF 复杂材料返回 workerTasks', () => {
  const items = [
    { source: 'notes/a.md', kind: 'note' },
    { source: 'sources/x/y.md', kind: 'source' },
    { source: 'notes/paper.pdf', kind: 'pdf' },
    { source: 'notes/blog.scroll.html', kind: 'scroll' },
    { source: 'notes/book.epub', kind: 'material' },
  ]
  const worker = partitionBatchRoutes(items)
  assert.equal(worker.autoItems.length, 4)
  assert.equal(worker.workerTasks.length, 1)
  assert.equal(worker.workerTasks[0].path, 'notes/book.epub')
  assert.match(worker.workerTasks[0].suggestedFlow, /notes\//)
  assert.match(worker.workerTasks[0].suggestedFlow, /不写 temp 缓存/)
})

test('provider 调度：同供应商受限，不同供应商可并行且不队头阻塞', async () => {
  resetIngestSlots()
  const starts = []
  let releaseP1
  let releaseP2
  const p1Blocked = new Promise((resolve) => { releaseP1 = resolve })
  const p2Blocked = new Promise((resolve) => { releaseP2 = resolve })
  const p1a = ingestSlot(2, async () => { starts.push('p1a'); await p1Blocked }, { provider: 'p1', providerLimit: 1 })
  const p1b = ingestSlot(2, async () => { starts.push('p1b'); await p1Blocked }, { provider: 'p1', providerLimit: 1 })
  const p2 = ingestSlot(2, async () => { starts.push('p2'); await p2Blocked }, { provider: 'p2', providerLimit: 1 })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(starts.sort(), ['p1a', 'p2'])
  assert.equal(ingestSlots().byProvider.p1.waiting, 1)
  releaseP1()
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual(starts.sort(), ['p1a', 'p1b', 'p2'])
  releaseP2()
  await Promise.all([p1a, p1b, p2])
  resetIngestSlots()
})

test('settings.maxProviderConcurrency 默认 1 且越界归一化', () => {
  assert.equal(DEFAULT_SETTINGS.maxProviderConcurrency, 1)
  assert.equal(normalizeSettings({}).settings.maxProviderConcurrency, 1)
  assert.equal(normalizeSettings({ maxProviderConcurrency: 99 }).settings.maxProviderConcurrency, 3)
  assert.equal(normalizeSettings({ maxProviderConcurrency: 0 }).settings.maxProviderConcurrency, 1)
})

test('wiki_ingest_batch 默认路由：PDF 与纯文本直接入队，旧缓存不参与', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-worker-route-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  openVault(root, { autoInit: true })
  const dir = path.join(root, 'notes', '【Agent】')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'a.md'), '# A\n正文\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'paper.pdf'), 'fake pdf', 'utf8')
  fs.writeFileSync(path.join(dir, 'blog.scroll.html'), '<html></html>', 'utf8')
  fs.mkdirSync(path.join(dir, 'temp', 'paper.pdf'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'temp', 'paper.pdf', 'paper.md'), '# Paper\n正文\n', 'utf8')
  const { planNoteIngestBatch } = await import('../ingest-batch-plan.js')
  const planned = planNoteIngestBatch(root, [dir])
  assert.ok(planned.items.some((item) => item.source === 'notes/【Agent】/a.md' && item.kind === 'note'))
  assert.ok(planned.items.some((item) => item.source === 'notes/【Agent】/paper.pdf' && item.kind === 'pdf'))
  assert.ok(planned.items.some((item) => item.source === 'notes/【Agent】/blog.scroll.html' && item.kind === 'scroll'))
  assert.ok(!planned.items.some((item) => item.source.includes('/temp/')), '不再收集旧缓存 markdown')
  assert.ok(!planned.items.some((item) => item.kind === 'material'))
})
