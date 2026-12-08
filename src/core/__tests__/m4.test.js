import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { recordCost, costReport, estimateSourceCost } from '../cost-ledger.js'
import { deviceIdentity, detectSyncConflict, markSynced } from '../sync.js'

test('成本台账：记录与聚合', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-cost-'))
  recordCost(tmp, { operation: 'ingest_outline', source: 'a.md', model: 'gpt-4', promptTokens: 100, completionTokens: 50 })
  recordCost(tmp, { operation: 'ingest_extract', source: 'a.md', model: 'gpt-4', promptTokens: 200, completionTokens: 100 })
  const report = await costReport(tmp)
  assert.equal(report.total.calls, 2)
  assert.equal(report.total.totalTokens, 450)
  assert.equal(report.byOperation.length, 2)
})

test('成本预估：无历史时按经验值', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-cost-'))
  const est = await estimateSourceCost(tmp, 10000)
  assert.ok(est.estimatedTokens > 0)
  assert.equal(est.confidence, 'low')
})

test('设备身份：生成与复用', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-sync-'))
  const a = deviceIdentity(tmp)
  const b = deviceIdentity(tmp)
  assert.equal(a.deviceId, b.deviceId)
})

test('同步冲突：标记后无冲突，修改后有冲突', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-sync-'))
  const file = 'test.md'
  const full = path.join(tmp, file)
  fs.writeFileSync(full, 'original', 'utf8')
  markSynced(tmp, file, 'dev_other')
  assert.equal(detectSyncConflict(tmp, file), null)
  fs.writeFileSync(full, 'modified', 'utf8')
  const future = new Date(Date.now() + 10000)
  fs.utimesSync(full, future, future)
  const c = detectSyncConflict(tmp, file)
  assert.ok(c !== null)
  assert.equal(c.lastDevice, 'dev_other')
})
