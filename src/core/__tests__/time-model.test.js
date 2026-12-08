import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  normalizeClaimTime,
  deriveFreshness,
  deriveVisibility,
  asOf,
  believedAt,
  validAt,
} from '../time.js'
import { createClaim } from '../claim.js'
import { renderEntityPage } from '../render.js'
import { lintVault, LINT_KINDS } from '../lint.js'
import { openVault } from '../lib.js'

const NOW = '2026-12-01T00:00:00.000Z'

function claimInput(t = {}) {
  return {
    s: 'ent_a', p: 'uses', o: 'ent_b',
    ev: [{ src: 'source.md', hash: 'h1' }],
    t: { asserted_at: '2026-01-01T00:00:00.000Z', ...t },
    conf: 0.8,
  }
}

function rawClaim(id, patch = {}) {
  return {
    id,
    s: 'ent_a', p: 'uses', o: '甲', q: null,
    ev: [{ src: 'source.md', hash: 'h1' }],
    t: { asserted_at: '2026-01-01T00:00:00.000Z' },
    conf: 0.8, status: 'asserted', supersedes: [], superseded_by: null,
    derived: null, pages: [],
    ...patch,
  }
}

function makeLintVault(claims, files = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-time-lint-'))
  const wiki = openVault(root, { autoInit: true })
  fs.writeFileSync(path.join(root, '.wiki/entities.jsonl'), `${JSON.stringify({
    id: 'ent_a', type: 'Concept', canonical: '甲', created: '2026-01-01',
  })}\n`, 'utf8')
  const claimDir = path.join(root, '.wiki/claims/2026/12')
  fs.mkdirSync(claimDir, { recursive: true })
  fs.writeFileSync(path.join(claimDir, 'claims.jsonl'), `${claims.map((c) => JSON.stringify(c)).join('\n')}\n`, 'utf8')
  const allFiles = { 'source.md': '正确的引文\n第二段内容\n', ...files }
  for (const [rel, content] of Object.entries(allFiles)) {
    const file = path.join(root, rel)
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content), 'utf8')
  }
  return wiki
}

test('旧 effective_* 读取映射并补默认值，不改原对象', () => {
  const old = {
    id: 'clm_old', status: 'asserted',
    t: { effective_from: '2020-01-01', effective_to: '2021-01-01', asserted_at: '2026-01-02T03:04:05.000Z' },
  }
  const normalized = normalizeClaimTime(old)
  assert.equal(normalized.t.valid_from, '2020-01-01')
  assert.equal(normalized.t.valid_to, '2021-01-01')
  assert.equal(normalized.t.last_verified_at, old.t.asserted_at)
  assert.equal(normalized.t.verify_after, null)
  assert.equal(normalized.t.retired_at, null)
  assert.equal(normalized.modality, 'fact')
  assert.equal(normalized.source_class, 'note')
  assert.equal(old.t.valid_from, undefined)
  assert.equal(old.modality, undefined)
})

test('createClaim 同时输出新旧时间字段并支持 v2 元数据', () => {
  const c = createClaim({
    ...claimInput({
      effective_from: '2020-01-01', effective_to: '2021-01-01',
      last_verified_at: '2026-02-01T00:00:00.000Z', verify_after: '2027-01-01', retired_at: null,
    }),
    modality: 'belief', source_class: 'reflection', visibility: 'archived',
  })
  assert.equal(c.t.valid_from, '2020-01-01')
  assert.equal(c.t.valid_to, '2021-01-01')
  assert.equal(c.t.effective_from, c.t.valid_from)
  assert.equal(c.t.effective_to, c.t.valid_to)
  assert.equal(c.t.last_verified_at, '2026-02-01T00:00:00.000Z')
  assert.equal(c.t.verify_after, '2027-01-01')
  assert.equal(c.modality, 'belief')
  assert.equal(c.source_class, 'reflection')
  assert.equal(c.visibility, 'archived')

  const legacyDefault = createClaim(claimInput())
  assert.equal(legacyDefault.t.valid_from, null)
  assert.equal(legacyDefault.t.last_verified_at, legacyDefault.t.asserted_at)
  assert.equal(legacyDefault.modality, 'fact')
  assert.equal(legacyDefault.source_class, 'note')
})

test('claim 时间形状与枚举校验拒绝非法值', () => {
  assert.throws(() => createClaim(claimInput({ valid_from: '2026-02-30' })), /合法 ISO 时间/)
  assert.throws(() => createClaim(claimInput({ valid_from: '2026-02-02', valid_to: '2026-02-01' })), /有效区间/)
  assert.throws(() => createClaim({ ...claimInput(), modality: 'guess' }), /modality/)
  assert.throws(() => createClaim({ ...claimInput(), source_class: 'unknown' }), /source_class/)
})

test('freshness 与 status 分离，visibility 独立推导', () => {
  const stale = normalizeClaimTime({
    status: 'asserted',
    t: { asserted_at: '2026-01-01', last_verified_at: '2026-01-01', verify_after: '2026-11-30' },
  })
  assert.equal(deriveFreshness(stale, NOW), 'stale')
  assert.equal(stale.status, 'asserted', 'stale 不是第六种 status')
  assert.equal(deriveVisibility(stale), 'current')

  const unverified = normalizeClaimTime({ status: 'contested', t: { asserted_at: '2026-01-01', last_verified_at: null } })
  assert.equal(deriveFreshness(unverified, NOW), 'unverified')
  assert.equal(deriveVisibility(unverified), 'current')
  assert.equal(deriveVisibility({ status: 'superseded' }), 'history')
  assert.equal(deriveVisibility({ status: 'retired', visibility: 'archived' }), 'archived')
})

test('believedAt 按记录与退休时间过滤，validAt 按闭区间过滤', () => {
  const claims = [
    rawClaim('clm_a', {
      t: { asserted_at: '2026-01-01', retired_at: '2026-06-01', valid_from: '2020-01-01', valid_to: '2022-12-31' },
    }),
    rawClaim('clm_b', { t: { asserted_at: '2026-03-01', valid_from: null, valid_to: null } }),
  ]
  assert.deepEqual(believedAt(claims, '2026-02-01').map((c) => c.id), ['clm_a'])
  assert.deepEqual(believedAt(claims, '2026-07-01').map((c) => c.id), ['clm_b'])
  assert.deepEqual(validAt(claims, '2021-01-01').map((c) => c.id), ['clm_a', 'clm_b'])
  assert.deepEqual(validAt(claims, '2022-12-31').map((c) => c.id), ['clm_a', 'clm_b'])
  assert.deepEqual(validAt(claims, '2023-01-01').map((c) => c.id), ['clm_b'])
  assert.deepEqual(asOf(claims, '2026-02-01', 'valid').map((c) => c.id), ['clm_b'])
})

test('渲染当前/被引用只含 current，历史断言折叠且锚点保留', () => {
  const entities = {
    ent_a: { id: 'ent_a', canonical: '甲', type: 'Concept', created: '2026-01-01' },
    ent_b: { id: 'ent_b', canonical: '乙', type: 'Concept', created: '2026-01-01' },
  }
  const claims = [
    rawClaim('clm_current', { s: 'ent_a', o: 'ent_b' }),
    rawClaim('clm_incoming', { s: 'ent_b', o: 'ent_a', status: 'contested' }),
    rawClaim('clm_history', {
      s: 'ent_a', o: '旧值', status: 'superseded', source_class: 'literature', modality: 'belief',
      t: { asserted_at: '2025-01-01', effective_from: '2020-01-01', effective_to: '2021-01-01' },
    }),
    rawClaim('clm_incoming_history', { s: 'ent_b', o: 'ent_a', status: 'refuted' }),
  ]
  const page = renderEntityPage(entities.ent_a, claims, entities, { now: NOW })
  const [main, history] = page.split('## 历史与变更')
  assert.ok(main.includes('<!-- claim:clm_current -->'))
  assert.ok(main.includes('<!-- claim:clm_incoming -->'))
  assert.ok(!main.includes('clm_history'))
  assert.ok(!main.includes('clm_incoming_history'))
  assert.ok(history.includes('<details>'))
  assert.ok(history.includes('<!-- claim:clm_history -->'))
  assert.ok(history.includes('<!-- /claim:clm_incoming_history -->'))
  assert.ok(history.includes('_superseded_'))
  assert.ok(history.includes('2020-01-01'))
  assert.ok(history.includes('literature'))
  assert.ok(history.includes('belief'))
})

test('frontmatter updated 取最新知识变更，重渲染只变 rendered_at', () => {
  const entity = { id: 'ent_a', canonical: '甲', type: 'Concept', created: '2025-01-01' }
  const entities = { ent_a: entity }
  const claims = [
    rawClaim('clm_verified', {
      t: { asserted_at: '2026-01-01T00:00:00.000Z', last_verified_at: '2026-02-03T00:00:00.000Z' },
    }),
    rawClaim('clm_retired', {
      status: 'retired',
      t: { asserted_at: '2025-01-01T00:00:00.000Z', retired_at: '2026-03-04T00:00:00.000Z' },
    }),
  ]
  const first = renderEntityPage(entity, claims, entities, { now: '2026-04-01T00:00:00.000Z' })
  const second = renderEntityPage(entity, claims, entities, { now: '2026-05-01T00:00:00.000Z' })
  assert.match(first, /^updated: 2026-03-04$/m)
  assert.match(second, /^updated: 2026-03-04$/m)
  assert.match(first, /^rendered_at: 2026-04-01T00:00:00.000Z$/m)
  assert.match(second, /^rendered_at: 2026-05-01T00:00:00.000Z$/m)
})

test('lint claim_stale 只看 active 当前断言，旧 effective_to 仍报 expired', async () => {
  const wiki = makeLintVault([
    rawClaim('clm_stale', { t: { asserted_at: '2026-01-01', verify_after: '2026-11-30' } }),
    rawClaim('clm_retired', { status: 'retired', t: { asserted_at: '2026-01-01', verify_after: '2026-11-30' } }),
    rawClaim('clm_expired', { t: { asserted_at: '2026-01-01', effective_to: '2026-11-30' } }),
  ])
  const result = await lintVault(wiki, { now: NOW })
  assert.equal(result.counts.claim_stale, 1)
  assert.ok(result.issues.some((i) => i.kind === 'claim_stale' && i.claim === 'clm_stale'))
  assert.equal(result.counts.expired_claim, 1)
  assert.ok(result.issues.some((i) => i.kind === 'expired_claim' && i.claim === 'clm_expired'))
})

test('lint 证据版本只有可判定时才报，源撤回可读取 manifest', async () => {
  const unknown = makeLintVault([rawClaim('clm_unknown', {
    ev: [{ src: 'source.md', source_id: 'src_a', hash: 'h1', version_hash: 'h1' }],
  })])
  const noManifest = await lintVault(unknown, { now: NOW })
  assert.equal(noManifest.counts.evidence_version_stale, undefined)

  const known = makeLintVault([rawClaim('clm_known', {
    ev: [{ src: 'source.md', source_id: 'src_a', hash: 'h1', version_hash: 'h1' }],
  })], {
    'sources/manifest.jsonl': '{"source_id":"src_a","version_hash":"h2"}\n',
  })
  const stale = await lintVault(known, { now: NOW })
  assert.equal(stale.counts.evidence_version_stale, 1)

  const direct = makeLintVault([rawClaim('clm_direct', {
    ev: [{ src: 'source.md', hash: 'h1', current_version_hash: 'h2' }],
  })])
  assert.equal((await lintVault(direct, { now: NOW })).counts.evidence_version_stale, 1)

  const retracted = makeLintVault([rawClaim('clm_retracted', {
    ev: [{ src: 'source.md', source_id: 'src_a', hash: 'h2', version_hash: 'h2' }],
  })], {
    'sources/manifest.jsonl': '{"source_id":"src_a","version_hash":"h2","status":"retracted"}\n',
  })
  assert.equal((await lintVault(retracted, { now: NOW })).counts.evidence_source_retracted, 1)
})

test('lint quote_missing 不与 evidence_source_missing 重复', async () => {
  const quote = makeLintVault([rawClaim('clm_quote', {
    ev: [{ src: 'source.md', hash: 'h1', locator: 'source.md#L1-L1', quote: '不存在的引文' }],
  })])
  const quoteResult = await lintVault(quote, { now: NOW })
  assert.equal(quoteResult.counts.quote_missing, 1)
  assert.equal(quoteResult.counts.evidence_source_missing, undefined)

  const missing = makeLintVault([rawClaim('clm_missing', {
    ev: [{ src: 'missing.md', hash: 'h1', locator: 'missing.md', quote: '不存在的引文' }],
  })])
  const missingResult = await lintVault(missing, { now: NOW })
  assert.equal(missingResult.counts.evidence_source_missing, 1)
  assert.equal(missingResult.counts.quote_missing, undefined)
})

test('lint 通过统一证据解析器定位 sources 嵌套版本', async () => {
  const wiki = makeLintVault([rawClaim('clm_nested', {
    ev: [{ src: 'paper.md', hash: 'h1', locator: 'paper.md#L1-L1', quote: '不存在的引文' }],
  })], {
    'sources/abcdef0123456789/paper.md': '真实内容\n',
  })
  const result = await lintVault(wiki, { now: NOW })
  assert.equal(result.counts.evidence_source_missing, undefined)
  assert.equal(result.counts.quote_missing, 1)
})

test('lint claim_time_overlap 只报同 s/p/q 的重叠异宾语当前 asserted', async () => {
  const overlap = makeLintVault([
    rawClaim('clm_a', { o: '甲', t: { asserted_at: '2026-01-01', valid_from: '2020-01-01', valid_to: '2022-01-01' } }),
    rawClaim('clm_b', { o: '乙', t: { asserted_at: '2026-01-02', valid_from: '2021-01-01', valid_to: '2023-01-01' } }),
    rawClaim('clm_contested', { o: '丙', status: 'contested', t: { asserted_at: '2026-01-03', valid_from: '2021-01-01' } }),
  ])
  const result = await lintVault(overlap, { now: NOW })
  assert.equal(result.counts.claim_time_overlap, 1)
  assert.deepEqual(result.issues.find((i) => i.kind === 'claim_time_overlap').claims, ['clm_a', 'clm_b'])

  const apart = makeLintVault([
    rawClaim('clm_a', { o: '甲', t: { asserted_at: '2026-01-01', valid_from: '2020-01-01', valid_to: '2021-01-01' } }),
    rawClaim('clm_b', { o: '乙', t: { asserted_at: '2026-01-02', valid_from: '2021-01-02', valid_to: '2023-01-01' } }),
  ])
  assert.equal((await lintVault(apart, { now: NOW })).counts.claim_time_overlap, undefined)
})

test('lint supersede_chain_broken 检查前后向缺失，note kind 保留接口', async () => {
  const wiki = makeLintVault([
    rawClaim('clm_new', { supersedes: ['clm_old_missing'] }),
    rawClaim('clm_old', { superseded_by: 'clm_next_missing' }),
  ])
  const result = await lintVault(wiki, { now: NOW })
  assert.equal(result.counts.supersede_chain_broken, 2)
  assert.deepEqual(result.issues.filter((i) => i.kind === 'supersede_chain_broken').map((i) => i.missing).sort(), [
    'clm_next_missing', 'clm_old_missing',
  ])
  assert.equal(LINT_KINDS.NOTE_UNCLASSIFIED, 'note_unclassified')
  assert.equal(LINT_KINDS.NOTE_ROOT_FILE, 'note_root_file')
})
