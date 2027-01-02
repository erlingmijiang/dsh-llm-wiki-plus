import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../lib.js'
import { IngestJobQueue, summarizeJob, waitForJob } from '../job-queue.js'
import { reconcileNotesIndex, listNotes, getNote } from '../notes-index.js'
import { readNoteSyncState } from '../note-sync.js'
import { buildPagedText } from '../page-source.js'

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

test('批量摄入队列：note 项走增量笔记同步并标记 clean / 写入同步基线', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-job-note-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  openVault(root, { autoInit: true })
  const dir = path.join(root, 'notes', '【Agent】')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'a.md'), '# Alpha\nAlpha 使用词频。\n', 'utf8')
  const indexed = reconcileNotesIndex(root, null, { notesRoot: path.join(root, 'notes') })
  const mockLlm = async ({ phase, chunk }) => {
    if (phase === 'outline') return { outline: '# Alpha' }
    return { claims: chunk.text.includes('Alpha 使用词频。') ? [{ s: 'Alpha', p: 'uses', o: '词频', conf: 0.9, ev: [{ quote: 'Alpha 使用词频。' }] }] : [] }
  }
  const q = new IngestJobQueue(root, () => mockLlm, () => false, { getLimit: () => 1 })
  const job = q.start([{ source: indexed.notes[0].path, kind: 'note' }], { model: 'mock', provider: 'mock' })
  const waited = await waitForJob(q, job.id, { timeoutMs: 5000, pollMs: 20 })
  assert.equal(waited.timedOut, false)
  assert.equal(waited.job.status, 'completed')
  assert.equal(waited.job.items[0].status, 'done')
  assert.equal(waited.job.items[0].claims, 1)
  assert.equal(getNote(root, indexed.notes[0].noteId).status, 'clean')
  assert.ok(readNoteSyncState(root, indexed.notes[0].noteId))
})

test('批量摄入队列：不再接受 material 项（复杂材料须由 worker 读后按笔记提交）', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-job-material-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  openVault(root, { autoInit: true })
  const dir = path.join(root, 'notes', '【Agent】')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'paper.pdf'), 'fake pdf', 'utf8')
  const q = new IngestJobQueue(root, () => async () => ({ claims: [] }), () => false, { getLimit: () => 1 })
  assert.throws(() => q.start([{ source: 'notes/【Agent】/paper.pdf', kind: 'material' }], { model: 'mock', provider: 'mock' }), /没有可摄入的源文件/)
})

test('批量摄入队列：pdf 项直接读取原 PDF 并落 PDF 页码证据', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-job-pdf-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  openVault(root, { autoInit: true })
  const dir = path.join(root, 'notes', '【Agent】')
  fs.mkdirSync(dir, { recursive: true })
  const rel = 'notes/【Agent】/paper.pdf'
  fs.writeFileSync(path.join(root, rel), '%PDF-1.4 fake', 'utf8')
  const { text, pageMap } = buildPagedText([
    { page: 1, text: 'Alpha uses Beta in the PDF.' },
  ])
  const prepared = {
    text,
    pageMap,
    identity: { hash: 'pdf-sha', length: text.length, lines: 1 },
    images: [],
    mediaWarnings: [],
  }
  let documents = 0
  const mockLlm = async ({ phase, chunk }) => {
    if (phase === 'outline') return { outline: '大纲' }
    return {
      claims: [{
        s: 'Alpha',
        p: 'uses',
        o: 'Beta',
        conf: 0.9,
        ev: [{ src: rel, quote: 'Alpha uses Beta in the PDF.' }],
      }],
    }
  }
  const q = new IngestJobQueue(root, () => mockLlm, () => false, {
    getLimit: () => 1,
    getDocument: async (source) => {
      documents++
      assert.equal(source, rel)
      return prepared
    },
  })
  const job = q.start([{ source: rel, kind: 'pdf' }], { model: 'mock', provider: 'mock' })
  const waited = await waitForJob(q, job.id, { timeoutMs: 5000, pollMs: 20 })
  assert.equal(waited.job.status, 'completed')
  assert.equal(waited.job.items[0].status, 'done')
  assert.equal(waited.job.items[0].claims, 1)
  assert.equal(documents, 1)
  const claim = (await openVault(root).allClaims())[0]
  assert.equal(claim.ev[0].loc, 'p.1')
  assert.equal(claim.ev[0].src, rel)
})

test('summarizeJob：按 10 个一组汇总完成/失败/claims', () => {
  const items = Array.from({ length: 23 }, (_, index) => ({
    source: `notes/f${index}.md`,
    kind: 'note',
    status: index < 10 ? 'done' : index === 10 ? 'failed' : index < 15 ? 'done' : 'queued',
    claims: index < 10 ? 2 : 0,
    phase: 'x',
    percent: 0,
  }))
  const summary = summarizeJob({ id: 'job_x', status: 'running', items }, { groupSize: 10 })
  assert.equal(summary.total, 23)
  assert.equal(summary.groups.length, 3)
  assert.deepEqual(summary.groups.map((g) => g.total), [10, 10, 3])
  assert.equal(summary.groups[0].claims, 20)
  assert.equal(summary.groups[1].failed, 1)
  assert.equal(summary.groups[2].complete, false)
  assert.equal(summary.percent, 65)
})

test('批量摄入队列：运行中取消不被进度写回覆盖（2026-12-21 回归）', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-job-cancel-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  openVault(root, { autoInit: true })
  fs.mkdirSync(path.join(root, 'raw/sources'), { recursive: true })
  for (const name of ['a', 'b', 'c']) {
    fs.writeFileSync(path.join(root, 'raw/sources', `${name}.md`), `# ${name}\n内容`, 'utf8')
  }
  let release
  const gate = new Promise((resolve) => { release = resolve })
  let outlineCalls = 0
  const mockLlm = async ({ phase }) => {
    if (phase === 'outline') {
      outlineCalls++
      if (outlineCalls === 1) await gate // 把第一项钉在 running，模拟长任务
      return { outline: '大纲' }
    }
    return { claims: [] }
  }
  const q = new IngestJobQueue(root, () => mockLlm, () => false, { getLimit: () => 1 })
  const job = q.start(['raw/sources/a.md', 'raw/sources/b.md', 'raw/sources/c.md'], { model: 'mock' })
  const deadline = Date.now() + 5000
  while (Date.now() < deadline) {
    if (q.get(job.id).items[0].status === 'running') break
    await new Promise((r) => setTimeout(r, 20))
  }
  assert.equal(q.get(job.id).items[0].status, 'running')
  q.cancel(job.id)
  const afterCancel = q.get(job.id)
  assert.equal(afterCancel.cancelRequested, true)
  assert.equal(afterCancel.items[1].status, 'cancelled')
  release() // 放行第一项，触发后续进度写回（原 bug 在此冲掉取消标志）
  const waited = await waitForJob(q, job.id, { timeoutMs: 8000, pollMs: 20 })
  assert.equal(waited.timedOut, false)
  assert.equal(waited.job.status, 'cancelled', '取消标志必须存活，批次以 cancelled 收尾')
  assert.equal(waited.job.cancelRequested, true)
  assert.equal(waited.job.items[1].status, 'cancelled', '已取消的排队项不得复活')
  assert.equal(waited.job.items[2].status, 'cancelled', '已取消的排队项不得复活')
  assert.equal(outlineCalls, 1, '取消后不得再处理后续源')
  assert.ok(['done', 'cancelled'].includes(waited.job.items[0].status))
})
