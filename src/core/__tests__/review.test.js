import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { enqueue, pendingItems, accept, reject, defer, queueStats, shouldThrottle, allItems, pageReviewItems, REVIEW_KINDS, REVIEW_SEVERITY } from '../review-queue.js'

test('审阅队列：enqueue + pendingItems 按严重度排序', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rev-'))
  enqueue(tmp, { kind: REVIEW_KINDS.GAP, severity: REVIEW_SEVERITY.GAP, title: '低', detail: {} })
  enqueue(tmp, { kind: REVIEW_KINDS.CONFLICT, severity: REVIEW_SEVERITY.CONFLICT, title: '高', detail: {} })
  const items = await pendingItems(tmp, { limit: 10 })
  assert.equal(items.length, 2)
  assert.equal(items[0].title, '高')
  assert.equal(items[1].title, '低')
})

test('审阅队列：accept / reject / defer', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rev-'))
  const a = enqueue(tmp, { kind: REVIEW_KINDS.GAP, severity: 40, title: 'A', detail: {} })
  const b = enqueue(tmp, { kind: REVIEW_KINDS.GAP, severity: 40, title: 'B', detail: {} })
  const c = enqueue(tmp, { kind: REVIEW_KINDS.GAP, severity: 40, title: 'C', detail: {} })
  await accept(tmp, a.id)
  await reject(tmp, b.id, '误报')
  await defer(tmp, c.id)
  const items = await pendingItems(tmp, { limit: 10 })
  assert.equal(items.length, 0)
  const s = await queueStats(tmp)
  assert.equal(s.accepted, 1)
  assert.equal(s.rejected, 1)
  assert.equal(s.deferred, 1)
})

test('审阅队列：reject 原因可选，未填时写入默认说明', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rev-'))
  const a = enqueue(tmp, { kind: REVIEW_KINDS.GAP, severity: 40, title: 'A', detail: {} })
  await reject(tmp, a.id)
  const all = await allItems(tmp)
  const rec = all.find((r) => r.id === a.id)
  assert.equal(rec.status, 'rejected')
  assert.match(String(rec.reason), /人工驳回（未填原因）/)
})

test('审阅队列：pageReviewItems 分页、计数与 hasMore', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rev-page-'))
  for (let i = 0; i < 25; i++) enqueue(tmp, { kind: REVIEW_KINDS.GAP, severity: 40, title: `p${i}`, detail: {} })
  enqueue(tmp, { kind: REVIEW_KINDS.GAP, severity: 40, title: 'keep', detail: {} })
  const first = await pageReviewItems(tmp, 'pending', { offset: 0, limit: 10 })
  assert.equal(first.items.length, 10)
  assert.equal(first.total, 26)
  assert.equal(first.hasMore, true)
  assert.equal(first.counts.pending, 26)
  const second = await pageReviewItems(tmp, 'pending', { offset: 10, limit: 10 })
  assert.equal(second.items.length, 10)
  assert.equal(second.items[0].id.length > 0, true)
  const last = await pageReviewItems(tmp, 'pending', { offset: 20, limit: 10 })
  assert.equal(last.items.length, 6)
  assert.equal(last.hasMore, false)
  // 非法参数被收敛
  const clamped = await pageReviewItems(tmp, 'nope', { offset: -5, limit: 999 })
  assert.equal(clamped.tab, 'pending')
  assert.equal(clamped.limit, 50)
  assert.equal(clamped.offset, 0)
})

test('审阅队列：限流', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-rev-'))
  for (let i = 0; i < 60; i++) {
    enqueue(tmp, { kind: REVIEW_KINDS.CLAIM_UPDATE, severity: 20, title: `x${i}`, detail: {} })
  }
  assert.equal(await shouldThrottle(tmp, 50), true)
  assert.equal(await shouldThrottle(tmp, 100), false)
})
