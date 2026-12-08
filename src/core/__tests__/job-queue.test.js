import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../lib.js'
import { IngestJobQueue } from '../job-queue.js'

test('批量摄入队列：顺序执行并持久化进度', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-job-'))
  openVault(tmp, { autoInit: true })
  fs.mkdirSync(path.join(tmp, 'raw/sources'), { recursive: true })
  fs.writeFileSync(path.join(tmp, 'raw/sources/a.md'), '# A\n内容', 'utf8')
  fs.writeFileSync(path.join(tmp, 'raw/sources/b.md'), '# B\n内容', 'utf8')
  let calls = 0
  const mockLlm = async ({ phase }) => {
    calls++
    if (phase === 'outline') return { outline: '大纲' }
    return { claims: [] }
  }
  const q = new IngestJobQueue(tmp, () => mockLlm)
  const job = q.start(['raw/sources/a.md', 'raw/sources/b.md'], { model: 'mock' })
  assert.equal(job.total, 2)
  let latest = job
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    latest = q.get(job.id)
    if (['completed', 'completed_with_errors', 'failed'].includes(latest.status)) break
    await new Promise((r) => setTimeout(r, 30))
  }
  assert.equal(latest.status, 'completed')
  assert.equal(latest.done, 2)
  assert.equal(latest.items[0].percent, 100)
  assert.ok(calls >= 4)
  const persisted = JSON.parse(fs.readFileSync(path.join(tmp, '.wiki/jobs', `${job.id}.json`), 'utf8'))
  assert.equal(persisted.status, 'completed')
})

test('批量摄入队列：运行中实时更新计数（修复队列卡一直 0/n）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-job-count-'))
  openVault(tmp, { autoInit: true })
  fs.mkdirSync(path.join(tmp, 'raw/sources'), { recursive: true })
  fs.writeFileSync(path.join(tmp, 'raw/sources/a.md'), '# A\n内容', 'utf8')
  fs.writeFileSync(path.join(tmp, 'raw/sources/b.md'), '# B\n内容', 'utf8')
  const mockLlm = async ({ phase }) => (phase === 'outline' ? { outline: '大纲' } : { claims: [] })
  const q = new IngestJobQueue(tmp, () => mockLlm)
  const snapshots = []
  const original = q.save.bind(q)
  q.save = (job) => {
    snapshots.push({ status: job.status, done: job.done, skipped: job.skipped, failed: job.failed, items: job.items.map((i) => i.status) })
    return original(job)
  }
  const job = q.start(['raw/sources/a.md', 'raw/sources/b.md'], { model: 'mock' })
  const deadline = Date.now() + 8000
  let latest = job
  while (Date.now() < deadline) {
    latest = q.get(job.id)
    if (['completed', 'completed_with_errors', 'failed'].includes(latest.status)) break
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(latest.status, 'completed')
  assert.equal(latest.done, 2)
  assert.ok(
    snapshots.some((s) => s.status === 'running' && s.done === 1),
    '整批结束前就必须出现 done=1 的快照（计数实时化）',
  )
})
