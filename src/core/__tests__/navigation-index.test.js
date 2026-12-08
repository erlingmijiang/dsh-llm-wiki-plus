// P2-6 导航索引测试：临时 vault（os.tmpdir），零 LLM、不碰真实库。
// 覆盖：树确定性 / 本体 parent 链聚合 / 活跃断言过滤 / 跨主题软链接 /
//       导航与真相分文件 / 损坏降级 / jitter 与 fallback / 空库安全 / 原子写。

import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Wiki } from '../lib.js'
import { defaultOntology, writeOntology } from '../ontology.js'
import { ensureVault, writeEntities, appendJsonl, claimShardPath } from '../store.js'
import {
  buildNavigationIndex,
  writeNavigationIndex,
  readNavigationIndex,
  rebuildNavigation,
  navigationForEntity,
  navigationJitter,
  navigationPath,
  NAVIGATION_VERSION,
  NAV_JITTER_THRESHOLD,
  navigationClaimsHash,
} from '../navigation-index.js'

// ---------- 夹具 ----------

function makeVault(tag) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `wiki-nav-${tag}-`))
  ensureVault(root)
  writeOntology(root, defaultOntology())
  return root
}

function claim(id, s, p, o, status = 'asserted', at = '2026-01-01T00:00:00.000Z') {
  return {
    id, s, p, o, status,
    conf: 0.9,
    ev: [{ src: 'notes/x.md', hash: 'h1' }],
    t: { asserted_at: at },
    pages: [],
    supersedes: [],
  }
}

// 多类实体：Artifact 分支（Library/Model/Paper）+ Concept 分支（Concept/Theory）。
const ENTITIES = [
  { id: 'ent_lib', canonical: '某库', type: 'Library' },
  { id: 'ent_model', canonical: '某模型', type: 'Model' },
  { id: 'ent_paper', canonical: '某论文', type: 'Paper' },
  { id: 'ent_theory', canonical: '某理论', type: 'Theory' },
  { id: 'ent_theory2', canonical: '另一理论', type: 'Theory' },
  { id: 'ent_concept', canonical: '某概念', type: 'Concept' },
]

const CLAIMS = [
  claim('c1', 'ent_paper', 'proposes', 'ent_theory'),          // 跨分支：Artifact ↔ Concept
  claim('c2', 'ent_model', 'uses', 'ent_concept'),             // 跨分支：Artifact ↔ Concept
  claim('c3', 'ent_lib', 'depends_on', 'ent_model'),           // 同分支：不产生导航边
  claim('c4', 'ent_lib', 'uses', 'ent_paper', 'superseded'),   // 已取代：不进导航
  claim('c5', 'ent_theory', 'argues_for', 'ent_theory2', 'contested'), // 争议中：仍活跃
]

function entityMap(list = ENTITIES) {
  return Object.fromEntries(list.map((e) => [e.id, e]))
}

function seedVault(root, entities = ENTITIES, claims = CLAIMS) {
  writeEntities(root, entities)
  for (const c of claims) appendJsonl(claimShardPath(root, c.id, c.t.asserted_at), c)
}

// 真相文件快照（claims 分片 + ontology + entities），用于验证导航重建零污染。
function truthSnapshot(root) {
  const out = {}
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name)
      if (e.isDirectory()) walk(full)
      else out[path.relative(root, full).replace(/\\/g, '/')] = fs.readFileSync(full, 'utf8')
    }
  }
  walk(path.join(root, '.wiki', 'claims'))
  out['.wiki/ontology.yaml'] = fs.readFileSync(path.join(root, '.wiki', 'ontology.yaml'), 'utf8')
  out['.wiki/entities.jsonl'] = fs.readFileSync(path.join(root, '.wiki', 'entities.jsonl'), 'utf8')
  return out
}

function findNode(tree, topic) {
  for (const n of tree) {
    if (n.topic === topic) return n
    const hit = findNode(n.children ?? [], topic)
    if (hit) return hit
  }
  return null
}

// ---------- 纯函数：确定性与树结构 ----------

test('buildNavigationIndex：两次构建深相等，且与输入顺序无关', () => {
  const ont = defaultOntology()
  const a = buildNavigationIndex(CLAIMS, entityMap(), ont)
  const b = buildNavigationIndex([...CLAIMS].reverse(), entityMap([...ENTITIES].reverse()), ont)
  assert.deepEqual(a, b) // builtAt 取自断言时间而非时钟，整个索引可深比较
  assert.equal(a.version, NAVIGATION_VERSION)
  assert.ok(a.claimsHash.startsWith('sha256:'))
  // 显式 builtAt 覆盖
  const c = buildNavigationIndex(CLAIMS, entityMap(), ont, { builtAt: '2026-02-02T00:00:00.000Z' })
  assert.equal(c.builtAt, '2026-02-02T00:00:00.000Z')
  assert.deepEqual(c.tree, a.tree)
  assert.deepEqual(c.navEdges, a.navEdges)
})

test('树沿本体 parent 链聚合：直接成员、子树断言计数、空类剪枝', () => {
  const idx = buildNavigationIndex(CLAIMS, entityMap(), defaultOntology())
  assert.deepEqual(idx.tree.map((n) => n.topic), ['Artifact', 'Concept']) // localeCompare 排序
  const artifact = findNode(idx.tree, 'Artifact')
  assert.deepEqual(artifact.children.map((n) => n.topic), ['Library', 'Model', 'Paper']) // Organization 空类被剪枝
  assert.deepEqual(artifact.entityIds, []) // Artifact 无直接成员
  assert.equal(artifact.claimCount, 3) // c1/c2/c3 触及子树（c4 已取代不计）
  assert.deepEqual(findNode(idx.tree, 'Library').entityIds, ['ent_lib'])
  assert.equal(findNode(idx.tree, 'Library').claimCount, 1) // c3
  assert.equal(findNode(idx.tree, 'Model').claimCount, 2)   // c2/c3
  assert.equal(findNode(idx.tree, 'Paper').claimCount, 1)   // c1（c4 排除）
  const concept = findNode(idx.tree, 'Concept')
  assert.deepEqual(concept.entityIds, ['ent_concept'])
  assert.deepEqual(concept.children.map((n) => n.topic), ['Theory'])
  assert.equal(concept.claimCount, 3) // c1/c2/c5
  assert.deepEqual(findNode(idx.tree, 'Theory').entityIds, ['ent_theory', 'ent_theory2'])
  assert.equal(findNode(idx.tree, 'Theory').claimCount, 2) // c1/c5
})

test('只有活跃断言进导航：superseded/refuted/retired 排除，contested 保留', () => {
  const extra = [
    claim('c6', 'ent_lib', 'uses', 'ent_paper', 'refuted'),
    claim('c7', 'ent_lib', 'uses', 'ent_model', 'retired'),
  ]
  const idx = buildNavigationIndex([...CLAIMS, ...extra], entityMap(), defaultOntology())
  assert.equal(findNode(idx.tree, 'Paper').claimCount, 1) // refuted 的 c6 不计
  assert.equal(findNode(idx.tree, 'Library').claimCount, 1) // retired 的 c7 不计
  assert.equal(findNode(idx.tree, 'Theory').claimCount, 2) // contested 的 c5 计入
  // 只有非活跃断言的实体不进树
  const onlyDead = buildNavigationIndex([claim('c8', 'ent_lib', 'uses', 'ent_paper', 'superseded')], entityMap(), defaultOntology())
  assert.deepEqual(onlyDead.tree, [])
  assert.deepEqual(onlyDead.navEdges, [])
})

test('跨主题实体生成 secondaryParent 与 crossTopic 软链接', () => {
  const idx = buildNavigationIndex(CLAIMS, entityMap(), defaultOntology())
  assert.equal(idx.navEdges.length, 6) // 4 条 secondaryParent + 2 条 crossTopic
  const secondary = idx.navEdges.filter((e) => e.kind === 'secondaryParent')
  assert.deepEqual(
    secondary.map((e) => `${e.from}->${e.to}`).sort(),
    ['ent_concept->Artifact', 'ent_model->Concept', 'ent_paper->Concept', 'ent_theory->Artifact'],
  )
  const cross = idx.navEdges.filter((e) => e.kind === 'crossTopic')
  assert.deepEqual(cross.map((e) => `${e.from}->${e.to}`), ['ent_concept->ent_model', 'ent_paper->ent_theory'])
  assert.ok(cross[0].reason.includes('c2'))
  assert.ok(cross[1].reason.includes('c1'))
  // 同分支实体（ent_lib）没有任何导航边
  assert.ok(!idx.navEdges.some((e) => e.from === 'ent_lib' || e.to === 'ent_lib'))
  // 导航边只有两种 kind，绝不混入语义谓词
  assert.deepEqual([...new Set(idx.navEdges.map((e) => e.kind))].sort(), ['crossTopic', 'secondaryParent'])
})

test('parent 链成环/父类未声明时安全降级为根，不死循环', () => {
  const ont = { classes: { A: { parent: 'B' }, B: { parent: 'A' }, Solo: { parent: 'Ghost' } } }
  const entities = entityMap([
    { id: 'ent_a', canonical: '甲', type: 'A' },
    { id: 'ent_b', canonical: '乙', type: 'B' },
    { id: 'ent_s', canonical: '丙', type: 'Solo' },
  ])
  const claims = [claim('c1', 'ent_a', 'related_to', 'ent_b'), claim('c2', 'ent_s', 'related_to', 'ent_a')]
  const idx = buildNavigationIndex(claims, entities, ont)
  assert.deepEqual(idx.tree.map((n) => n.topic), ['A', 'B', 'Solo']) // 环上两类都当根
  assert.ok(idx.navEdges.some((e) => e.kind === 'crossTopic'))
})

test('未知类型与 null 本体：实体归「未分类」，不抛异常', () => {
  const entities = entityMap([{ id: 'ent_ghost', canonical: '幽灵', type: 'Ghost' }])
  const claims = [claim('c1', 'ent_ghost', 'related_to', 'ent_ghost2')]
  // 宾语未知：只收录已知端点
  const idx = buildNavigationIndex(claims, entities, defaultOntology())
  assert.deepEqual(idx.tree.map((n) => n.topic), ['未分类'])
  assert.deepEqual(idx.tree[0].entityIds, ['ent_ghost'])
  // null 本体：全部实体进「未分类」
  const idx2 = buildNavigationIndex(CLAIMS, entityMap(), null)
  assert.deepEqual(idx2.tree.map((n) => n.topic), ['未分类'])
  assert.equal(idx2.tree[0].entityIds.length, 6)
})

// ---------- 持久化：分文件、原子写、损坏降级 ----------

test('rebuildNavigation：只写 navigation.json，claims/ontology/entities 零改动', async () => {
  const root = makeVault('separation')
  seedVault(root)
  const before = truthSnapshot(root)
  const wiki = new Wiki(root)
  const { index } = await rebuildNavigation(wiki)
  const after = truthSnapshot(root)
  assert.deepEqual(after, before) // 真相文件逐字节不变
  assert.ok(fs.existsSync(navigationPath(root)))
  const onDisk = JSON.parse(fs.readFileSync(navigationPath(root), 'utf8'))
  assert.deepEqual(onDisk.tree, index.tree)
  assert.deepEqual(onDisk.navEdges, index.navEdges)
  // 导航边不落 claims 目录：claims 下文件清单不变
  assert.deepEqual(Object.keys(after).filter((k) => k.startsWith('.wiki/claims/')).sort(),
    Object.keys(before).filter((k) => k.startsWith('.wiki/claims/')).sort())
  fs.rmSync(root, { recursive: true, force: true })
})

test('writeNavigationIndex：原子写、可覆盖、不留临时文件', () => {
  const root = makeVault('atomic')
  const idx = buildNavigationIndex(CLAIMS, entityMap(), defaultOntology())
  writeNavigationIndex(root, idx)
  writeNavigationIndex(root, { ...idx, builtAt: '2026-03-03T00:00:00.000Z' }) // 覆盖
  const back = readNavigationIndex(root)
  assert.equal(back.builtAt, '2026-03-03T00:00:00.000Z')
  assert.deepEqual(back.tree, idx.tree)
  const leftovers = fs.readdirSync(path.join(root, '.wiki')).filter((n) => n.includes('.tmp-'))
  assert.deepEqual(leftovers, [])
  fs.rmSync(root, { recursive: true, force: true })
})

test('readNavigationIndex：缺失/损坏/版本不符一律返回 null 不抛', () => {
  const root = makeVault('corrupt')
  assert.equal(readNavigationIndex(root), null) // 缺失
  const file = navigationPath(root)
  fs.writeFileSync(file, '这不是 JSON{{{', 'utf8')
  assert.equal(readNavigationIndex(root), null) // JSON 损坏
  fs.writeFileSync(file, '[]', 'utf8')
  assert.equal(readNavigationIndex(root), null) // 形状不符（数组）
  fs.writeFileSync(file, JSON.stringify({ version: 99, tree: [], navEdges: [] }), 'utf8')
  assert.equal(readNavigationIndex(root), null) // 版本不符
  fs.writeFileSync(file, JSON.stringify({ version: 1, tree: 'x', navEdges: [] }), 'utf8')
  assert.equal(readNavigationIndex(root), null) // tree 非数组
  // 损坏后重建仍能正常工作（旧索引按缺失处理）
  fs.writeFileSync(file, '坏', 'utf8')
  seedVault(root)
  return rebuildNavigation(new Wiki(root)).then(({ jitter, fallback, index }) => {
    assert.equal(jitter, null)
    assert.equal(fallback, false)
    assert.ok(index.tree.length > 0)
    assert.ok(readNavigationIndex(root)) // 已被健康索引覆盖
    fs.rmSync(root, { recursive: true, force: true })
  })
})

// ---------- jitter 与 fallback ----------

test('rebuildNavigation：首建 jitter=null；真相同构重建 jitter=0', async () => {
  const root = makeVault('jitter-stable')
  seedVault(root)
  const wiki = new Wiki(root)
  const first = await rebuildNavigation(wiki)
  assert.equal(first.jitter, null) // 无旧索引
  assert.equal(first.fallback, false)
  const second = await rebuildNavigation(wiki)
  assert.equal(second.jitter, 0) // 结构完全一致
  assert.equal(second.fallback, false)
  assert.equal(second.index.fallback, false)
  fs.rmSync(root, { recursive: true, force: true })
})

test('日常小改动（同分支加断言）不触发 fallback：计数变化不算结构抖动', async () => {
  const root = makeVault('jitter-small')
  seedVault(root)
  const wiki = new Wiki(root)
  await rebuildNavigation(wiki)
  appendJsonl(claimShardPath(root, 'c9', '2026-01-02T00:00:00.000Z'),
    claim('c9', 'ent_lib', 'uses', 'ent_model', 'asserted', '2026-01-02T00:00:00.000Z'))
  const { jitter, fallback, index } = await rebuildNavigation(wiki)
  assert.equal(jitter, 0) // 节点成员与边都没变，只有 claimCount 变了
  assert.equal(fallback, false)
  assert.equal(findNode(index.tree, 'Library').claimCount, 2)
  fs.rmSync(root, { recursive: true, force: true })
})

test('结构大幅变化：jitter 超阈值标 fallback:true 并落盘', async () => {
  const root = makeVault('jitter-big')
  seedVault(root)
  const wiki = new Wiki(root)
  await rebuildNavigation(wiki)
  // 换血：实体表整体换成 Organization + Concept，旧断言端点全部失联
  writeEntities(root, [
    { id: 'ent_org', canonical: '某机构', type: 'Organization' },
    { id: 'ent_concept_x', canonical: '某概念X', type: 'Concept' },
  ])
  appendJsonl(claimShardPath(root, 'c10', '2026-02-01T00:00:00.000Z'),
    claim('c10', 'ent_org', 'related_to', 'ent_concept_x', 'asserted', '2026-02-01T00:00:00.000Z'))
  const { jitter, fallback, index } = await rebuildNavigation(wiki)
  assert.ok(jitter > NAV_JITTER_THRESHOLD, `jitter=${jitter} 应 > ${NAV_JITTER_THRESHOLD}`)
  assert.equal(fallback, true)
  assert.equal(index.fallback, true)
  assert.equal(readNavigationIndex(root).fallback, true) // fallback 已持久化
  assert.deepEqual(index.tree.map((n) => n.topic), ['Artifact', 'Concept'])
  assert.deepEqual(findNode(index.tree, 'Artifact').children.map((n) => n.topic), ['Organization'])
  fs.rmSync(root, { recursive: true, force: true })
})

test('navigationJitter：空对空为 0，旧缺失为 null', () => {
  const empty = { version: 1, tree: [], navEdges: [] }
  assert.equal(navigationJitter(null, empty), null)
  assert.equal(navigationJitter(empty, empty), 0)
})

// ---------- 实体导航视图 ----------

test('navigationForEntity：主题路径 + 跨主题链接；未知实体安全返回', () => {
  const idx = buildNavigationIndex(CLAIMS, entityMap(), defaultOntology())
  const theory = navigationForEntity(idx, 'ent_theory')
  assert.equal(theory.found, true)
  assert.deepEqual(theory.homePath, ['Concept', 'Theory'])
  assert.deepEqual(theory.paths, [['Concept', 'Theory'], ['Artifact']])
  assert.ok(theory.links.some((e) => e.kind === 'secondaryParent' && e.to === 'Artifact'))
  assert.ok(theory.links.some((e) => e.kind === 'crossTopic' && e.from === 'ent_paper'))
  const lib = navigationForEntity(idx, 'ent_lib')
  assert.deepEqual(lib.homePath, ['Artifact', 'Library'])
  assert.deepEqual(lib.links, []) // 同分支实体无软链接
  assert.deepEqual(lib.paths, [['Artifact', 'Library']])
  const unknown = navigationForEntity(idx, 'ent_nope')
  assert.equal(unknown.found, false)
  assert.deepEqual(unknown.paths, [])
  assert.equal(navigationForEntity(null, 'ent_theory').found, false)
})

// ---------- 空库安全 ----------

test('空库安全：空输入构建不抛，空 vault 重建产出空树', async () => {
  const idx = buildNavigationIndex([], {}, null)
  assert.deepEqual(idx.tree, [])
  assert.deepEqual(idx.navEdges, [])
  assert.equal(idx.builtAt, null)
  assert.ok(idx.claimsHash.startsWith('sha256:'))
  const root = makeVault('empty')
  const { index, jitter, fallback } = await rebuildNavigation(new Wiki(root))
  assert.deepEqual(index.tree, []) // 全部类空子树被剪枝
  assert.deepEqual(index.navEdges, [])
  assert.equal(jitter, null)
  assert.equal(fallback, false)
  assert.ok(readNavigationIndex(root)) // 空索引也正常落盘可读
  fs.rmSync(root, { recursive: true, force: true })
})
test('导航 stale 判定：只用活跃断言，历史/归档断言不影响（修复刷新仍提示重建）', () => {
  const root = makeVault('stale')
  const live = [claim('c1', 'ent_model', 'uses', 'ent_lib')]
  const archived = [
    claim('c2', 'ent_model', 'uses', 'ent_paper', 'retired'),
    claim('c3', 'ent_model', 'related_to', 'ent_paper', 'superseded'),
  ]
  const index = buildNavigationIndex(live, ENTITIES, defaultOntology())
  // 构建侧与判定侧必须同一口径
  assert.equal(index.claimsHash, navigationClaimsHash(live))
  // 归档/历史断言加入后，哈希不变 → 刷新页面不应再提示「建议重建」
  assert.equal(navigationClaimsHash([...live, ...archived]), index.claimsHash)
  // 活跃断言真的变了，哈希必须变
  assert.notEqual(navigationClaimsHash([...live, claim('c4', 'ent_model', 'depends_on', 'ent_paper')]), index.claimsHash)
  fs.rmSync(root, { recursive: true, force: true })
})
