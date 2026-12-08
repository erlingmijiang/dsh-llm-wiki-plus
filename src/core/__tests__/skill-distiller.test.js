// P2-8 回归：知识蒸馏为研究技能（skill-distiller）。
// 验收点：五要素齐全 / 版本标注 / 确定性（两次深相等）/ 只读真相（不写 claims）/
//         过期清理只动 wiki/skills/ / 断言不足主题不生成 / 未知项不虚构。
// 全部用 os.tmpdir() 临时 vault，不写死任何本机绝对路径。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { openVault } from '../lib.js'
import { claimShardPath } from '../store.js'
import { readOntology, writeOntology } from '../ontology.js'
import { registerQuestion, readLedger } from '../question-ledger.js'
import {
  distillSkills, buildSkillPackage, writeSkillExports, readSkillIndex,
} from '../skill-distiller.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-distill-${tag}-`)) }
const T = { asserted_at: '2026-01-01T00:00:00.000Z' }
const T2 = { asserted_at: '2026-02-01T00:00:00.000Z' }
const ev = (src, loc, extra = {}) => [{ src, hash: 'testhash00000000', loc, ...extra }]
const NOEV_ID = 'clm_noevfixture00000000000000'

/** 多主题夹具：Artifact 5 条（含 1 条无证据）、Concept 4 条（含 1 条 contested）、Paper 1 条（不足）。
 *  台账登记一个与 Artifact 相关的缺口问题 + 一个与任何主题都无关的 missing 问题。 */
async function seedVault(tag = 'seed') {
  const wiki = openVault(tmp(tag), { autoInit: true })
  const ents = [
    ['ent_kv', 'KV Cache', 'Artifact'],
    ['ent_mem', '显存', 'Artifact'],
    ['ent_bm25', 'BM25', 'Artifact'],
    ['ent_idf', 'IDF', 'Artifact'],
    ['ent_iso', '孤岛', 'Artifact'],
    ['ent_wm', '世界模型', 'Concept'],
    ['ent_pred', '预测编码', 'Concept'],
    ['ent_free', '自由能原理', 'Concept'],
    ['ent_paper', '某论文', 'Paper'],
  ]
  for (const [id, canonical, type] of ents) wiki.upsertEntity({ id, canonical, type })
  await wiki.assert({ s: 'ent_kv', p: 'uses', o: 'ent_mem', conf: 0.9, ev: ev('notes/a.md', 'chunk:0', { quote: 'SECRET-QUOTE-TEXT-A' }), t: T })
  await wiki.assert({ s: 'ent_bm25', p: 'uses', o: 'ent_idf', conf: 0.9, ev: ev('notes/b.md', 'chunk:1'), t: T })
  await wiki.assert({ s: 'ent_kv', p: 'related_to', o: 'ent_bm25', conf: 0.8, ev: ev('notes/a.md', 'chunk:2'), t: T })
  // 新 locator 契约（与旧 loc 并存）
  await wiki.assert({ s: 'ent_bm25', p: 'related_to', o: 'ent_kv', conf: 0.8, ev: [{ src: 'notes/c.md', hash: 'testhash00000000', locator: 'L1-L2' }], t: T2 })
  await wiki.assert({ s: 'ent_wm', p: 'related_to', o: 'ent_pred', conf: 0.7, ev: ev('notes/d.md', 'chunk:0'), t: T })
  await wiki.assert({ s: 'ent_pred', p: 'related_to', o: 'ent_free', conf: 0.7, ev: ev('notes/d.md', 'chunk:1'), t: T })
  await wiki.assert({ s: 'ent_wm', p: 'related_to', o: 'ent_free', conf: 0.7, ev: ev('notes/e.md', 'chunk:0'), t: T })
  await wiki.assert({ s: 'ent_free', p: 'related_to', o: 'ent_wm', conf: 0.6, status: 'contested', ev: ev('notes/f.md', 'chunk:0'), t: T })
  await wiki.assert({ s: 'ent_paper', p: 'related_to', o: 'ent_wm', conf: 0.7, ev: ev('notes/g.md', 'chunk:0'), t: T })
  // 无证据断言：绕过闸门直写 JSONL，模拟库内真实缺口（健康扫描同样按 ev 为空判定）。
  const shard = claimShardPath(wiki.vaultRoot, NOEV_ID, T.asserted_at)
  fs.mkdirSync(path.dirname(shard), { recursive: true })
  fs.writeFileSync(shard, JSON.stringify({
    id: NOEV_ID, s: 'ent_kv', p: 'uses', o: 'ent_mem', q: null, ev: [],
    t: { asserted_at: T.asserted_at }, conf: 0.5, status: 'asserted', modality: 'fact',
    source_class: 'note', supersedes: [], superseded_by: null, derived: null, pages: [],
  }) + '\n', 'utf8')
  await wiki.rebuildIndex()
  // 与 Artifact 相关（覆盖命中 kv 断言）但必然非 covered 的长问题；以及完全无关的 missing 问题。
  await registerQuestion(wiki, { text: 'KV Cache 在多模态扩散模型中的量化压缩与稀疏化部署方法', source: 'user' })
  await registerQuestion(wiki, { text: '量子纠缠退相干', source: 'user' })
  return wiki
}

/** 取 markdown 中某个二级章节的正文（到下一个二级标题为止）。 */
function section(md, title) {
  const head = `## ${title}`
  const start = md.indexOf(head)
  assert.ok(start >= 0, `缺少章节：${title}`)
  const rest = md.slice(start + head.length)
  const end = rest.search(/\n## /)
  return end >= 0 ? rest.slice(0, end) : rest
}

/** 目录树快照：[相对路径, 内容 sha256]，用于证明「只读真相」。 */
function treeSnapshot(root) {
  const out = []
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const ent of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile()) {
        out.push([
          path.relative(root, full).replace(/\\/g, '/'),
          crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex'),
        ])
      }
    }
  }
  walk(root)
  return out
}

const FIVE = ['适用范围', '研究步骤', '证据约束', '退出条件', '未知项']

test('distillSkills：按本体类自动分区，五要素齐全 + 版本标注', async () => {
  const wiki = await seedVault('five')
  const r = await distillSkills(wiki)
  const slugs = r.packages.map((p) => p.slug)
  assert.deepEqual(slugs, ['artifact', 'concept'])
  assert.equal(r.ontologyVersion, 1)
  assert.match(r.claimsHash, /^sha256:[0-9a-f]{64}$/)
  for (const pkg of r.packages) {
    assert.ok(pkg.markdown.startsWith('---\n'), '应有 frontmatter')
    assert.ok(pkg.markdown.includes('type: research-skill'))
    for (const t of FIVE) section(pkg.markdown, t)
    const ver = section(pkg.markdown, '版本标注')
    assert.ok(ver.includes(`ontologyVersion: ${pkg.meta.ontologyVersion}`))
    assert.ok(ver.includes(pkg.meta.claimsHash))
    assert.ok(ver.includes('builtAt:'))
    assert.ok(ver.includes('源版本'))
    assert.equal(pkg.meta.ontologyVersion, 1)
    assert.match(pkg.meta.claimsHash, /^sha256:[0-9a-f]{64}$/)
    assert.ok(pkg.markdown.includes(pkg.meta.claimsHash))
  }
  // builtAt 取包内断言最新时间（确定性）：Artifact 含 T2 断言，Concept 全是 T。
  const artifact = r.packages.find((p) => p.slug === 'artifact')
  const concept = r.packages.find((p) => p.slug === 'concept')
  assert.equal(artifact.meta.builtAt, T2.asserted_at)
  assert.equal(concept.meta.builtAt, T.asserted_at)
  assert.equal(artifact.meta.claimCount, 5)
  assert.equal(concept.meta.claimCount, 4)
})

test('证据引用：src + locator（新旧契约）+ hash，不复制引文全文', async () => {
  const wiki = await seedVault('evidence')
  const r = await distillSkills(wiki)
  const md = r.packages.find((p) => p.slug === 'artifact').markdown
  const evid = section(md, '证据约束')
  assert.ok(evid.includes('notes/a.md'))
  assert.ok(evid.includes('chunk:0'), '旧 loc 契约应展示')
  assert.ok(evid.includes('L1-L2'), '新 locator 契约应展示')
  assert.ok(evid.includes('hash:testhash00000000'))
  assert.ok(evid.includes('KV Cache **uses** 显存'), '证据清单应展示实体 canonical 名而非裸 id')
  assert.ok(!md.includes('SECRET-QUOTE-TEXT-A'), '不得复制 ev.quote 全文')
})

test('确定性：两次蒸馏深相等；两次导出字节一致', async () => {
  const wiki = await seedVault('determinism')
  const r1 = await distillSkills(wiki)
  const r2 = await distillSkills(wiki)
  assert.deepEqual(r1, r2, '同输入必须同输出')
  writeSkillExports(wiki.vaultRoot, r1.packages)
  const file = path.join(wiki.vaultRoot, 'wiki', 'skills', 'artifact', 'SKILL.md')
  const index = path.join(wiki.vaultRoot, 'wiki', 'skills', 'INDEX.md')
  const before = [fs.readFileSync(file, 'utf8'), fs.readFileSync(index, 'utf8')]
  writeSkillExports(wiki.vaultRoot, r2.packages)
  assert.deepEqual([fs.readFileSync(file, 'utf8'), fs.readFileSync(index, 'utf8')], before)
})

test('只读真相：蒸馏 + 导出 + 读清单前后，wiki/skills/ 之外全库不变', async () => {
  const wiki = await seedVault('readonly')
  const exclude = (rows) => rows.filter(([rel]) => !rel.startsWith('wiki/skills/'))
  const before = exclude(treeSnapshot(wiki.vaultRoot))
  assert.ok(before.some(([rel]) => rel.startsWith('.wiki/claims/')), '快照应覆盖 claims 真相')
  const r = await distillSkills(wiki)
  writeSkillExports(wiki.vaultRoot, r.packages)
  await readSkillIndex(wiki.vaultRoot)
  const after = exclude(treeSnapshot(wiki.vaultRoot))
  assert.deepEqual(after, before, 'claims/ontology/.wiki 与其余 wiki/ 文件一律不得改动')
})

test('断言不足主题不生成；显式 topics 支持类名/实体名/未知主题', async () => {
  const wiki = await seedVault('topics')
  const auto = await distillSkills(wiki)
  const paper = auto.skipped.find((s) => s.topic === 'Paper')
  assert.ok(paper, 'Paper 只有 1 条断言，应跳过')
  assert.equal(paper.claimCount, 1)
  assert.ok(!auto.packages.some((p) => p.slug === 'paper'))

  const onlyConcept = await distillSkills(wiki, { topics: ['Concept'] })
  assert.deepEqual(onlyConcept.packages.map((p) => p.slug), ['concept'])

  const entityTopic = await distillSkills(wiki, { topics: ['世界模型'] })
  assert.equal(entityTopic.packages.length, 1)
  assert.equal(entityTopic.packages[0].slug, '世界模型')
  assert.equal(entityTopic.packages[0].meta.topic.kind, 'entity')
  assert.equal(entityTopic.packages[0].meta.topic.entityId, 'ent_wm')

  const thin = await distillSkills(wiki, { topics: ['某论文'] })
  assert.equal(thin.packages.length, 0)
  assert.ok(thin.skipped[0].reason.includes('断言不足'))

  const unknown = await distillSkills(wiki, { topics: ['不存在的主题'] })
  assert.equal(unknown.packages.length, 0)
  assert.ok(unknown.skipped[0].reason.includes('未找到'))
})

test('未知项：只列真实缺口（无证据断言/相关台账问题/结构缺口），无关问题不入包', async () => {
  const wiki = await seedVault('gaps')
  const r = await distillSkills(wiki)
  const artifact = r.packages.find((p) => p.slug === 'artifact')
  const concept = r.packages.find((p) => p.slug === 'concept')
  const unknownA = section(artifact.markdown, '未知项')
  assert.ok(unknownA.includes('clm_noevfixture00000000000000'), '无证据断言必须列出')
  assert.ok(unknownA.includes('孤岛'), '孤岛实体是 Artifact 范围真实结构缺口')
  assert.ok(unknownA.includes('量化压缩'), '相关台账缺口问题必须列出')
  assert.ok(!unknownA.includes('量子纠缠退相干'), '与主题无关的问题不得塞入')
  const unknownC = section(concept.markdown, '未知项')
  assert.ok(!unknownC.includes('clm_noevfixture00000000000000'))
  assert.ok(!unknownC.includes('量化压缩'), 'Artifact 的问题不得串到 Concept')
  // 不虚构：未知项里出现的每个 q_/clm_ id 都必须真实存在于台账/断言库。
  const ledgerIds = new Set(readLedger(wiki.vaultRoot).questions.map((q) => q.id))
  const claimIds = new Set((await wiki.allClaims()).map((c) => c.id))
  for (const m of unknownA.matchAll(/`(q_[^`]+)`/g)) assert.ok(ledgerIds.has(m[1]), `虚构问题 id：${m[1]}`)
  for (const m of unknownA.matchAll(/`(clm_[^`]+)`/g)) assert.ok(claimIds.has(m[1]), `虚构断言 id：${m[1]}`)
})

test('buildSkillPackage 纯函数：空缺口不虚构；给定缺口原样列出；两次深相等', () => {
  const ont = { version: 3, classes: { Concept: { parent: null } }, properties: {} }
  const entities = {
    ent_a: { id: 'ent_a', canonical: '甲概念', type: 'Concept' },
    ent_b: { id: 'ent_b', canonical: '乙概念', type: 'Concept' },
    ent_c: { id: 'ent_c', canonical: '丙概念', type: 'Concept' },
  }
  const mk = (id, s, o, extra = {}) => ({
    id, s, p: 'related_to', o, q: null,
    ev: [{ src: 'notes/x.md', hash: 'h1', loc: 'chunk:0' }],
    t: { asserted_at: '2026-03-01T00:00:00.000Z' }, conf: 0.8, status: 'asserted',
    modality: 'fact', source_class: 'note', supersedes: [], pages: [], ...extra,
  })
  const claims = [mk('clm_a1', 'ent_a', 'ent_b'), mk('clm_a2', 'ent_b', 'ent_c'), mk('clm_a3', 'ent_a', 'ent_c')]
  const topic = { kind: 'class', name: 'Concept', className: 'Concept' }

  const p1 = buildSkillPackage(topic, claims, entities, ont, {})
  const p2 = buildSkillPackage(topic, claims, entities, ont, {})
  assert.deepEqual(p1, p2, '纯函数两次调用必须深相等')
  assert.equal(p1.slug, 'concept')
  assert.equal(p1.meta.ontologyVersion, 3)
  assert.equal(p1.meta.builtAt, '2026-03-01T00:00:00.000Z')
  assert.equal(p1.meta.claimCount, 3)
  assert.match(p1.meta.claimsHash, /^sha256:[0-9a-f]{64}$/)
  const unknown1 = section(p1.markdown, '未知项')
  assert.ok(unknown1.includes('当前未登记缺口'), '没有缺口必须明说，不得编造')
  assert.ok(!unknown1.includes('clm_'), '无缺口时不得出现任何断言 id')

  // 给定真实缺口：无证据断言 + 结构缺口 + 台账 missing，只列这些，不多不少。
  const gaps = {
    structural: [{ kind: 'isolated_entity', title: '孤岛实体 丁', why: '没有任何断言连接', severity: 'warn', refs: ['ent_d'] }],
    questions: [{ id: 'q_real', text: '真实问题', coverage: [{ reqId: 'req_1', text: '真实要求', status: 'missing', claimIds: [] }] }],
  }
  const p3 = buildSkillPackage(topic, [...claims, mk('clm_a4', 'ent_a', 'ent_b', { ev: [] })], entities, ont, gaps)
  const unknown3 = section(p3.markdown, '未知项')
  assert.ok(unknown3.includes('clm_a4'))
  assert.ok(unknown3.includes('孤岛实体 丁'))
  assert.ok(unknown3.includes('q_real'))
  assert.ok(unknown3.includes('真实要求'))
  assert.ok(unknown3.includes('missing'))
  assert.ok(!unknown3.includes('戊'), '不得虚构未给出的实体/缺口')
  assert.equal(p3.meta.gapCount, 3)
  for (const t of FIVE) section(p3.markdown, t)
})

test('writeSkillExports + readSkillIndex：INDEX 回读一致，全部 fresh', async () => {
  const wiki = await seedVault('index')
  const r = await distillSkills(wiki)
  const res = writeSkillExports(wiki.vaultRoot, r.packages)
  assert.equal(res.written.length, 2)
  assert.ok(fs.existsSync(res.index))
  const idx = await readSkillIndex(wiki.vaultRoot)
  assert.equal(idx.exists, true)
  assert.equal(idx.packages.length, 2)
  assert.equal(idx.current.claimsHash, r.claimsHash)
  for (const entry of idx.packages) {
    assert.equal(entry.stale, false)
    assert.deepEqual(entry.staleReasons, [])
    const pkg = r.packages.find((p) => p.slug === entry.slug)
    assert.equal(entry.claimsHash, pkg.meta.claimsHash)
    assert.equal(entry.ontologyVersion, pkg.meta.ontologyVersion)
    assert.ok(fs.existsSync(path.join(wiki.vaultRoot, entry.path)))
  }
})

test('失效判断：断言变化只影响对应主题；文件缺失/本体升级同样标 stale', async () => {
  const wiki = await seedVault('stale')
  const r = await distillSkills(wiki)
  writeSkillExports(wiki.vaultRoot, r.packages)

  // 新增一条 Artifact 断言：只有 artifact 包 stale，concept 包不受影响。
  await wiki.assert({ s: 'ent_kv', p: 'uses', o: 'ent_idf', conf: 0.9, ev: ev('notes/h.md', 'chunk:0'), t: T })
  let idx = await readSkillIndex(wiki.vaultRoot)
  const artifact = idx.packages.find((p) => p.slug === 'artifact')
  const concept = idx.packages.find((p) => p.slug === 'concept')
  assert.equal(artifact.stale, true)
  assert.ok(artifact.staleReasons.includes('claimsHash 不一致'))
  assert.equal(concept.stale, false)

  // 导出文件缺失 → stale（只重建导出物即可修复）。
  fs.unlinkSync(path.join(wiki.vaultRoot, 'wiki', 'skills', 'concept', 'SKILL.md'))
  idx = await readSkillIndex(wiki.vaultRoot)
  const concept2 = idx.packages.find((p) => p.slug === 'concept')
  assert.ok(concept2.staleReasons.includes('导出文件缺失'))

  // 本体版本升级 → 全部 stale。
  const ont = readOntology(wiki.vaultRoot)
  writeOntology(wiki.vaultRoot, { ...ont, version: 2 })
  idx = await readSkillIndex(wiki.vaultRoot)
  for (const entry of idx.packages) {
    assert.ok(entry.staleReasons.includes('ontologyVersion 不一致'))
  }
})

test('过期清理：只删 wiki/skills/ 内本模块产物，外来文件与其余目录一律不动', async () => {
  const wiki = await seedVault('cleanup')
  const r1 = await distillSkills(wiki)
  writeSkillExports(wiki.vaultRoot, r1.packages)
  const skills = path.join(wiki.vaultRoot, 'wiki', 'skills')
  // 外来文件：skills 根目录、旧 slug 目录内、wiki 其他目录、notes。
  fs.writeFileSync(path.join(skills, 'FOREIGN.md'), '外来文件，不得删除', 'utf8')
  fs.writeFileSync(path.join(skills, 'artifact', 'extra.txt'), 'slug 目录内的外来文件', 'utf8')
  fs.mkdirSync(path.join(wiki.vaultRoot, 'wiki', 'entities'), { recursive: true })
  fs.writeFileSync(path.join(wiki.vaultRoot, 'wiki', 'entities', 'keep.md'), '保留', 'utf8')
  fs.writeFileSync(path.join(wiki.vaultRoot, 'notes', 'keep.md'), '保留', 'utf8')

  // 重建为只含「世界模型」实体主题的新导出。
  const r2 = await distillSkills(wiki, { topics: ['世界模型'] })
  const res = writeSkillExports(wiki.vaultRoot, r2.packages)
  assert.deepEqual([...res.removed].sort(), ['artifact', 'concept'])
  assert.ok(!fs.existsSync(path.join(skills, 'artifact', 'SKILL.md')), '过期 SKILL.md 应删除')
  assert.ok(fs.existsSync(path.join(skills, 'artifact', 'extra.txt')), '外来文件必须保留')
  assert.ok(!fs.existsSync(path.join(skills, 'concept')), '空目录应移除')
  assert.equal(fs.readFileSync(path.join(skills, 'FOREIGN.md'), 'utf8'), '外来文件，不得删除')
  assert.ok(fs.existsSync(path.join(wiki.vaultRoot, 'wiki', 'entities', 'keep.md')))
  assert.ok(fs.existsSync(path.join(wiki.vaultRoot, 'notes', 'keep.md')))
  assert.ok(fs.existsSync(path.join(skills, '世界模型', 'SKILL.md')))
  const idx = await readSkillIndex(wiki.vaultRoot)
  assert.deepEqual(idx.packages.map((p) => p.slug), ['世界模型'])
})

test('空 packages 清空本模块导出；非法 slug 拒绝且不越界写', async () => {
  const wiki = await seedVault('empty')
  const r = await distillSkills(wiki)
  writeSkillExports(wiki.vaultRoot, r.packages)
  const res = writeSkillExports(wiki.vaultRoot, [])
  assert.deepEqual([...res.removed].sort(), ['artifact', 'concept'])
  const idx = await readSkillIndex(wiki.vaultRoot)
  assert.equal(idx.exists, true)
  assert.equal(idx.packages.length, 0)

  assert.throws(() => writeSkillExports(wiki.vaultRoot, [{ slug: '../evil', markdown: 'x', meta: {} }]), /非法 slug/)
  assert.throws(() => writeSkillExports(wiki.vaultRoot, [{ slug: 'a/b', markdown: 'x', meta: {} }]), /非法 slug/)
  assert.ok(!fs.existsSync(path.join(wiki.vaultRoot, 'wiki', 'evil')), '不得越界创建目录')
})

test('readSkillIndex：无 INDEX 返回 exists:false', async () => {
  const vault = tmp('noindex')
  openVault(vault, { autoInit: true })
  const idx = await readSkillIndex(vault)
  assert.equal(idx.exists, false)
  assert.deepEqual(idx.packages, [])
})

test('slug 撞名：确定性追加 -2 后缀，两个主题各自成包', async () => {
  const wiki = openVault(tmp('collide'), { autoInit: true })
  wiki.upsertEntity({ id: 'ent_x', canonical: 'Alpha Beta', type: 'Artifact' })
  wiki.upsertEntity({ id: 'ent_y', canonical: 'Alpha-Beta', type: 'Artifact' })
  wiki.upsertEntity({ id: 'ent_z', canonical: 'Gamma', type: 'Artifact' })
  const pairs = [
    ['ent_x', 'related_to', 'ent_z'], ['ent_y', 'related_to', 'ent_z'],
    ['ent_x', 'related_to', 'ent_y'], ['ent_y', 'related_to', 'ent_x'],
    ['ent_x', 'uses', 'ent_z'], ['ent_y', 'uses', 'ent_z'],
  ]
  for (const [s, p, o] of pairs) {
    await wiki.assert({ s, p, o, conf: 0.8, ev: ev('notes/s.md', 'chunk:0'), t: T })
  }
  const r = await distillSkills(wiki, { topics: ['Alpha Beta', 'Alpha-Beta'] })
  assert.deepEqual(r.packages.map((p) => p.slug), ['alpha-beta', 'alpha-beta-2'])
  assert.equal(r.packages[0].meta.topic.entityId, 'ent_x')
  assert.equal(r.packages[1].meta.topic.entityId, 'ent_y')
  // 撞名解决后导出/回读仍一致。
  writeSkillExports(wiki.vaultRoot, r.packages)
  const idx = await readSkillIndex(wiki.vaultRoot)
  assert.deepEqual(idx.packages.map((p) => p.slug), ['alpha-beta', 'alpha-beta-2'])
  for (const entry of idx.packages) assert.equal(entry.stale, false)
})
