// 台账口径一致性回归：摄入清单与摄入跳过必须永远同一结论。
// 背景（2026-12-03 定位）：台账里最后一次 source_ingested 是 parsed=0 / claimsWritten=0
// 时，清单按「本次写入 0 条」判未处理、摄入却按「历史 claim_linked>0」判已完成，
// 出现「清单里能选、一摄就跳过」。这里把口径钉死在 isSourceSettled 上。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ensureVault } from '../store.js'
import { openVault } from '../lib.js'
import { sourceIdentity } from '../content-hash.js'
import {
  ledgerAppend,
  ledgerSourceIndexSync,
  sourceStatus,
  isSourceSettled,
  producedClaimsOf,
  LEDGER_OPS,
} from '../ingest-ledger.js'
import { ingestSource } from '../ingest-pipeline.js'
import { listIntakeCandidates } from '../intake-candidates.js'
import { syncDirtyNotes } from '../note-sync.js'
import { reconcileNotesIndex } from '../notes-index.js'

function temporaryVault(t, prefix = 'wiki-ledger-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  ensureVault(root)
  const write = (rel, text) => {
    const full = path.join(root, ...rel.split('/'))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, text, 'utf8')
  }
  return { root, write }
}

test('台账两种读法（同步索引 / 异步查询）对同一台账给出同一结论', async (t) => {
  const { root, write } = temporaryVault(t)
  const text = '# 甲\n甲 使用 乙。\n'
  write('sources/incoming/a.md', text)
  const hash = sourceIdentity(text).hash
  ledgerAppend(root, LEDGER_OPS.SOURCE_INGESTED, { src: 'sources/incoming/a.md', hash, claimsWritten: 2, reusedClaims: 0 })

  const asyncStatus = await sourceStatus(root, 'sources/incoming/a.md')
  const syncStatus = ledgerSourceIndexSync(root).get('sources/incoming/a.md')
  for (const key of ['lastOp', 'lastStateOp', 'lastHash', 'lastClaims', 'linkedCount', 'lastIngestTs']) {
    assert.deepEqual(syncStatus[key], asyncStatus[key], `${key} 必须一致`)
  }
  assert.equal(asyncStatus.lastClaims, 2)
  assert.equal(isSourceSettled(syncStatus, hash), true)
  assert.equal(isSourceSettled(asyncStatus, hash), true)
})

test('上次 0 条断言 = 未完成；复用旧断言也算产出；内容变了不算完成', async (t) => {
  const { root } = temporaryVault(t)
  const src = 'sources/incoming/b.md'

  // 情形一：本次写了 3 条 → 已完成
  ledgerAppend(root, LEDGER_OPS.SOURCE_INGESTED, { src, hash: 'sha256:aaa', claimsWritten: 3, reusedClaims: 0 })
  assert.equal((await sourceStatus(root, src)).lastClaims, 3)
  assert.equal(isSourceSettled(await sourceStatus(root, src), 'sha256:aaa'), true)

  // 情形二：本次 0 条新写入、但复用了 4 条旧断言 → 已完成（这是 re-ingest 的正常形态）
  const src2 = 'sources/incoming/c.md'
  ledgerAppend(root, LEDGER_OPS.SOURCE_INGESTED, { src: src2, hash: 'sha256:bbb', claimsWritten: 0, reusedClaims: 4 })
  assert.equal((await sourceStatus(root, src2)).lastClaims, 4)
  assert.equal(isSourceSettled(await sourceStatus(root, src2), 'sha256:bbb'), true)

  // 情形三：本次 0 条新写入 + 0 条复用（抽取失败）→ 未完成，允许重跑
  const src3 = 'sources/incoming/d.md'
  ledgerAppend(root, LEDGER_OPS.SOURCE_INGESTED, { src: src3, hash: 'sha256:ccc', claimsWritten: 0, reusedClaims: 0 })
  const zero = await sourceStatus(root, src3)
  assert.equal(zero.lastClaims, 0)
  assert.equal(isSourceSettled(zero, 'sha256:ccc'), false, '0 条断言的“完成”不能算完成')

  // 情形四：内容哈希变了 → 未完成（内容已改动）
  assert.equal(isSourceSettled(await sourceStatus(root, src), 'sha256:zzz'), false)

  // 情形五：老记录没有计数字段 → 回退历史 claim_linked，避免旧库语义突变
  const src4 = 'sources/incoming/e.md'
  ledgerAppend(root, LEDGER_OPS.CLAIM_LINKED, { src: src4, claim: 'c1' })
  ledgerAppend(root, LEDGER_OPS.CLAIM_LINKED, { src: src4, claim: 'c2' })
  ledgerAppend(root, LEDGER_OPS.SOURCE_INGESTED, { src: src4, hash: 'sha256:ddd' })
  const legacy = await sourceStatus(root, src4)
  assert.equal(legacy.lastClaimsSource, 'linked-fallback')
  assert.equal(legacy.lastClaims, 2)
  assert.equal(isSourceSettled(legacy, 'sha256:ddd'), true)

  // 明细记录（claim_linked）不应把「已完成」状态顶掉
  ledgerAppend(root, LEDGER_OPS.CLAIM_LINKED, { src, claim: 'c9' })
  const afterDetail = await sourceStatus(root, src)
  assert.equal(afterDetail.lastOp, LEDGER_OPS.CLAIM_LINKED)
  assert.equal(afterDetail.lastStateOp, LEDGER_OPS.SOURCE_INGESTED)
  assert.equal(isSourceSettled(afterDetail, 'sha256:aaa'), true)

  assert.equal(producedClaimsOf({ op: LEDGER_OPS.SOURCE_INGESTED, claimsWritten: 1, reusedClaims: 2 }), 3)
  assert.equal(producedClaimsOf({ op: LEDGER_OPS.CLAIM_LINKED }), null)
})

function emptyClaimsLlm(counter) {
  return async ({ phase }) => {
    counter.calls += 1
    if (phase === 'outline') return { outline: '# 空' }
    return { claims: [] }
  }
}

function oneClaimLlm(counter) {
  return async ({ phase }) => {
    counter.calls += 1
    if (phase === 'outline') return { outline: '# BM25' }
    return {
      claims: [{ s: 'BM25', p: 'uses', o: '词频', conf: 0.9, ev: [{ quote: 'BM25 使用词频计算相关性。' }] }],
    }
  }
}

test('摄入流水线：上次 0 条断言时重跑真的调用模型，不返回 skipped', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-pipeline-retry-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  fs.writeFileSync(path.join(root, 'sources', 'a.md'), '# 空\n\n没有什么可抽的。\n', 'utf8')
  const firstCounter = { calls: 0 }
  const first = await ingestSource(wiki, 'sources/a.md', {
    llm: emptyClaimsLlm(firstCounter), provider: 'p', model: 'm', resume: false, cache: false,
  })
  assert.equal(first.status, 'ok')
  assert.equal(first.claims, 0)

  const secondCounter = { calls: 0 }
  const second = await ingestSource(wiki, 'sources/a.md', {
    llm: emptyClaimsLlm(secondCounter), provider: 'p', model: 'm', resume: false, cache: false,
  })
  assert.notEqual(second.status, 'skipped', '0 条断言的记录不能被当成已完成')
  assert.ok(secondCounter.calls > 0, '重跑必须真正调用模型')
})

test('摄入流水线：上次确有产出时同内容才跳过（与清单同口径）', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-pipeline-skip-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  fs.writeFileSync(path.join(root, 'sources', 'b.md'), '# BM25\n\nBM25 使用词频计算相关性。\n', 'utf8')

  const firstCounter = { calls: 0 }
  const first = await ingestSource(wiki, 'sources/b.md', {
    llm: oneClaimLlm(firstCounter), provider: 'p', model: 'm', resume: false, cache: false,
  })
  assert.equal(first.status, 'ok')
  assert.equal(first.claims, 1)

  const secondCounter = { calls: 0 }
  const second = await ingestSource(wiki, 'sources/b.md', {
    llm: oneClaimLlm(secondCounter), provider: 'p', model: 'm', resume: false, cache: false,
  })
  assert.equal(second.status, 'skipped')
  assert.equal(secondCounter.calls, 0)
  assert.equal(second.llmCalls, 0)
})

test('摄入清单：processed / zeroClaimRetry 与 isSourceSettled 同一结论', async (t) => {
  const { root, write } = temporaryVault(t, 'wiki-intake-caliber-')
  const text = '# 甲\n甲 使用 乙。\n'
  write('sources/incoming/a.md', text)
  const hash = sourceIdentity(text).hash
  const src = 'sources/incoming/a.md'

  // 0 条产出 → 可重试徽章（不是「已处理」）
  ledgerAppend(root, LEDGER_OPS.SOURCE_INGESTED, { src, hash, claimsWritten: 0, reusedClaims: 0 })
  let item = listIntakeCandidates(root).candidates.find((c) => c.path === src)
  assert.equal(item.processed, false)
  assert.equal(item.zeroClaimRetry, true)
  assert.equal(item.contentChanged, false)
  assert.equal(isSourceSettled(ledgerSourceIndexSync(root).get(src), hash), item.processed)

  // 复用旧断言 → 已处理
  ledgerAppend(root, LEDGER_OPS.SOURCE_INGESTED, { src, hash, claimsWritten: 0, reusedClaims: 2 })
  item = listIntakeCandidates(root).candidates.find((c) => c.path === src)
  assert.equal(item.processed, true)
  assert.equal(item.zeroClaimRetry, false)
  assert.equal(item.lastClaims, 2)
  assert.equal(isSourceSettled(ledgerSourceIndexSync(root).get(src), hash), item.processed)

  // 内容改动 → contentChanged，可在「允许重摄」之外正常勾选
  write('sources/incoming/a.md', '# 甲\n甲 使用 丙。\n')
  item = listIntakeCandidates(root).candidates.find((c) => c.path === src)
  assert.equal(item.processed, false)
  assert.equal(item.contentChanged, true)
  assert.equal(item.zeroClaimRetry, false)
})

test('syncDirtyNotes：进度回调给出总数、逐篇递增与当前笔记，且不改变串行结果', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-note-progress-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  const dir = path.join(root, 'notes', '【Agent】智能体')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'a.md'), '# Alpha\nAlpha 使用词频。\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'b.md'), '# Beta\nBeta 使用倒排索引。\n', 'utf8')
  const indexed = reconcileNotesIndex(root, null, { notesRoot: path.join(root, 'notes') })
  assert.equal(indexed.notes.length, 2)

  const llm = async ({ phase, chunk }) => {
    if (phase === 'outline') return { outline: '# Alpha\n# Beta' }
    const claims = []
    if (chunk.text.includes('Alpha 使用词频。')) claims.push({ s: 'Alpha', p: 'uses', o: '词频', conf: 0.9, ev: [{ quote: 'Alpha 使用词频。' }] })
    if (chunk.text.includes('Beta 使用倒排索引。')) claims.push({ s: 'Beta', p: 'uses', o: '倒排索引', conf: 0.9, ev: [{ quote: 'Beta 使用倒排索引。' }] })
    return { claims }
  }
  const events = []
  const results = await syncDirtyNotes(wiki, {
    llm, model: 'fake', provider: 'fake', actor: 'test:progress',
    onProgress: (patch) => events.push(patch),
  })

  assert.equal(results.length, 2)
  assert.ok(results.every((item) => item.status === 'ok'))
  assert.equal(events[0].total, 2)
  assert.equal(events[0].done, 0)
  const doneValues = events.map((event) => event.done)
  assert.equal(Math.max(...doneValues), 2, '完成数必须走到总数')
  assert.ok(events.some((event) => event.current && event.current.endsWith('a.md')))
  assert.ok(events.some((event) => event.current && event.current.endsWith('b.md')))
  assert.ok(events.every((event) => event.total === 2))
})
