import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { readOntology, writeOntology } from '../ontology.js'
import { loadNotesPolicy, saveNotesPolicy } from '../notes-policy.js'
import {
  applyProfileBundle,
  coffeeOntology,
  defaultProfile,
  exportProfileBundle,
  genericOntology,
  getProfilePreset,
  importProfileBundle,
  profileBundle,
  profilePromptContext,
  profilePromptContextFrom,
  readProfile,
} from '../profile.js'

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-profile-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return { root, wiki: openVault(root, { autoInit: true }) }
}

test('Profile 预设：通用与咖啡是两套独立本体', () => {
  const generic = getProfilePreset('generic')
  const coffee = getProfilePreset('coffee')
  assert.ok(generic.ontology.classes.Thing)
  assert.equal(generic.ontology.classes.CoffeeBean, undefined)
  assert.ok(coffee.ontology.classes.CoffeeBean)
  assert.ok(coffee.ontology.properties.affects)
  const context = profilePromptContextFrom(coffee.profile, coffee.ontology)
  assert.ok(context.predicates.includes('affects'))
  assert.ok(context.classes.includes('BrewMethod'))
})

test('未初始化库默认展示通用 Profile，而不是私用本体', (t) => {
  const { root } = temp(t)
  const bundle = profileBundle(root)
  assert.equal(bundle.exists, false)
  assert.ok(bundle.ontology.classes.Thing)
  assert.equal(bundle.ontology.classes.Paper, undefined)
  assert.equal(bundle.notesPolicy.default, 'note')
})

test('旧版库（无 profile.json 但已有本体/分类策略/数据）识别为已初始化且不写盘', (t) => {
  const { root } = temp(t)
  writeOntology(root, {
    version: 1,
    classes: { Thing: { parent: null }, Paper: { parent: 'Thing' } },
    properties: { uses: { domain: ['Paper'], range: ['Paper'], conflict: 'supersede' } },
    invariants: [],
  })
  saveNotesPolicy(root, {
    version: 1,
    default: 'exclude',
    rules: [{ match: '【*', class: 'note', reason: 'prefix-note' }],
    classes: { note: { authority: 1, freshnessDays: 180 } },
  })
  assert.equal(readProfile(root), null)
  const bundle = profileBundle(root)
  assert.equal(bundle.exists, true)
  assert.equal(bundle.legacy, true)
  assert.equal(bundle.profile.onboarding.completed, true)
  assert.equal(bundle.profile.name, path.basename(root))
  assert.ok(bundle.ontology.classes.Paper)
  assert.equal(bundle.notesPolicy.default, 'exclude')
  assert.ok(bundle.notesPolicy.rules.some((rule) => rule.match === '【*'))
  assert.equal(readProfile(root), null, '读取旧版库不得自动写 profile.json')
  const context = profilePromptContext(root)
  assert.ok(context.classes.includes('Paper'))
  assert.ok(context.predicates.includes('uses'))
})

test('应用 Profile：写入 profile/ontology/notes-policy/purpose，分类默认不再依赖私用前缀', async (t) => {
  const { root, wiki } = temp(t)
  const result = await applyProfileBundle(wiki, {
    profile: defaultProfile('coffee'),
    ontology: coffeeOntology(),
  })
  assert.equal(result.profile.domain, '咖啡冲煮')
  assert.ok(readProfile(root))
  const ontology = readOntology(root)
  assert.ok(ontology.classes.CoffeeBean)
  assert.ok(ontology.properties.affects)
  const policy = loadNotesPolicy(root)
  assert.equal(policy.default, 'note')
  assert.ok(!policy.rules.some((rule) => rule.match === '【*'))
  const purpose = fs.readFileSync(path.join(root, 'purpose.md'), 'utf8')
  assert.match(purpose, /咖啡冲煮/)
})

test('Profile 与现有知识不兼容时拒绝写入', async (t) => {
  const { wiki } = temp(t)
  wiki.upsertEntity({ id: 'ent_old', canonical: '旧对象', type: 'Library' })
  await assert.rejects(
    () => applyProfileBundle(wiki, { profile: defaultProfile('generic'), ontology: genericOntology() }),
    /与现有知识不兼容/,
  )
})

test('咖啡示例 fixture 为 6–8 篇可读笔记', () => {
  const dir = new URL('../../../fixtures/coffee/', import.meta.url)
  const files = fs.readdirSync(dir).filter((name) => name.endsWith('.md'))
  assert.ok(files.length >= 6 && files.length <= 8, `fixture 数量 ${files.length}`)
  for (const file of files) assert.ok(fs.readFileSync(new URL(file, dir), 'utf8').trim().length > 20)
})

test('Profile 导入导出 round-trip，不含私用字段', () => {
  const bundle = { profile: defaultProfile('coffee'), ontology: coffeeOntology() }
  const exported = importProfileBundle(JSON.stringify({ schema: 'llm-wiki-profile', version: 1, ...bundle }))
  assert.equal(exported.profile.domain, '咖啡冲煮')
  assert.ok(exported.ontology.classes.Grinder)
  assert.ok(!JSON.stringify(exported).includes('D:\\\\桌面'))
})
