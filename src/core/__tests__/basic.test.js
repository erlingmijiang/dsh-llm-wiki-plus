import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ulid } from '../ulid.js'
import { createClaim, validateClaimShape, CLAIM_STATUS } from '../claim.js'
import { parseYamlLite, stringifyYamlLite } from '../yaml-lite.js'
import { tokenize, SearchIndex, makeDoc } from '../search-index.js'
import { defaultOntology, validateAgainstOntology, checkCanonicalUniqueness, checkSupersedeAcyclic } from '../ontology.js'
import { generateSchema } from '../schema-gen.js'
import { renderClaimLine, renderEntityPage, slugify, claimAnchorOpen, claimAnchorClose } from '../render.js'
import { openVault } from '../lib.js'

test('ulid 26 字符且单调可读', () => {
  const a = ulid(1700000000000)
  const b = ulid(1700000000001)
  assert.equal(a.length, 26)
  assert.equal(b.length, 26)
  assert.ok(a < b)
})

test('createClaim 形状校验', () => {
  const c = createClaim({
    s: 'ent_a', p: 'uses', o: 'ent_b',
    ev: [{ src: 'x.md', hash: 'h' }],
    t: { asserted_at: new Date().toISOString() },
    conf: 0.9,
  })
  assert.ok(c.id.startsWith('clm_'))
  assert.equal(c.status, CLAIM_STATUS.ASSERTED)
  assert.deepEqual(c.supersedes, [])
})

test('createClaim 拒绝缺证据', () => {
  assert.throws(() => createClaim({
    s: 'a', p: 'b', o: 'c', ev: [], t: { asserted_at: 'x' }, conf: 1,
  }), /形状不合法/)
})

test('yaml-lite 解析与回写', () => {
  const doc = parseYamlLite(`
version: 3
classes:
  Library:
    parent: Artifact
    disjoint_with: [Paper, Organization]
properties:
  uses: {domain: [Artifact], range: [Artifact], conflict: supersede}
`)
  assert.equal(doc.version, 3)
  assert.deepEqual(doc.classes.Library.disjoint_with, ['Paper', 'Organization'])
  assert.equal(doc.properties.uses.conflict, 'supersede')
  const out = stringifyYamlLite(doc)
  const round = parseYamlLite(out)
  assert.deepEqual(round, doc)
})

test('tokenize 中文二元组 + 英文', () => {
  const t = tokenize('大语言模型 LLM Agent')
  assert.ok(t.includes('大语'))
  assert.ok(t.includes('语言'))
  assert.ok(t.includes('模型'))
  assert.ok(t.includes('llm'))
  assert.ok(t.includes('agent'))
})

test('SearchIndex 增删查', () => {
  const idx = new SearchIndex()
  idx.add(makeDoc({ id: 'a', kind: 'entity', title: 'React 框架', body: '前端 UI 库' }))
  idx.add(makeDoc({ id: 'b', kind: 'entity', title: 'Vue 框架', body: '也是前端' }))
  const hits = idx.search('React')
  assert.equal(hits.length, 1)
  assert.equal(hits[0].doc.id, 'a')
  const cjk = idx.search('前端')
  assert.equal(cjk.length, 2)
})

test('defaultOntology 校验 domain/range', () => {
  const ont = defaultOntology()
  const entities = {
    ent_lib: { id: 'ent_lib', canonical: 'React', type: 'Library' },
    ent_paper: { id: 'ent_paper', canonical: 'Attention is All You Need', type: 'Paper' },
    ent_theory: { id: 'ent_theory', canonical: 'Attention', type: 'Theory' },
  }
  // Library uses Library → 通过（Artifact 父类匹配）
  const ok = validateAgainstOntology(
    { s: 'ent_lib', p: 'uses', o: 'ent_lib' },
    entities, ont
  )
  assert.deepEqual(ok, [])

  // Paper proposes Theory → 通过
  const ok2 = validateAgainstOntology(
    { s: 'ent_paper', p: 'proposes', o: 'ent_theory' },
    entities, ont
  )
  assert.deepEqual(ok2, [])

  // Theory proposes Library → 拒绝（domain 不符）
  const bad = validateAgainstOntology(
    { s: 'ent_theory', p: 'proposes', o: 'ent_lib' },
    entities, ont
  )
  assert.ok(bad.length > 0)
})

test('canonical 唯一性', () => {
  const entities = {
    a: { id: 'a', canonical: 'React', aliases: ['ReactJS'] },
    b: { id: 'b', canonical: 'react', aliases: [] },
  }
  const errs = checkCanonicalUniqueness(entities)
  assert.ok(errs.length > 0)
})

test('取代链成环检测', () => {
  const claims = [
    { id: 'x', supersedes: ['y'] },
    { id: 'y', supersedes: ['x'] },
  ]
  const errs = checkSupersedeAcyclic(claims)
  assert.ok(errs.length > 0)
})

test('generateSchema 含 Page Types 与不变式', () => {
  const ont = defaultOntology()
  const md = generateSchema(ont)
  assert.ok(md.includes('## Page Types'))
  assert.ok(md.includes('## 不变式'))
  assert.ok(md.includes('library'))
  assert.ok(md.includes('every_claim_has_evidence'))
})

test('renderClaimLine 与锚点', () => {
  const entities = {
    ent_a: { id: 'ent_a', canonical: 'React', type: 'Library' },
    ent_b: { id: 'ent_b', canonical: 'Redux', type: 'Library' },
  }
  const claim = {
    id: 'clm_x',
    s: 'ent_a', p: 'uses', o: 'ent_b',
    t: { effective_from: '2020-01-01', effective_to: null },
    status: 'asserted',
  }
  const line = renderClaimLine(claim, entities)
  assert.ok(line.includes('React'))
  assert.ok(line.includes('Redux'))
  assert.ok(line.includes('uses'))
  assert.ok(claimAnchorOpen('clm_x').includes('clm_x'))
  assert.ok(claimAnchorClose('clm_x').includes('clm_x'))
})

test('slugify 中文与大小写', () => {
  assert.equal(slugify('React 框架'), 'react-框架')
  assert.equal(slugify('Hello World'), 'hello-world')
})

test('openVault 初始化与端到端 assert', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-m0-'))
  const wiki = openVault(tmp, { autoInit: true })
  assert.ok(wiki.isInitialized())

  wiki.upsertEntity({ id: 'ent_a', canonical: 'React', type: 'Library' })
  wiki.upsertEntity({ id: 'ent_b', canonical: 'Redux', type: 'Library' })

  const claim = await wiki.assert({
    s: 'ent_a', p: 'uses', o: 'ent_b',
    ev: [{ src: 'test.md', hash: 'h1' }],
    t: { asserted_at: new Date().toISOString() },
    conf: 0.9,
  })
  assert.ok(claim.id)

  const all = await wiki.allClaims()
  assert.equal(all.length, 1)

  await wiki.renderAll()
  const entityPage = path.join(tmp, 'wiki', 'entities', 'react.md')
  assert.ok(fs.existsSync(entityPage))
  const text = fs.readFileSync(entityPage, 'utf8')
  assert.ok(text.includes('React'))
  assert.ok(text.includes('Redux'))

  const idx = await wiki.rebuildIndex()
  assert.ok(idx.docs >= 2)

  const searchIdx = wiki.loadSearchIndex()
  const hits = searchIdx.search('React')
  assert.ok(hits.length > 0)

  const health = await wiki.health()
  assert.equal(health.entities, 2)
  assert.equal(health.claims, 1)
})
