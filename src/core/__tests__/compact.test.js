// 压缩归档机制测试：提案分类 / 入队去重 / 批准后执行 / append-only 历史不动 / changeset / 幂等。
// 全部使用 os.tmpdir() 临时 vault，测试结束即清理；不写死任何本机绝对路径。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { deriveVisibility } from '../time.js'
import { accept, readQueue, REVIEW_KINDS } from '../review-queue.js'
import { getChangeset, listChangesets } from '../changesets.js'
import { claimsVersionHash } from '../version-state.js'
import { listClaimShards } from '../store.js'
import {
  COMPACT_KINDS,
  COMPACT_OP,
  buildCompactProposals,
  enqueueCompactProposals,
  applyCompactProposal,
} from '../compact.js'

/** 造一个含「取代链 / 孤儿实体 / 重复 active / 已撤回断言」的临时库。 */
async function makeVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-compact-'))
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
  // 取代链：c1 ← c2 ← c3（c3 为链头，active）
  const c1 = await wiki.assert({ ...base })
  const c2 = await wiki.assert({ ...base, supersedes: [c1.id] })
  const c3 = await wiki.assert({ ...base, supersedes: [c2.id] })
  // 重复 active：d1 / d2 同 (s,p,o,q)；d3 的 q 不同，不应并入重复组
  const d1 = await wiki.assert({ ...base, p: 'uses' })
  const d2 = await wiki.assert({ ...base, p: 'uses' })
  const d3 = await wiki.assert({ ...base, p: 'uses', q: { lang: 'zh' } })
  // 已撤回断言（retired，默认 visibility=history）
  const r1 = await wiki.assert({ ...base, p: 'related_to' })
  await wiki.markRetired(r1.id, '测试撤回')

  return {
    wiki, root,
    ids: { c1: c1.id, c2: c2.id, c3: c3.id, d1: d1.id, d2: d2.id, d3: d3.id, r1: r1.id },
  }
}

/** 读取全部分片原文（验证 append-only：旧内容必须是新内容的前缀）。 */
function shardContents(root) {
  const out = new Map()
  for (const f of listClaimShards(root)) out.set(f, fs.readFileSync(f, 'utf8'))
  return out
}

/** 全库文件快照（验证零写入）。 */
function snapshot(root) {
  const result = {}
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name)
      const rel = path.relative(root, full).split(path.sep).join('/')
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) result[rel] = fs.readFileSync(full).toString('base64')
    }
  }
  walk(root)
  return result
}

function byKind(proposals, kind) {
  return proposals.filter((p) => p.kind === kind)
}

test('buildCompactProposals：四类提案正确分类，active 断言不进归档', async (t) => {
  const { wiki, ids } = await makeVault(t)
  const proposals = await buildCompactProposals(wiki, { now: '2026-12-01T00:00:00.000Z' })

  // a) archive_claims：c1/c2（superseded）+ r1（retired），按实体 ent_a 分组
  const archive = byKind(proposals, COMPACT_KINDS.ARCHIVE_CLAIMS)
  assert.equal(archive.length, 1)
  assert.deepEqual(archive[0].targetIds, [ids.c1, ids.c2, ids.r1].sort())
  assert.deepEqual(archive[0].stats.byStatus, { superseded: 2, retired: 1 })
  assert.equal(archive[0].stats.entityId, 'ent_a')
  assert.equal(archive[0].suggestedAction, 'archive')
  assert.equal(archive[0].stats.scannedAt, '2026-12-01T00:00:00.000Z')

  // b) dormant_entity：只有孤儿实体；ent_a 有 active 断言、ent_b 有活入链
  const dormant = byKind(proposals, COMPACT_KINDS.DORMANT_ENTITY)
  assert.equal(dormant.length, 1)
  assert.deepEqual(dormant[0].targetIds, ['ent_orphan'])
  assert.equal(dormant[0].suggestedAction, 'mark_dormant')

  // c) supersede_chain：长度 3，新 → 旧
  const chain = byKind(proposals, COMPACT_KINDS.SUPERSEDE_CHAIN)
  assert.equal(chain.length, 1)
  assert.deepEqual(chain[0].targetIds, [ids.c3, ids.c2, ids.c1])
  assert.equal(chain[0].stats.length, 3)
  assert.equal(chain[0].stats.headId, ids.c3)
  assert.equal(chain[0].suggestedAction, 'collapse')

  // d) duplicate_active：d1/d2 同键；d3 因 q 不同被排除；只报告不合并
  const dup = byKind(proposals, COMPACT_KINDS.DUPLICATE_ACTIVE)
  assert.equal(dup.length, 1)
  assert.deepEqual(dup[0].targetIds, [ids.d1, ids.d2].sort())
  assert.equal(dup[0].stats.count, 2)
  assert.equal(dup[0].suggestedAction, 'report_only')

  // 每条提案形状完整
  for (const p of proposals) {
    assert.ok(p.kind && Array.isArray(p.targetIds) && p.reason && p.stats && p.suggestedAction)
  }
})

test('enqueueCompactProposals：转审阅队列并按 compactKind+targetIds 去重', async (t) => {
  const { wiki, root } = await makeVault(t)
  const proposals = await buildCompactProposals(wiki)
  // 4 类提案 + 重复组同时产出的 merge_duplicates（与 duplicate_active 成对）
  assert.equal(proposals.length, 5)

  const first = await enqueueCompactProposals(wiki, proposals)
  assert.equal(first.queued, 5)
  assert.equal(first.skipped, 0)

  // 重复入队：全部跳过（targetIds 乱序也不影响去重键）
  const shuffled = proposals.map((p) => ({ ...p, targetIds: [...p.targetIds].reverse() }))
  const second = await enqueueCompactProposals(wiki, shuffled)
  assert.equal(second.queued, 0)
  assert.equal(second.skipped, 5)

  // 队列形状：kind=merge_proposal，payload.op=compact 且带 compactKind/targetIds/reason/stats
  const queue = await readQueue(root)
  const compactItems = queue.filter((r) => r.payload?.op === COMPACT_OP)
  assert.equal(compactItems.length, 5)
  for (const item of compactItems) {
    assert.equal(item.kind, REVIEW_KINDS.MERGE_PROPOSAL)
    assert.ok(item.payload.compactKind)
    assert.ok(Array.isArray(item.payload.targetIds))
    assert.ok(item.payload.reason)
    assert.ok(item.payload.stats)
  }
  // 写入纪律违规的严重度高于普通维护建议
  const dupItem = compactItems.find((r) => r.payload.compactKind === COMPACT_KINDS.DUPLICATE_ACTIVE)
  const archiveItem = compactItems.find((r) => r.payload.compactKind === COMPACT_KINDS.ARCHIVE_CLAIMS)
  assert.ok(dupItem.severity > archiveItem.severity)
})

test('archive_claims：批准后只改 visibility，status 与 JSONL 历史不动，changeset 落盘', async (t) => {
  const { wiki, root, ids } = await makeVault(t)
  const proposals = await buildCompactProposals(wiki)
  await enqueueCompactProposals(wiki, proposals)

  // 模拟人工接受：从队列取提案 → accept → 执行
  const queue = await readQueue(root)
  const item = queue.find((r) => r.payload?.op === COMPACT_OP && r.payload.compactKind === COMPACT_KINDS.ARCHIVE_CLAIMS)
  await accept(root, item.id)
  const before = shardContents(root)
  const summary = await applyCompactProposal(wiki, item.payload)

  assert.equal(summary.archivedClaims, 3)
  assert.ok(summary.changesetId)
  assert.equal(summary.idempotent, false)

  // visibility 显式 archived，status（认识论）保持不动
  const claims = new Map((await wiki.allClaims()).map((c) => [c.id, c]))
  for (const [id, status] of [[ids.c1, 'superseded'], [ids.c2, 'superseded'], [ids.r1, 'retired']]) {
    assert.equal(claims.get(id).visibility, 'archived')
    assert.equal(claims.get(id).status, status)
    assert.equal(deriveVisibility(claims.get(id)), 'archived')
  }
  // active 断言不受影响
  for (const id of [ids.c3, ids.d1, ids.d2, ids.d3]) {
    assert.equal(claims.get(id).visibility, undefined)
    assert.equal(deriveVisibility(claims.get(id)), 'current')
  }

  // append-only：每个分片旧内容都是新内容的前缀，历史记录一条不删
  const after = shardContents(root)
  for (const [file, text] of before) assert.ok(after.get(file).startsWith(text))

  // changeset：actor / claimOps / state.claimsHash
  const chg = getChangeset(root, summary.changesetId)
  assert.equal(chg.actor, 'human:review')
  assert.equal(chg.status, 'applied')
  assert.equal(chg.claimOps.length, 3)
  assert.ok(chg.claimOps.every((op) => op.op === 'archive'))
  assert.equal(chg.state.claimsHash, claimsVersionHash(await wiki.allClaims()))

  // 归档后重扫：不再产 archive_claims 提案
  const again = await buildCompactProposals(wiki)
  assert.equal(byKind(again, COMPACT_KINDS.ARCHIVE_CLAIMS).length, 0)
})

test('archive_claims：重复执行幂等，零写入不落新 changeset', async (t) => {
  const { wiki, root } = await makeVault(t)
  const proposals = await buildCompactProposals(wiki)
  const archive = byKind(proposals, COMPACT_KINDS.ARCHIVE_CLAIMS)[0]
  const payload = { op: COMPACT_OP, compactKind: archive.kind, targetIds: archive.targetIds, reason: archive.reason }
  const first = await applyCompactProposal(wiki, payload)
  assert.equal(first.archivedClaims, 3)

  const changesetsBefore = listChangesets(root).length
  const shardsBefore = shardContents(root)
  const second = await applyCompactProposal(wiki, payload)
  assert.equal(second.archivedClaims, 0)
  assert.equal(second.idempotent, true)
  assert.equal(second.changesetId, null)
  assert.equal(listChangesets(root).length, changesetsBefore)
  assert.deepEqual(shardContents(root), shardsBefore)
})

test('dormant_entity：标记不删除、幂等，执行时重算守卫拦截盘面漂移', async (t) => {
  const { wiki, root } = await makeVault(t)
  const proposals = await buildCompactProposals(wiki)
  const dormant = byKind(proposals, COMPACT_KINDS.DORMANT_ENTITY)[0]
  const payload = { op: COMPACT_OP, compactKind: dormant.kind, targetIds: dormant.targetIds, reason: dormant.reason }

  const summary = await applyCompactProposal(wiki, payload)
  assert.equal(summary.archivedEntities, 1)
  assert.ok(summary.changesetId)

  // 实体仍在库里，只是加了 dormant/archived 标记；其他实体不受影响
  const entities = wiki.entities()
  assert.ok(entities.ent_orphan)
  assert.equal(entities.ent_orphan.dormant, true)
  assert.equal(entities.ent_orphan.archived, true)
  assert.ok(entities.ent_orphan.archived_at)
  assert.equal(entities.ent_a.dormant, undefined)
  assert.equal(entities.ent_b.archived, undefined)

  const chg = getChangeset(root, summary.changesetId)
  assert.equal(chg.status, 'applied')
  assert.deepEqual(chg.claimOps, [])
  assert.equal(chg.entityOps.length, 1)
  assert.equal(chg.entityOps[0].op, 'mark_dormant')

  // 幂等：再执行零写入
  const changesetsBefore = listChangesets(root).length
  const second = await applyCompactProposal(wiki, payload)
  assert.equal(second.archivedEntities, 0)
  assert.equal(second.idempotent, true)
  assert.equal(listChangesets(root).length, changesetsBefore)

  // 重扫不再提案该实体
  const again = await buildCompactProposals(wiki)
  assert.equal(byKind(again, COMPACT_KINDS.DORMANT_ENTITY).length, 0)

  // 守卫：ent_b 有活入链，即使被塞进提案也拒绝标记
  const drifted = await applyCompactProposal(wiki, {
    op: COMPACT_OP, compactKind: COMPACT_KINDS.DORMANT_ENTITY, targetIds: ['ent_b'], reason: '漂移测试',
  })
  assert.equal(drifted.archivedEntities, 0)
  assert.equal(drifted.skippedEntities.length, 1)
  assert.equal(wiki.entities().ent_b.dormant, undefined)
})

test('supersede_chain：折叠只归档历史成员，链头与 supersedes 链完整保留', async (t) => {
  const { wiki, ids } = await makeVault(t)
  const proposals = await buildCompactProposals(wiki)
  const chain = byKind(proposals, COMPACT_KINDS.SUPERSEDE_CHAIN)[0]
  const payload = { op: COMPACT_OP, compactKind: chain.kind, targetIds: chain.targetIds, reason: chain.reason }

  const summary = await applyCompactProposal(wiki, payload)
  assert.equal(summary.archivedClaims, 2) // c1 / c2
  assert.equal(summary.skippedClaims.length, 1) // 链头 c3 是 active，跳过

  const claims = new Map((await wiki.allClaims()).map((c) => [c.id, c]))
  assert.equal(claims.get(ids.c1).visibility, 'archived')
  assert.equal(claims.get(ids.c2).visibility, 'archived')
  assert.equal(claims.get(ids.c3).visibility, undefined)
  assert.equal(claims.get(ids.c3).status, 'asserted')
  // 不删链：supersedes 关系原样保留
  assert.deepEqual(claims.get(ids.c3).supersedes, [ids.c2])
  assert.deepEqual(claims.get(ids.c2).supersedes, [ids.c1])
  assert.equal(claims.get(ids.c2).status, 'superseded')
})

test('duplicate_active：只报告不执行，全库零写入', async (t) => {
  const { wiki, root } = await makeVault(t)
  const proposals = await buildCompactProposals(wiki)
  const dup = byKind(proposals, COMPACT_KINDS.DUPLICATE_ACTIVE)[0]
  const payload = { op: COMPACT_OP, compactKind: dup.kind, targetIds: dup.targetIds, reason: dup.reason }

  const before = snapshot(root)
  const summary = await applyCompactProposal(wiki, payload)
  assert.equal(summary.noop, true)
  assert.equal(summary.archivedClaims, 0)
  assert.equal(summary.changesetId, null)
  assert.deepEqual(snapshot(root), before)
})

test('applyCompactProposal：拒绝非 compact payload 与未知类别', async (t) => {
  const { wiki } = await makeVault(t)
  await assert.rejects(
    () => applyCompactProposal(wiki, { op: 'merge_entities', sourceId: 'a', targetId: 'b' }),
    /payload\.op=compact/,
  )
  await assert.rejects(
    () => applyCompactProposal(wiki, { op: COMPACT_OP, compactKind: 'bogus', targetIds: [] }),
    /未知压缩类别/,
  )
})
test('merge_duplicates：人工接受后保留一条、其余归档、证据合并、可幂等重跑', async (t) => {
  const { wiki, root, ids } = await makeVault(t)
  const proposals = await buildCompactProposals(wiki)
  const merges = byKind(proposals, COMPACT_KINDS.MERGE_DUPLICATES)
  assert.equal(merges.length, 1)
  const proposal = merges[0]
  assert.equal(proposal.suggestedAction, 'merge_duplicates')
  assert.deepEqual(new Set(proposal.targetIds), new Set([ids.d1, ids.d2]))
  assert.equal(proposal.stats.keepId, [ids.d1, ids.d2].sort()[0] ?? proposal.stats.keepId)

  const applied = await applyCompactProposal(wiki, {
    op: COMPACT_OP,
    compactKind: COMPACT_KINDS.MERGE_DUPLICATES,
    targetIds: proposal.targetIds,
    reason: proposal.reason,
  }, { actor: 'human:review' })
  assert.equal(applied.keepId, proposal.stats.keepId)
  assert.equal(applied.archivedClaims, 1)
  assert.ok(applied.changesetId)

  // 只保留一条 active；另一条 visibility=archived（status 不动）
  const claims = await wiki.allClaims()
  const group = claims.filter((c) => [ids.d1, ids.d2].includes(c.id))
  const active = group.filter((c) => ['asserted', 'contested'].includes(c.status) && deriveVisibility(c) !== 'archived')
  const archived = group.filter((c) => deriveVisibility(c) === 'archived')
  assert.equal(active.length, 1)
  assert.equal(active[0].id, proposal.stats.keepId)
  assert.equal(archived.length, 1)
  assert.equal(archived[0].status, 'asserted', '归档只改 visibility，不改认识论状态')

  const changeset = getChangeset(root, applied.changesetId)
  assert.equal(changeset.status, 'applied')
  assert.ok(changeset.claimOps.some((op) => op.op === 'merge_archive'))
  assert.equal(listChangesets(root).length >= 1, true)

  // 幂等：再执行一次零写入、不落新 changeset
  const again = await applyCompactProposal(wiki, {
    op: COMPACT_OP,
    compactKind: COMPACT_KINDS.MERGE_DUPLICATES,
    targetIds: proposal.targetIds,
    reason: proposal.reason,
  }, { actor: 'human:review' })
  assert.equal(again.idempotent, true)
  assert.equal(again.changesetId, null)
})

test('merge_duplicates：拒绝跨 (s,p,o,q) 的混合目标', async (t) => {
  const { wiki, ids } = await makeVault(t)
  await assert.rejects(
    () => applyCompactProposal(wiki, {
      op: COMPACT_OP,
      compactKind: COMPACT_KINDS.MERGE_DUPLICATES,
      targetIds: [ids.d1, ids.d2, ids.c3],
      reason: '跨键合并应被拒绝',
    }, { actor: 'human:review' }),
    /同一 \(s,p,o,q\)/,
  )
})
