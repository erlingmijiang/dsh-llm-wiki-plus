import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { readOntology, writeOntology } from '../ontology.js'
import { ledgerAppend, LEDGER_OPS } from '../ingest-ledger.js'
import { sourceIdentity } from '../content-hash.js'
import { listIntakeCandidates } from '../intake-candidates.js'
import { ingestSource, mergeClaims, chunkSource, sectionMap, DEFAULT_BUDGET } from '../ingest-pipeline.js'
import { deriveRelations, resolveEntityRef, normalizeEntityKey } from '../relation-rules.js'
import { scanClaimConflicts, scanPolysemy, scanStructuralGaps } from '../knowledge-health.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }
const T = { asserted_at: '2026-01-01T00:00:00.000Z' }
const ev = (src, loc) => [{ src, hash: 'testhash00000000', loc }]

test('mergeClaims：跨块同 (s,p,o) 合并证据与置信度', () => {
  const merged = mergeClaims([
    { s: 'ent_a', p: 'uses', o: 'ent_b', conf: 0.6, ev: [{ src: 's.md', loc: 'chunk:0' }], _chunk: 0 },
    { s: 'ent_a', p: 'uses', o: 'ent_b', conf: 0.9, ev: [{ src: 's.md', loc: 'chunk:3' }], _chunk: 3 },
    { s: 'ent_a', p: 'uses', o: 'ent_c', conf: 0.5, ev: [], _chunk: 1 },
  ])
  assert.equal(merged.length, 2)
  const ab = merged.find((c) => c.o === 'ent_b')
  assert.equal(ab.conf, 0.9)
  assert.equal(ab.ev.length, 2)
  assert.deepEqual(ab._chunks, [0, 3])
})

test('chunkSource：块尾对齐到下一个标题', () => {
  const text = 'a'.repeat(100) + '\n## 第二节\n' + 'b'.repeat(100)
  const { chunks } = chunkSource(text, { ...DEFAULT_BUDGET, chunkTargetChars: 100, chunkOverlapChars: 0, headingAlignChars: 50 })
  assert.ok(chunks[0].text.endsWith('\n'), '第一块应在标题前结束')
  assert.ok(chunks[1].text.startsWith('## 第二节'), '第二块从标题开始')
})

test('sectionMap：抽取全文标题', () => {
  const map = sectionMap('# 一\n正文\n## 二\n正文\n### 三\n')
  assert.equal(map.length, 3)
  assert.ok(map[1].includes('## 二'))
})

test('resolveEntityRef：别名与归一化命中，避免重复实体', () => {
  const wiki = openVault(tmp('resolve'), { autoInit: true })
  wiki.upsertEntity({ id: 'ent_wm', canonical: '世界模型', type: 'Concept', aliases: ['World Model'] })
  assert.equal(resolveEntityRef(wiki, '世界模型'), 'ent_wm')
  assert.equal(resolveEntityRef(wiki, 'world model'), 'ent_wm')
  assert.equal(resolveEntityRef(wiki, '世界 模型'), 'ent_wm')
  assert.equal(resolveEntityRef(wiki, '不存在的实体'), null)
  assert.equal(normalizeEntityKey('World Model'), 'worldmodel')
})

test('deriveRelations：传递/对称/逆关系推导，且只走本体声明', async () => {
  const wiki = openVault(tmp('derive'), { autoInit: true })
  for (const id of ['ent_a', 'ent_b', 'ent_c', 'ent_x', 'ent_y']) {
    wiki.upsertEntity({ id, canonical: id.slice(4), type: 'Artifact' })
  }
  await wiki.assert({ s: 'ent_a', p: 'depends_on', o: 'ent_b', conf: 0.9, ev: ev('s.md', 'L1'), t: T })
  await wiki.assert({ s: 'ent_b', p: 'depends_on', o: 'ent_c', conf: 0.8, ev: ev('s.md', 'L2'), t: T })
  await wiki.assert({ s: 'ent_x', p: 'related_to', o: 'ent_y', conf: 0.7, ev: ev('s.md', 'L3'), t: T })
  const r1 = await deriveRelations(wiki)
  assert.ok(r1.derived >= 3, '应推导出传递 a→c、对称 y→x、逆关系 b→a')
  const claims = await wiki.allClaims()
  assert.ok(claims.some((c) => c.s === 'ent_a' && c.p === 'depends_on' && c.o === 'ent_c' && c.derived?.rule === 'transitive'))
  assert.ok(claims.some((c) => c.s === 'ent_y' && c.p === 'related_to' && c.o === 'ent_x' && c.derived?.rule === 'symmetric'))
  assert.ok(claims.some((c) => c.s === 'ent_b' && c.p === 'used_by' && c.o === 'ent_a' && c.derived?.rule === 'inverse'))
  // 幂等：重跑不新增
  const r2 = await deriveRelations(wiki)
  assert.equal(r2.derived, 0)
  // 本体没声明的逆关系目标一律不推导（ontology-constrained）
  const ont = readOntology(wiki.vaultRoot)
  ont.properties.related_to.inverse = 'ghost_rel'
  writeOntology(wiki.vaultRoot, ont)
  const r3 = await deriveRelations(wiki)
  const after = await wiki.allClaims()
  assert.ok(!after.some((c) => c.p === 'ghost_rel'))
  assert.equal(r3.derived, 0)
})

test('scanClaimConflicts：同主语同谓词不同宾语', async () => {
  const wiki = openVault(tmp('conflict'), { autoInit: true })
  wiki.upsertEntity({ id: 'ent_t1', canonical: '意识理论A', type: 'Theory' })
  wiki.upsertEntity({ id: 'ent_t2', canonical: '意识理论B', type: 'Theory' })
  wiki.upsertEntity({ id: 'ent_t3', canonical: '意识理论C', type: 'Theory' })
  await wiki.assert({ s: 'ent_t1', p: 'argues_for', o: 'ent_t2', conf: 0.8, ev: ev('a.md', 'L1'), t: T })
  await wiki.assert({ s: 'ent_t1', p: 'argues_for', o: 'ent_t3', conf: 0.7, ev: ev('b.md', 'L1'), t: T })
  const r = await scanClaimConflicts(wiki)
  assert.ok(r.conflicts.length >= 1)
  assert.equal(r.conflicts[0].objects.length, 2)
})

test('scanPolysemy：归一化重名 + 类型与 domain 不符嫌疑', async () => {
  const wiki = openVault(tmp('polysemy'), { autoInit: true })
  wiki.upsertEntity({ id: 'ent_m1', canonical: '世界模型', type: 'Concept' })
  wiki.upsertEntity({ id: 'ent_m2', canonical: '世界 模型', type: 'Concept' })
  await wiki.assert({ s: 'ent_m1', p: 'related_to', o: 'ent_m2', conf: 0.7, ev: ev('a.md', 'L1'), t: T })
  // 本体/类型演进后出现 domain 不符：典型一词多义信号
  wiki.upsertEntity({ id: 'ent_m1', canonical: '世界模型', type: 'Model' })
  const r = await scanPolysemy(wiki)
  assert.ok(r.suspects.some((s) => s.kind === 'duplicate_canonical'))
  assert.ok(r.suspects.some((s) => s.kind === 'domain_mismatch' && s.entityIds.includes('ent_m1')))
})

test('scanStructuralGaps：孤岛实体/未用关系/空类/0 断言源', async () => {
  const wiki = openVault(tmp('gaps'), { autoInit: true })
  wiki.upsertEntity({ id: 'ent_iso', canonical: '孤岛', type: 'Artifact' })
  ledgerAppend(wiki.vaultRoot, LEDGER_OPS.SOURCE_INGESTED, { src: 'sources/abc/x.md', hash: 'abc', claimsWritten: 0 })
  const r = await scanStructuralGaps(wiki)
  assert.ok(r.gaps.some((g) => g.kind === 'isolated_entity' && g.refs.includes('ent_iso')))
  assert.ok(r.gaps.some((g) => g.kind === 'unused_predicate'))
  assert.ok(r.gaps.some((g) => g.kind === 'empty_class'))
  assert.ok(r.gaps.some((g) => g.kind === 'source_without_claims'))
})

test('intake 候选：已摄入且哈希未变 → processed；改动 → contentChanged', () => {
  const vault = tmp('processed')
  openVault(vault, { autoInit: true })
  const rel = 'notes/【主题】/a.md'
  fs.mkdirSync(path.join(vault, 'notes/【主题】'), { recursive: true })
  fs.writeFileSync(path.join(vault, rel), '# 标题\n正文一\n', 'utf8')
  const hash = sourceIdentity(fs.readFileSync(path.join(vault, rel), 'utf8')).hash
  let list = listIntakeCandidates(vault)
  assert.equal(list.candidates.find((c) => c.path === rel).processed, false)
  ledgerAppend(vault, LEDGER_OPS.SOURCE_INGESTED, { src: rel, hash, claimsWritten: 3 })
  list = listIntakeCandidates(vault)
  const item = list.candidates.find((c) => c.path === rel)
  assert.equal(item.processed, true)
  assert.equal(item.lastClaims, 3)
  assert.equal(list.counts.processed, 1)
  fs.writeFileSync(path.join(vault, rel), '# 标题\n正文二（改动了）\n', 'utf8')
  list = listIntakeCandidates(vault)
  const changed = list.candidates.find((c) => c.path === rel)
  assert.equal(changed.processed, false)
  assert.equal(changed.contentChanged, true)
})

test('ingestSource：长文二阶段压缩 + 摘要页 + 单源上限', async () => {
  const vault = tmp('consolidate')
  const wiki = openVault(vault, { autoInit: true })
  const rel = 'sources/long/paper.md'
  fs.mkdirSync(path.join(vault, 'sources/long'), { recursive: true })
  fs.writeFileSync(path.join(vault, rel), ('段落内容。\n'.repeat(60)), 'utf8')
  let consolidateCalls = 0
  const llm = async ({ phase, chunk }) => {
    if (phase === 'outline') return { outline: '大纲' }
    if (phase === 'consolidate') {
      consolidateCalls++
      return {
        claims: [
          { s: 'Alpha', p: 'uses', o: 'B0', conf: 0.9 },
          { s: 'Alpha', p: 'uses', o: 'B1', conf: 0.8 },
        ],
        digest: '# 摘要\n核心论点。',
      }
    }
    const i = chunk.index
    return {
      claims: Array.from({ length: 6 }, (_, k) => ({ s: 'Alpha', p: 'uses', o: `B${i * 6 + k}`, conf: 0.7, ev: [{ src: rel, loc: `chunk:${i}` }] })),
    }
  }
  const r = await ingestSource(wiki, rel, {
    llm,
    budget: { ...DEFAULT_BUDGET, chunkTargetChars: 120, chunkOverlapChars: 10, consolidateThreshold: 5, maxClaimsPerSource: 8 },
  })
  assert.equal(r.status, 'ok')
  assert.equal(consolidateCalls, 1, '超阈值应触发压缩遍')
  assert.equal(r.consolidated, 2)
  assert.equal(r.claims, 2)
  assert.ok(r.digest && fs.existsSync(path.join(vault, r.digest)), '应写摘要页')
  const digestText = fs.readFileSync(path.join(vault, r.digest), 'utf8')
  assert.ok(digestText.includes('核心论点'))
  assert.ok(r.derived, '摄入后应跑规则推导')
})
