// 新鲜度与复验模块测试：默认周期、本体优先、policy 覆盖、追加式复验、
// 证据去重、changeset 落盘、stale 盘点与错误路径。
// 夹具一律用 os.tmpdir() 临时 vault，测试结束即清理，不写死本机绝对路径。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { FRESHNESS_DEFAULTS, computeVerifyAfter, verifyClaim, listStaleClaims } from '../freshness.js'
import { deriveFreshness } from '../time.js'
import { openVault } from '../lib.js'
import { listChangesets, readChangeEvents, readVersionState } from '../changesets.js'
import { claimsVersionHash } from '../version-state.js'

const NOW = '2026-12-01T00:00:00.000Z'
const DAY_MS = 24 * 60 * 60 * 1000
/** 以固定 NOW 为基准的期望到期时间（独立于被测实现计算）。 */
const afterDays = (days) => new Date(Date.parse(NOW) + days * DAY_MS).toISOString()

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-freshness-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  return { root, wiki }
}

/** 与 time-model.test.js 同风格的裸断言记录（直接落 JSONL，不走 assert 闸门）。 */
function rawClaim(id, patch = {}) {
  return {
    id,
    s: 'ent_a', p: 'uses', o: 'ent_b', q: null,
    ev: [{ src: 'sources/aaaa/note.md', hash: 'sha256:a1' }],
    t: { asserted_at: '2026-01-01T00:00:00.000Z' },
    conf: 0.8, status: 'asserted', supersedes: [], superseded_by: null,
    derived: null, pages: [],
    ...patch,
  }
}

/** 把若干记录写进指定年/月分片，返回分片文件路径。 */
function seedShard(root, yearMonth, claims) {
  const dir = path.join(root, '.wiki', 'claims', ...yearMonth.split('/'))
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, 'claims.jsonl')
  fs.writeFileSync(file, claims.map((c) => JSON.stringify(c)).join('\n') + '\n', 'utf8')
  return file
}

function readLines(file) {
  return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).map((line) => JSON.parse(line))
}

test('FRESHNESS_DEFAULTS 三类天数：note 180 / literature 730 / reflection 90', () => {
  assert.deepEqual(FRESHNESS_DEFAULTS, { note: 180, literature: 730, reflection: 90 })
  assert.ok(Object.isFrozen(FRESHNESS_DEFAULTS))
  for (const [sourceClass, days] of Object.entries(FRESHNESS_DEFAULTS)) {
    const claim = rawClaim('clm_x', { source_class: sourceClass })
    assert.equal(computeVerifyAfter(claim, { now: NOW }), afterDays(days), sourceClass)
  }
  // 缺省 source_class 归一化为 note
  assert.equal(computeVerifyAfter(rawClaim('clm_y'), { now: NOW }), afterDays(180))
})

test('本体 freshness 声明优先于 policy：never / on_source_change / duration', () => {
  const claim = rawClaim('clm_o', { source_class: 'literature' })
  const policy = { literature: 1 }
  const ont = (freshness) => ({ properties: { uses: { freshness } } })
  assert.equal(computeVerifyAfter(claim, { policy, ontology: ont({ mode: 'never' }), now: NOW }), null)
  assert.equal(computeVerifyAfter(claim, { policy, ontology: ont({ mode: 'on_source_change' }), now: NOW }), null)
  assert.equal(computeVerifyAfter(claim, { policy, ontology: ont({ mode: 'duration', days: 30 }), now: NOW }), afterDays(30))
  // 未声明 freshness 的谓词不受影响，仍走 policy
  assert.equal(
    computeVerifyAfter({ ...claim, p: 'related_to' }, { policy, ontology: ont({ mode: 'never' }), now: NOW }),
    afterDays(1),
  )
})

test('policy 覆盖默认天数；null 表示不定期复验', () => {
  const claim = rawClaim('clm_p')
  assert.equal(computeVerifyAfter(claim, { policy: { note: 7 }, now: NOW }), afterDays(7))
  assert.equal(computeVerifyAfter(claim, { policy: { note: null }, now: NOW }), null)
})

test('非法时间或非法 freshness 声明抛错', () => {
  const claim = rawClaim('clm_bad')
  assert.throws(() => computeVerifyAfter(claim, { now: 'not-a-date' }), /now/)
  assert.throws(
    () => computeVerifyAfter(claim, { now: NOW, ontology: { properties: { uses: { freshness: { mode: 'duration' } } } } }),
    /days/,
  )
  assert.throws(
    () => computeVerifyAfter(claim, { now: NOW, ontology: { properties: { uses: { freshness: { mode: 'weekly' } } } } }),
    /freshness\.mode/,
  )
  assert.throws(() => computeVerifyAfter(claim, { now: NOW, policy: { note: -3 } }), /正数或 null/)
})

test('verifyClaim 追加不改内容、证据去重、changeset 落盘', async (t) => {
  const { root, wiki } = fixture(t)
  const original = rawClaim('clm_v', {
    q: { lang: 'zh' },
    source_class: 'note',
    ev: [{ src: 'sources/aaaa/note.md', hash: 'sha256:a1', locator: '#L1' }],
    t: {
      asserted_at: '2026-01-01T00:00:00.000Z',
      last_verified_at: '2026-01-01T00:00:00.000Z',
      verify_after: '2026-06-01',
    },
  })
  const file = seedShard(root, '2026/01', [original])
  const updated = await verifyClaim(wiki, 'clm_v', {
    evidence: [
      { src: 'sources/aaaa/note.md', hash: 'sha256:a1', locator: '#L1' }, // 与旧证据完全重复 → 跳过
      { src: 'sources/aaaa/note.md', hash: 'sha256:a1', locator: '#L9' }, // 同源不同 locator → 追加
      { src: 'sources/bbbb/paper.md', hash: 'sha256:b2' },                // 新源 → 追加
      { src: 'sources/bbbb/paper.md', hash: 'sha256:b2' },                // 新证据内部重复 → 只留一条
    ],
    note: '复核通过',
    now: NOW,
  })

  // 内容字段一律不动（freshness 不是第六种 status）
  for (const field of ['id', 's', 'p', 'o', 'q', 'status', 'conf']) {
    assert.deepEqual(updated[field], original[field], `${field} 不得被复验改动`)
  }
  assert.equal(updated.ev.length, 3)
  assert.equal(updated.t.last_verified_at, NOW)
  assert.equal(updated.t.verify_after, afterDays(180))
  assert.equal(updated.verify_note, '复核通过')

  // 历史行原样保留，新行追加在同分片
  const lines = readLines(file)
  assert.equal(lines.length, 2)
  assert.deepEqual(lines[0], original, '旧记录绝不被改写')
  assert.deepEqual(lines[1], updated)

  // allClaims 口径能看到最新记录
  const all = await wiki.allClaims()
  assert.equal(all.length, 1)
  assert.equal(all[0].t.last_verified_at, NOW)

  // changeset / event / state 三件套落盘
  const changesets = listChangesets(root)
  assert.equal(changesets.length, 1)
  const cs = changesets[0]
  assert.equal(cs.actor, 'agent:verify')
  assert.equal(cs.status, 'applied')
  assert.deepEqual(cs.claimOps, [{ op: 'verify', targetId: 'clm_v', reason: '复核通过' }])
  assert.equal(cs.state.claimsHash, claimsVersionHash(all))
  assert.equal(cs.state.ontologyVersion, 1)
  assert.equal(readVersionState(root).seq, 1)
  assert.equal(readChangeEvents(root).length, 1)
})

test('verifyClaim 尊重本体 never 声明：verify_after 置 null', async (t) => {
  const { root, wiki } = fixture(t)
  const ont = wiki.readOntology()
  ont.properties.uses.freshness = { mode: 'never' }
  wiki.writeOntology(ont)
  seedShard(root, '2026/01', [rawClaim('clm_n', {
    t: { asserted_at: '2026-01-01T00:00:00.000Z', verify_after: '2026-06-01' },
  })])
  const updated = await verifyClaim(wiki, 'clm_n', { now: NOW })
  assert.equal(updated.t.verify_after, null)
  assert.equal(updated.t.last_verified_at, NOW)
  assert.equal(deriveFreshness(updated, NOW), 'fresh')
})

test('跨分片按 asserted_at 取最新记录并在该分片追加', async (t) => {
  const { root, wiki } = fixture(t)
  const old = rawClaim('clm_s')
  const newer = rawClaim('clm_s', {
    ev: [
      { src: 'sources/aaaa/note.md', hash: 'sha256:a1' },
      { src: 'sources/bbbb/paper.md', hash: 'sha256:b2' },
    ],
    t: { asserted_at: '2026-06-01T00:00:00.000Z', last_verified_at: '2026-06-01T00:00:00.000Z' },
    verify_note: '上次复验',
  })
  const oldFile = seedShard(root, '2026/01', [old])
  const newFile = seedShard(root, '2026/06', [newer])
  const updated = await verifyClaim(wiki, 'clm_s', {
    evidence: [{ src: 'sources/bbbb/paper.md', hash: 'sha256:b2' }], // 最新记录已含 → 去重
    actor: 'human:review',
    now: NOW,
  })
  assert.equal(updated.ev.length, 2)
  assert.equal(readLines(oldFile).length, 1, '旧分片不被写入')
  assert.equal(readLines(newFile).length, 2)
  assert.equal(listChangesets(root)[0].actor, 'human:review')
})

test('listStaleClaims 只列 active 且 stale，附 verify_after 与逾期天数', () => {
  const claims = [
    rawClaim('clm_stale', {
      t: { asserted_at: '2026-01-01', last_verified_at: '2026-01-01', verify_after: '2026-11-01' },
    }),
    rawClaim('clm_contested', {
      status: 'contested',
      t: { asserted_at: '2026-01-01', last_verified_at: '2026-01-01', verify_after: '2026-11-21' },
    }),
    rawClaim('clm_fresh', {
      t: { asserted_at: '2026-01-01', last_verified_at: '2026-01-01', verify_after: '2027-01-01' },
    }),
    rawClaim('clm_unverified', {
      t: { asserted_at: '2026-01-01', last_verified_at: null },
    }),
    rawClaim('clm_retired', {
      status: 'retired',
      t: { asserted_at: '2026-01-01', last_verified_at: '2026-01-01', verify_after: '2026-11-01' },
    }),
    rawClaim('clm_superseded', {
      status: 'superseded',
      t: { asserted_at: '2026-01-01', last_verified_at: '2026-01-01', verify_after: '2026-11-01' },
    }),
  ]
  const stale = listStaleClaims(claims, { now: NOW })
  // 逾期最久的排前面；retired/superseded/fresh/unverified 一律不入列
  assert.deepEqual(stale.map((s) => s.id), ['clm_stale', 'clm_contested'])
  assert.equal(stale[0].overdue_days, 30)
  assert.equal(stale[0].verify_after, '2026-11-01')
  assert.equal(stale[1].overdue_days, 10)
  assert.equal(stale[0].claim.status, 'asserted')
  assert.deepEqual(listStaleClaims([], { now: NOW }), [])
})

test('verifyClaim 断言不存在时抛错且不留 changeset', async (t) => {
  const { root, wiki } = fixture(t)
  seedShard(root, '2026/01', [rawClaim('clm_other')])
  await assert.rejects(() => verifyClaim(wiki, 'clm_missing', { now: NOW }), /断言不存在/)
  assert.equal(listChangesets(root).length, 0)
})

test('verifyClaim 拒绝缺少 src/hash 的新证据且不写盘', async (t) => {
  const { root, wiki } = fixture(t)
  const file = seedShard(root, '2026/01', [rawClaim('clm_e')])
  await assert.rejects(
    () => verifyClaim(wiki, 'clm_e', { evidence: [{ src: 'sources/x.md' }], now: NOW }),
    /src 与 hash/,
  )
  assert.equal(readLines(file).length, 1)
  assert.equal(listChangesets(root).length, 0)
})
