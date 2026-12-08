// 轻量副本演练：Studio 两个 bug 的复现与验收。
// 1）同步进度条（Host 记进度 + Studio 轮询的面板标记）是否就位；
// 2）摄入清单与摄入跳过是否同一口径——「清单里能选、一摄就跳过」必须消失。
// 真实库只读：候选扫描只读 notes/.wiki，真正会写盘的摄入全部落在临时副本。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

import { listIntakeCandidates } from '../src/core/intake-candidates.js'
import { ledgerSourceIndexSync, sourceStatus, isSourceSettled, LEDGER_OPS } from '../src/core/ingest-ledger.js'
import { ingestSource } from '../src/core/ingest-pipeline.js'
import { openVault } from '../src/core/lib.js'
import { sourceIdentity } from '../src/core/content-hash.js'
import { renderStudioPage } from '../src/host/studio-page.js'

const SOURCE_VAULT = process.env.WIKI_REAL_VAULT ?? 'D:/桌面/test111'

let passed = 0
const failures = []
async function check(label, fn) {
  try {
    const detail = await fn()
    passed++
    console.log(`✔ ${label}${detail ? ` — ${detail}` : ''}`)
  } catch (error) {
    failures.push({ label, error })
    console.log(`✘ ${label} — ${error.message}`)
  }
}

function copyDir(from, to) {
  fs.cpSync(from, to, { recursive: true })
}

// 直接读原始台账（append-only），按「修复前」的两套口径各自聚合，
// 这样才能如实复现旧行为；修复后的口径才走 ledgerSourceIndexSync。
function readRawLedger(root) {
  const file = path.join(root, '.wiki', 'ingest-ledger.jsonl')
  const map = new Map()
  if (!fs.existsSync(file)) return map
  for (const line of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line.trim()) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    if (!rec?.src) continue
    const prev = map.get(rec.src) ?? { src: rec.src, lastOp: null, lastHash: null, claimsWritten: null, linkedCount: 0 }
    if (rec.op === LEDGER_OPS.CLAIM_LINKED) prev.linkedCount += 1
    prev.lastOp = rec.op
    if (rec.hash) prev.lastHash = rec.hash
    if (rec.op === LEDGER_OPS.SOURCE_INGESTED) prev.claimsWritten = rec.claimsWritten ?? 0
    map.set(rec.src, prev)
  }
  return map
}

function oldListSaysProcessed(rec, currentHash) {
  // 修复前清单口径：只看「本次新写入」条数，不看复用的断言
  return Boolean(rec) && rec.lastOp === LEDGER_OPS.SOURCE_INGESTED && (rec.claimsWritten ?? 0) > 0 && rec.lastHash === currentHash
}
function oldIngestWouldSkip(rec, currentHash) {
  // 修复前摄入口径：看历史 claim_linked 累计
  return Boolean(rec) && rec.lastOp === LEDGER_OPS.SOURCE_INGESTED && (rec.linkedCount ?? 0) > 0 && rec.lastHash === currentHash
}

const rehearsalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-bugfix-rehearsal-'))
process.on('exit', () => { try { fs.rmSync(rehearsalRoot, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ } })

const copyRoot = path.join(rehearsalRoot, 'vault')
fs.mkdirSync(copyRoot, { recursive: true })
copyDir(path.join(SOURCE_VAULT, '.wiki'), path.join(copyRoot, '.wiki'))
if (fs.existsSync(path.join(SOURCE_VAULT, 'notes'))) copyDir(path.join(SOURCE_VAULT, 'notes'), path.join(copyRoot, 'notes'))
if (fs.existsSync(path.join(SOURCE_VAULT, 'sources'))) copyDir(path.join(SOURCE_VAULT, 'sources'), path.join(copyRoot, 'sources'))

const ledger = ledgerSourceIndexSync(copyRoot)
const rawLedger = readRawLedger(copyRoot)
const intake = listIntakeCandidates(copyRoot)
const candidates = new Map(intake.candidates.map((item) => [item.path, item]))

// 找出「修复前两张嘴说法不同」的笔记：清单说未处理，摄入却会跳过
const mismatched = []
for (const [src, raw] of rawLedger) {
  if (!src.startsWith('notes/')) continue
  const abs = path.join(copyRoot, ...src.split('/'))
  if (!fs.existsSync(abs)) continue
  const hash = sourceIdentity(fs.readFileSync(abs, 'utf8')).hash
  if (!oldListSaysProcessed(raw, hash) && oldIngestWouldSkip(raw, hash)) mismatched.push({ src, raw, hash })
}

await check('副本台账里复现「清单未处理但摄入会跳过」的笔记', () => `${mismatched.length} 篇`)
await check('这些笔记在修复后的清单里带「上次 0 条，可重试」标记', () => {
  assert.ok(mismatched.length > 0, '副本里应能找到至少一篇')
  for (const item of mismatched) {
    const candidate = candidates.get(item.src)
    assert.ok(candidate, `候选缺失：${item.src}`)
    assert.equal(candidate.processed, false, `${item.src} 不应判为已处理`)
    assert.equal(candidate.zeroClaimRetry, true, `${item.src} 应带可重试标记`)
    assert.equal(isSourceSettled(ledger.get(item.src), item.hash), false, `${item.src} 口径应一致`)
  }
  return 'processed=false / zeroClaimRetry=true 全部一致'
})

const hasProduced = []
for (const [src, rec] of ledger) {
  if (!src.startsWith('notes/')) continue
  const abs = path.join(copyRoot, ...src.split('/'))
  if (!fs.existsSync(abs)) continue
  const hash = sourceIdentity(fs.readFileSync(abs, 'utf8')).hash
  if (isSourceSettled(rec, hash)) hasProduced.push({ src, rec, hash })
}
await check('上次确有产出的笔记判为已处理（清单与跳过同口径）', () => {
  for (const item of hasProduced) {
    assert.equal(candidates.get(item.src).processed, true, `${item.src} 应判已处理`)
  }
  return `${hasProduced.length} 篇`
})

function fakeLlm(counter) {
  return async ({ phase }) => {
    counter.calls += 1
    if (phase === 'outline') return { outline: '# 演练' }
    return { claims: [] }
  }
}

const wiki = openVault(copyRoot, { autoInit: true })

await check('对「上次 0 条」的笔记摄入：不再返回 skipped，且真的调用模型', async () => {
  const target = mismatched[0]
  assert.ok(target, '需要一篇样本')
  const counter = { calls: 0 }
  const result = await ingestSource(wiki, target.src, {
    llm: fakeLlm(counter), provider: 'rehearsal', model: 'rehearsal', resume: false, cache: false,
  })
  assert.notEqual(result.status, 'skipped', '修复后不应跳过')
  assert.ok(counter.calls > 0, '必须真正调用模型')
  return `${target.src} → status=${result.status}，模型调用 ${counter.calls} 次`
})

await check('对「上次有产出」的笔记摄入：仍然 skipped，0 次模型调用', async () => {
  const target = hasProduced[0]
  assert.ok(target, '需要一篇已处理样本')
  const counter = { calls: 0 }
  const result = await ingestSource(wiki, target.src, {
    llm: fakeLlm(counter), provider: 'rehearsal', model: 'rehearsal', resume: false, cache: false,
  })
  assert.equal(result.status, 'skipped')
  assert.equal(counter.calls, 0)
  return `${target.src} → skipped`
})

await check('同一台账的同步索引与异步查询逐篇给出同一结论', async () => {
  const sample = [...mismatched.slice(0, 5), ...hasProduced.slice(0, 5)]
  for (const item of sample) {
    const asyncStatus = await sourceStatus(copyRoot, item.src)
    const syncStatus = ledger.get(item.src)
    assert.equal(asyncStatus.lastClaims, syncStatus.lastClaims, `${item.src} lastClaims`)
    assert.equal(asyncStatus.lastStateOp, syncStatus.lastStateOp, `${item.src} lastStateOp`)
    assert.equal(isSourceSettled(asyncStatus, item.hash), isSourceSettled(syncStatus, item.hash), `${item.src} settled`)
  }
  return `${sample.length} 篇抽样一致`
})

await check('Studio 页面包含进度条与「上次 0 条，可重试」的全部标记', () => {
  const html = renderStudioPage()
  for (const marker of ['id="sync-progress"', 'id="sync-bar-fill"', 'id="sync-meta"', 'id="sync-hint"', "'noteSyncStatus'", '上次 0 条，可重试', '0 篇待同步（watcher 已对齐，无需操作）']) {
    assert.ok(html.includes(marker), `缺少标记：${marker}`)
  }
  return '6 个标记齐全'
})

console.log(`\n演练结果：${passed} 项通过，${failures.length} 项失败`)
if (failures.length) {
  for (const failure of failures) console.error(failure.error?.stack ?? failure.error)
  process.exitCode = 1
}
