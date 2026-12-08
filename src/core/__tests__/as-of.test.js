// as-of 历史重建与两时点 diff 测试。
// 夹具全部用 os.tmpdir() 临时 vault，测试结束即清理；不依赖任何本机绝对路径。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  reconstructClaimsAt,
  asOfVault,
  diffClaimSets,
  buildDiff,
  DIFF_CATEGORIES,
} from '../as-of.js'
import { openVault } from '../lib.js'
import { createClaim } from '../claim.js'
import { appendJsonl, claimShardPath } from '../store.js'
import { recordChangeset } from '../changesets.js'

// 确定性时间线：T1 断言 → T3 取代 → T4 复验/驳倒/内容更新 → T5 退休。
const T1 = '2026-01-01T00:00:00.000Z'
const T2 = '2026-02-01T00:00:00.000Z'
const T3 = '2026-03-01T00:00:00.000Z'
const T4 = '2026-04-01T00:00:00.000Z'
const T5 = '2026-05-01T00:00:00.000Z'
const P0 = '2025-12-31T00:00:00.000Z'
const P1 = '2026-01-15T00:00:00.000Z'
const P2 = '2026-02-15T00:00:00.000Z'
const P3 = '2026-03-15T00:00:00.000Z'
const P4 = '2026-04-15T00:00:00.000Z'
const P5 = '2026-05-15T00:00:00.000Z'

function fixture(t, prefix = 'wiki-asof-') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  fs.writeFileSync(path.join(root, '.wiki/entities.jsonl'), [
    { id: 'ent_a', type: 'Concept', canonical: '甲', created: '2026-01-01' },
    { id: 'ent_b', type: 'Concept', canonical: '乙', created: '2026-01-01' },
  ].map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8')
  return wiki
}

/** 用 createClaim 生成合法断言记录（与真实写入形状一致，含归一化时间字段）。 */
function claim(id, assertedAt, patch = {}) {
  return createClaim({
    id,
    s: 'ent_a',
    p: 'uses',
    o: '旧值',
    ev: [{ src: 'source.md', hash: 'h1' }],
    conf: 0.7,
    t: { asserted_at: assertedAt },
    ...patch,
  })
}

/** 按 markSuperseded/markVerified/markRetired 的形状追加「状态变更」记录。 */
function statusRecord(prev, assertedAt, patch = {}) {
  return { ...prev, ...patch, t: { ...prev.t, asserted_at: assertedAt, ...(patch.t ?? {}) } }
}

/** 把同一 id 的多条历史按追加顺序写进其原始分片。 */
function appendHistory(wiki, records) {
  const shard = claimShardPath(wiki.vaultRoot, records[0].id, records[0].t.asserted_at)
  for (const rec of records) appendJsonl(shard, rec)
}

/** 「断言→取代→复验→退休」链的原始记录（不落盘，供纯函数测试）。 */
function chainRecords() {
  const old1 = claim('clm_old', T1)
  const old2 = statusRecord(old1, T3, { status: 'superseded', superseded_by: 'clm_new' })
  const new1 = claim('clm_new', T3, { o: '新值', conf: 0.9, supersedes: ['clm_old'] })
  const new2 = statusRecord(new1, T4, { t: { last_verified_at: T4 }, verify_note: '人工复核' })
  // 与 markRetired 一致：只改 status 与 asserted_at，不写 retired_at。
  const new3 = statusRecord(new2, T5, { status: 'retired', retired_reason: '证据失效' })
  return [old1, old2, new1, new2, new3]
}

/** 完整历史链 vault：取代链 + 驳倒 + 内容变更 + valid 区间样本。 */
function historyVault(t) {
  const wiki = fixture(t)
  const [old1, old2, new1, new2, new3] = chainRecords()
  const ref1 = claim('clm_refuted', T2, { o: '丙命题' })
  const ref2 = statusRecord(ref1, T4, { status: 'refuted' })
  const con1 = claim('clm_content', T2, { o: '甲', conf: 0.5 })
  const con2 = statusRecord(con1, T4, { o: '乙', conf: 0.8, q: { lang: 'zh' }, t: { last_verified_at: T4 } })
  const val1 = claim('clm_valid', T1, {
    o: '季节命题',
    t: { asserted_at: T1, valid_from: '2026-02-01', valid_to: '2026-03-31' },
  })
  appendHistory(wiki, [old1, old2])
  appendHistory(wiki, [new1, new2, new3])
  appendHistory(wiki, [ref1, ref2])
  appendHistory(wiki, [con1, con2])
  appendHistory(wiki, [val1])
  return wiki
}

test('reconstructClaimsAt belief：每 id 取当时最新记录，退休记录立即生效', () => {
  const records = chainRecords()
  assert.deepEqual(reconstructClaimsAt(records, P0), [])
  const p1 = reconstructClaimsAt(records, P1)
  assert.deepEqual(p1.map((c) => c.id), ['clm_old'])
  assert.equal(p1[0].status, 'asserted')
  const p3 = reconstructClaimsAt(records, P3)
  // 输出按 id 字典序：clm_new 排在 clm_old 之前。
  assert.deepEqual(p3.map((c) => c.id), ['clm_new', 'clm_old'])
  assert.equal(p3[0].status, 'asserted')
  assert.equal(p3[1].status, 'superseded')
  assert.equal(p3[1].superseded_by, 'clm_new')
  const p4 = reconstructClaimsAt(records, P4)
  assert.equal(p4.find((c) => c.id === 'clm_new').t.last_verified_at, T4)
  const p5 = reconstructClaimsAt(records, P5)
  // clm_new 的退休记录没有 retired_at，仍必须被排除。
  assert.deepEqual(p5.map((c) => c.id), ['clm_old'])
  // 输出经过归一化，且不修改输入记录。
  const raw = [{ id: 'clm_raw', s: 'ent_a', p: 'uses', o: 'x', t: { asserted_at: T1 } }]
  const out = reconstructClaimsAt(raw, P1)
  assert.equal(out[0].t.valid_from, null)
  assert.equal(out[0].t.retired_at, null)
  assert.equal(raw[0].t.valid_from, undefined)
})

test('reconstructClaimsAt：同时间戳后追加者胜出，无法定位的记录跳过', () => {
  const first = claim('clm_tie', T3, { o: '先写' })
  const later = statusRecord(first, T3, { o: '后写' })
  const orphan = { id: 'clm_no_time', s: 'ent_a', p: 'uses', o: 'x', t: {} }
  const out = reconstructClaimsAt([first, later, orphan, null], P4)
  assert.deepEqual(out.map((c) => c.id), ['clm_tie'])
  assert.equal(out[0].o, '后写')
})

test('reconstructClaimsAt：显式 retired_at 边界与非法输入抛错', () => {
  const rec = claim('clm_r', T1, { t: { asserted_at: T1, retired_at: T3 } })
  assert.deepEqual(reconstructClaimsAt([rec], P1).map((c) => c.id), ['clm_r'])
  assert.deepEqual(reconstructClaimsAt([rec], P2).map((c) => c.id), ['clm_r'])
  // retired_at <= at 起不再相信（与 time.js believedAt 一致）。
  assert.deepEqual(reconstructClaimsAt([rec], T3), [])
  assert.throws(() => reconstructClaimsAt([rec], 'not-a-time'), TypeError)
  assert.throws(() => reconstructClaimsAt([rec], P1, { mode: 'guess' }), TypeError)
  assert.throws(() => reconstructClaimsAt(null, P1), TypeError)
  // 'now' 与 Date/毫秒数同样可接受。
  assert.ok(Array.isArray(reconstructClaimsAt([rec], 'now')))
  assert.ok(Array.isArray(reconstructClaimsAt([rec], new Date())))
  assert.ok(Array.isArray(reconstructClaimsAt([rec], Date.now())))
})

test('reconstructClaimsAt valid：闭区间复用 time.js，不过滤退休', () => {
  const val = claim('clm_valid', T1, {
    t: { asserted_at: T1, valid_from: '2026-02-01', valid_to: '2026-03-31' },
  })
  const all = [...chainRecords(), val]
  // valid_from 之前：世界尚未生效。
  assert.deepEqual(reconstructClaimsAt(all, P1, { mode: 'valid' }).map((c) => c.id), ['clm_old'])
  assert.ok(reconstructClaimsAt(all, P2, { mode: 'valid' }).some((c) => c.id === 'clm_valid'))
  // valid_to 当天仍有效（闭区间）。
  assert.ok(reconstructClaimsAt(all, '2026-03-31T00:00:00.000Z', { mode: 'valid' }).some((c) => c.id === 'clm_valid'))
  assert.ok(!reconstructClaimsAt(all, '2026-04-01T00:00:00.000Z', { mode: 'valid' }).some((c) => c.id === 'clm_valid'))
  // valid 模式只看有效区间：退休记录（无 valid 边界）仍可见。
  assert.ok(reconstructClaimsAt(all, P5, { mode: 'valid' }).some((c) => c.id === 'clm_new'))
})

test('asOfVault：直读 JSONL 全量历史，而非 allClaims 的最新视图', async (t) => {
  const wiki = historyVault(t)
  const latest = await wiki.allClaims()
  // 最新视图里 clm_new 已退休；历史重建必须能回到它 asserted 的时点。
  assert.equal(latest.find((c) => c.id === 'clm_new').status, 'retired')
  const p3 = await asOfVault(wiki, P3)
  assert.deepEqual(p3.map((c) => c.id), ['clm_content', 'clm_new', 'clm_old', 'clm_refuted', 'clm_valid'])
  assert.equal(p3.find((c) => c.id === 'clm_new').status, 'asserted')
  assert.equal(p3.find((c) => c.id === 'clm_old').status, 'superseded')
  const p5 = await asOfVault(wiki, P5)
  assert.deepEqual(p5.map((c) => c.id), ['clm_content', 'clm_old', 'clm_refuted', 'clm_valid'])
  // 直接传库根路径与传 Wiki 实例等价。
  assert.deepEqual(await asOfVault(wiki.vaultRoot, P3), p3)
  await assert.rejects(() => asOfVault(null, P3), TypeError)
  await assert.rejects(() => asOfVault(wiki, 'bad-time'), TypeError)
  await assert.rejects(() => asOfVault(wiki, P3, { mode: 'guess' }), TypeError)
})

test('diffClaimSets：added/superseded/verified/refuted/retired/contentChanged 分类', async (t) => {
  const wiki = historyVault(t)
  const d1 = diffClaimSets(await asOfVault(wiki, P2), await asOfVault(wiki, P3))
  assert.deepEqual(d1.added.map((e) => e.id), ['clm_new'])
  assert.deepEqual(d1.superseded.map((e) => [e.oldId, e.newId]), [['clm_old', 'clm_new']])
  assert.equal(d1.retired.length + d1.refuted.length + d1.verified.length + d1.statusChanged.length + d1.contentChanged.length, 0)

  const d2 = diffClaimSets(await asOfVault(wiki, P3), await asOfVault(wiki, P4))
  assert.deepEqual(d2.verified.map((e) => e.id), ['clm_content', 'clm_new'])
  assert.deepEqual(d2.refuted.map((e) => e.id), ['clm_refuted'])
  assert.deepEqual(d2.contentChanged.map((e) => e.id), ['clm_content'])
  assert.deepEqual(d2.contentChanged[0].fields, ['o', 'q', 'conf'])
  assert.equal(d2.added.length + d2.retired.length + d2.superseded.length + d2.statusChanged.length, 0)

  const d3 = diffClaimSets(await asOfVault(wiki, P4), await asOfVault(wiki, P5))
  assert.deepEqual(d3.retired.map((e) => e.id), ['clm_new'])
  assert.equal(d3.added.length + d3.refuted.length + d3.superseded.length + d3.verified.length + d3.statusChanged.length + d3.contentChanged.length, 0)

  // 每条都带 id 与非空中文摘要。
  for (const d of [d1, d2, d3]) {
    for (const key of DIFF_CATEGORIES) {
      for (const entry of d[key]) {
        assert.equal(typeof entry.id, 'string')
        assert.equal(typeof entry.summary, 'string')
        assert.ok(entry.summary.length > 0)
      }
    }
  }
})

test('diffClaimSets：statusChanged、空 diff 与对象键顺序无关', () => {
  const a = claim('clm_s', T1, { status: 'contested' })
  const b = statusRecord(a, T3, { status: 'asserted' })
  const d = diffClaimSets([a], [b])
  assert.deepEqual(d.statusChanged.map((e) => [e.id, e.fromStatus, e.toStatus]), [['clm_s', 'contested', 'asserted']])
  // 空区间：全部分类为零。
  const empty = diffClaimSets([a], [a])
  for (const key of DIFF_CATEGORIES) assert.deepEqual(empty[key], [])
  assert.deepEqual(diffClaimSets([], []), Object.fromEntries(DIFF_CATEGORIES.map((k) => [k, []])))
  // o/q 深比较与键顺序无关。
  const o1 = claim('clm_o', T1, { o: { a: 1, b: 2 }, q: { x: 1, y: 2 } })
  const o2 = statusRecord(o1, T3, { o: { b: 2, a: 1 }, q: { y: 2, x: 1 } })
  assert.deepEqual(diffClaimSets([o1], [o2]).contentChanged, [])
  assert.throws(() => diffClaimSets(null, []), TypeError)
  assert.throws(() => diffClaimSets([], null), TypeError)
})

test('buildDiff：两时点重建、计数与 (from,to] 事件摘要', async (t) => {
  const wiki = historyVault(t)
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const cs1 = recordChangeset(wiki.vaultRoot, {
    actor: 'agent:test', intent: '新增断言', status: 'applied',
    claimOps: [{ op: 'assert', claim: 'clm_new' }],
  })
  await sleep(5)
  const cs2 = recordChangeset(wiki.vaultRoot, {
    actor: 'human:review', intent: '复核与复验', status: 'applied',
    claimOps: [{ op: 'verify', targetId: 'clm_new' }, { op: 'retract', targetId: 'clm_old' }],
  })
  await sleep(5)
  const cs3 = recordChangeset(wiki.vaultRoot, {
    actor: 'agent:note', intent: '笔记变更', status: 'applied', claimOps: [],
  })

  // 纯历史区间：重建正确，但没有事件落入。
  const past = await buildDiff(wiki, { from: P4, to: P5 })
  assert.equal(past.mode, 'belief')
  assert.equal(past.fromCount, 5)
  assert.equal(past.toCount, 4)
  assert.deepEqual(past.diff.retired.map((e) => e.id), ['clm_new'])
  assert.equal(past.counts.retired, 1)
  assert.equal(past.counts.total, 1)
  assert.equal(past.events.count, 0)

  // to 缺省 = now：三条事件全部命中，只带摘要字段。
  const now = await buildDiff(wiki, { from: P4 })
  assert.equal(now.events.count, 3)
  assert.equal(now.events.claimOpsTotal, 3)
  assert.deepEqual(now.events.items.map((e) => e.seq), [cs1.seq, cs2.seq, cs3.seq])
  assert.deepEqual(now.events.items.map((e) => e.intent), ['新增断言', '复核与复验', '笔记变更'])
  assert.deepEqual(now.events.items.map((e) => e.actor), ['agent:test', 'human:review', 'agent:note'])
  assert.deepEqual(now.events.items.map((e) => e.claimOps), [1, 2, 0])
  assert.ok(Date.parse(now.to) >= Date.parse(cs3.created_at))
  assert.deepEqual(now.diff.retired.map((e) => e.id), ['clm_new'])

  // 半开区间边界：恰在 from 的事件不计入。
  const boundary = await buildDiff(wiki, { from: cs1.created_at, to: 'now' })
  assert.deepEqual(boundary.events.items.map((e) => e.seq), [cs2.seq, cs3.seq])

  // 空区间：diff 与事件全零。
  const zero = await buildDiff(wiki, { from: 'now', to: 'now' })
  assert.equal(zero.counts.total, 0)
  assert.equal(zero.events.count, 0)

  // 非法时间/模式抛错。
  await assert.rejects(() => buildDiff(wiki, {}), TypeError)
  await assert.rejects(() => buildDiff(wiki, { from: 'yesterday' }), TypeError)
  await assert.rejects(() => buildDiff(wiki, { from: P1, to: 'tomorrow' }), TypeError)
  await assert.rejects(() => buildDiff(wiki, { from: P1, mode: 'guess' }), TypeError)
})

test('真实 markVerified/markRetired 管道：历史重建与 diff 集成', async (t) => {
  const wiki = fixture(t)
  appendHistory(wiki, [claim('clm_live', T1)])
  const verified = await wiki.markVerified('clm_live', '复验备注')
  const retired = await wiki.markRetired('clm_live', '撤回落备注')
  const nowV = Date.parse(verified.t.asserted_at)
  const nowR = Date.parse(retired.t.asserted_at)
  assert.ok(nowR >= nowV)

  // 复验之前：仍是原始记录。
  const beforeAt = new Date(nowV - 3600_000)
  const before = await asOfVault(wiki, beforeAt)
  assert.deepEqual(before.map((c) => c.id), ['clm_live'])
  assert.equal(before[0].t.last_verified_at, T1)
  // 退休之后：不再相信。
  assert.deepEqual(await asOfVault(wiki, new Date(nowR + 1000)), [])
  // 复验与退休之间（两步不同毫秒时才可区分）。
  if (nowR > nowV) {
    const mid = await asOfVault(wiki, new Date((nowV + nowR) / 2))
    assert.deepEqual(mid.map((c) => c.id), ['clm_live'])
    assert.equal(mid[0].t.last_verified_at, verified.t.last_verified_at)
  }
  const result = await buildDiff(wiki, { from: beforeAt, to: 'now' })
  assert.deepEqual(result.diff.retired.map((e) => e.id), ['clm_live'])
  // verify 与 retract 各记一条 changeset。
  assert.ok(result.events.count >= 2)
  assert.ok(result.events.claimOpsTotal >= 2)
})

test('空库：重建与 diff 全零', async (t) => {
  const wiki = fixture(t)
  assert.deepEqual(await asOfVault(wiki, P3), [])
  const d = await buildDiff(wiki, { from: P1, to: P5 })
  assert.equal(d.fromCount, 0)
  assert.equal(d.toCount, 0)
  assert.equal(d.counts.total, 0)
  assert.equal(d.events.count, 0)
})