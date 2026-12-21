import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { getVaultState } from '../vault-state.js'
import { claimsVersionHash } from '../version-state.js'
import { appendJsonl, claimShardPath, readEntities } from '../store.js'
import { getChangeset } from '../changesets.js'

const ev = [{ src: 'sources/s.md', hash: 'h1' }]
const TIME = { asserted_at: '2026-06-01T00:00:00.000Z' }

function tmpVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-state-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  wiki.upsertEntity({ id: 'ent_a', canonical: '甲', type: 'Concept' })
  wiki.upsertEntity({ id: 'ent_b', canonical: '乙', type: 'Concept' })
  return { root, wiki }
}

test('assertMany：共享增量状态、批级 changeset、状态与磁盘一致', async (t) => {
  const { root, wiki } = tmpVault(t)
  const state = getVaultState(root)
  assert.equal(wiki.state(), state)
  assert.equal(openVault(root).state(), state, '同一 vault 的 Wiki 实例共享状态')

  const result = await wiki.assertMany([
    { s: 'ent_a', p: 'related_to', o: 'ent_b', q: { n: 1 }, conf: 0.8, ev, t: TIME },
    { s: 'ent_a', p: 'related_to', o: 'ent_b', q: { n: 2 }, conf: 0.8, ev, t: TIME },
    { s: 'ent_b', p: 'related_to', o: 'ent_a', q: { n: 3 }, conf: 0.8, ev, t: TIME },
  ])
  assert.equal(result.claims.length, 3)
  assert.equal(result.errors.length, 0)
  assert.equal(result.changeset.claimOps.length, 3)
  const chg = getChangeset(root, result.changeset.id)
  assert.equal(chg.claimOps.length, 3)
  assert.equal(chg.state.claimsHash, claimsVersionHash(await wiki.allClaims()))
  assert.ok(result.claims.every((claim) => claim._changeset?.id === chg.id))

  // 索引查询 O(1) 且不触发重读
  assert.equal(state.claimsLoaded, true)
  assert.equal(state.assertedForSP('ent_a', 'related_to').length, 2)
  assert.equal(state.activeDedupFor(result.claims[0]).id, result.claims[0].id)

  // 磁盘重建结果与缓存一致
  const rebuilt = openVault(root)
  assert.equal((await rebuilt.allClaims()).length, 3)
})

test('外部直接写 claim 分片会触发增量状态失效并重新加载', async (t) => {
  const { root, wiki } = tmpVault(t)
  await wiki.assertMany([{ s: 'ent_a', p: 'related_to', o: 'ent_b', q: { n: 1 }, conf: 0.8, ev, t: TIME }])
  assert.equal((await wiki.allClaims()).length, 1)
  const id = 'clm_external_append'
  const shard = claimShardPath(root, id, '2026-06-01T00:00:00.000Z')
  appendJsonl(shard, {
    id, s: 'ent_a', p: 'related_to', o: 'ent_b', q: { n: 99 }, conf: 0.5, ev,
    t: { asserted_at: '2026-06-01T00:00:00.000Z' }, status: 'asserted',
    modality: 'fact', source_class: 'note', supersedes: [], pages: [],
  })
  assert.equal((await openVault(root).allClaims()).length, 2)
})

test('实体更新 append + 同 id 取最新 + canonical 唯一性索引', async (t) => {
  const { root, wiki } = tmpVault(t)
  wiki.upsertEntity({ id: 'ent_a', canonical: '甲改', type: 'Concept' })
  const entities = readEntities(root)
  assert.equal(entities.filter((e) => e.id === 'ent_a').length, 1)
  assert.equal(entities.find((e) => e.id === 'ent_a').canonical, '甲改')
  assert.equal(wiki.entities().ent_a.canonical, '甲改')
  assert.equal(wiki.findEntityRef('甲改'), 'ent_a')
  assert.throws(() => wiki.upsertEntity({ id: 'ent_c', canonical: '乙', type: 'Concept' }), /canonical 冲突/)
})

test('增量渲染只重写脏实体页，与全量渲染内容一致', async (t) => {
  const { root, wiki } = tmpVault(t)
  wiki.upsertEntity({ id: 'ent_c', canonical: '丙', type: 'Concept' })
  await wiki.assertMany([{ s: 'ent_a', p: 'related_to', o: 'ent_b', conf: 0.8, ev, t: TIME }])
  const first = await wiki.renderDirty()
  assert.ok(first.pages >= 2, '首次渲染回退全量并写实体页')
  await wiki.assertMany([{ s: 'ent_a', p: 'related_to', o: 'ent_b', q: { n: 5 }, conf: 0.8, ev, t: TIME }])
  const incremental = await wiki.renderDirty()
  assert.equal(incremental.files.length, 2, '只重写受影响实体页（丙未受影响）')
  const pageA = fs.readFileSync(incremental.files[0], 'utf8')
  assert.match(pageA, /claim:/)
  // 与全量渲染（去除 rendered_at 时间差）内容一致
  await wiki.renderAll()
  const pageB = fs.readFileSync(incremental.files[0], 'utf8')
  const strip = (text) => text.replace(/^rendered_at: .*$/m, 'rendered_at: X')
  assert.equal(strip(pageA), strip(pageB))
})
