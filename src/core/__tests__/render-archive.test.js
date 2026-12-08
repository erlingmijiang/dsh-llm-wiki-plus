// P3 归档渲染/索引排除测试：archived 不进页面任何区、不进 index.md、不进快查；
// history 维持折叠区行为；无 archived 的库输出不变（向后兼容）。
// 全部使用 os.tmpdir() 临时 vault；不写死任何本机绝对路径。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { renderEntityPage, writeIndex } from '../render.js'
import { SearchIndex, addTruthDocs } from '../search-index.js'
import { applyCompactProposal, COMPACT_KINDS } from '../compact.js'
import { vaultPaths } from '../store.js'

async function makeVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-archive-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  wiki.upsertEntity({ id: 'ent_a', type: 'Concept', canonical: '甲' })
  wiki.upsertEntity({ id: 'ent_b', type: 'Concept', canonical: '乙' })
  wiki.upsertEntity({ id: 'ent_orphan', type: 'Concept', canonical: '孤儿' })
  const base = {
    s: 'ent_a', p: 'depends_on', o: 'ent_b',
    ev: [{ src: 'sources/s.md', hash: 'h1' }],
    t: { asserted_at: '2026-01-01T00:00:00.000Z' },
    conf: 0.8,
  }
  const c1 = await wiki.assert({ ...base })
  const c2 = await wiki.assert({ ...base, supersedes: [c1.id] }) // c1 → history
  const r1 = await wiki.assert({ ...base, p: 'related_to' })
  await wiki.markRetired(r1.id, '测试撤回') // r1 → history
  return { wiki, root, ids: { c1: c1.id, c2: c2.id, r1: r1.id } }
}

test('归档断言不进页面当前区与历史区；history 仍在折叠区', async (t) => {
  const { wiki, root, ids } = await makeVault(t)
  const claims = await wiki.allClaims()
  const entities = wiki.entities()
  // 归档 c1（superseded）与 r1（retired）
  await applyCompactProposal(wiki, {
    op: 'compact', compactKind: COMPACT_KINDS.ARCHIVE_CLAIMS,
    targetIds: [ids.c1, ids.r1], reason: '测试归档', suggestedAction: 'archive',
  })
  const after = await wiki.allClaims()
  const page = renderEntityPage(entities.ent_a, after, entities, { now: '2026-06-01T00:00:00.000Z' })
  assert.ok(!page.includes(`claim:${ids.c1}`), 'archived 断言锚点不得出现')
  assert.ok(!page.includes(`claim:${ids.r1}`), 'archived 断言锚点不得出现')
  assert.ok(page.includes(`claim:${ids.c2}`), 'active 断言保留')
  assert.ok(!page.includes('历史与变更'), '全部历史被归档后折叠区消失')
  // 归档前：history 在折叠区
  const before = renderEntityPage(entities.ent_a, claims, entities, { now: '2026-06-01T00:00:00.000Z' })
  assert.ok(before.includes('历史与变更'))
  assert.ok(before.includes(`claim:${ids.c1}`))
})

test('快查索引排除 archived 断言与 archived 实体；其余文档不变', async (t) => {
  const { wiki, ids } = await makeVault(t)
  const claims = await wiki.allClaims()
  const entities = wiki.entities()
  const idxBefore = new SearchIndex()
  addTruthDocs(idxBefore, entities, claims)
  const beforeIds = idxBefore.docs ? [...idxBefore.docs.keys()] : null

  await applyCompactProposal(wiki, {
    op: 'compact', compactKind: COMPACT_KINDS.ARCHIVE_CLAIMS,
    targetIds: [ids.c1], reason: '测试归档', suggestedAction: 'archive',
  })
  await applyCompactProposal(wiki, {
    op: 'compact', compactKind: COMPACT_KINDS.DORMANT_ENTITY,
    targetIds: ['ent_orphan'], reason: '测试休眠', suggestedAction: 'mark_dormant',
  })
  const after = await wiki.allClaims()
  const entsAfter = wiki.entities()
  const idxAfter = new SearchIndex()
  addTruthDocs(idxAfter, entsAfter, after)
  const hits = idxAfter.search('甲', { limit: 50, kinds: null })
  const hitIds = hits.map((h) => h.doc.id)
  assert.ok(!hitIds.includes(`claim:${ids.c1}`), 'archived 断言不得命中')
  assert.ok(!hitIds.includes('entity:ent_orphan'), 'archived 实体不得命中')
  assert.ok(hitIds.includes(`claim:${ids.c2}`), 'active 断言仍命中')
  assert.ok(hitIds.includes('entity:ent_a'), '普通实体仍命中')
  if (beforeIds) assert.ok(beforeIds.includes(`claim:${ids.c1}`), '归档前该断言在索引中')
})

test('index.md / index.full.md 不列 archived 实体；归档实体页带标记', async (t) => {
  const { wiki, root } = await makeVault(t)
  await applyCompactProposal(wiki, {
    op: 'compact', compactKind: COMPACT_KINDS.DORMANT_ENTITY,
    targetIds: ['ent_orphan'], reason: '测试休眠', suggestedAction: 'mark_dormant',
  })
  const entities = wiki.entities()
  writeIndex(root, entities)
  const P = vaultPaths(root)
  const compact = fs.readFileSync(path.join(P.wiki, 'index.md'), 'utf8')
  const full = fs.readFileSync(path.join(P.wiki, 'index.full.md'), 'utf8')
  assert.ok(!compact.includes('孤儿'))
  assert.ok(!full.includes('孤儿'))
  assert.ok(full.includes('甲'))
  const claims = await wiki.allClaims()
  const page = renderEntityPage(entities.ent_orphan, claims, entities, { now: '2026-06-01T00:00:00.000Z' })
  assert.ok(page.includes('已归档'), '归档实体页应有标记')
})

test('无 archived 的库：渲染与索引行为不变（向后兼容）', async (t) => {
  const { wiki } = await makeVault(t)
  const claims = await wiki.allClaims()
  const entities = wiki.entities()
  const a = renderEntityPage(entities.ent_a, claims, entities, { now: '2026-06-01T00:00:00.000Z' })
  const b = renderEntityPage(entities.ent_a, claims, entities, { now: '2026-06-01T00:00:00.000Z' })
  assert.equal(a, b, '确定性渲染')
  assert.ok(!a.includes('已归档'))
  assert.ok(a.includes('历史与变更'))
  const idx = new SearchIndex()
  addTruthDocs(idx, entities, claims)
  const hits = idx.search('孤儿', { limit: 50, kinds: null })
  assert.ok(hits.some((h) => h.doc.id === 'entity:ent_orphan'), '未归档孤儿实体仍可检索')
})