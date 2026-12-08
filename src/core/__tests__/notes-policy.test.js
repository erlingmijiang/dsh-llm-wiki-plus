import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import {
  classifyNotesPath,
  classifyNotesTree,
  defaultNotesPolicy,
  loadNotesPolicy,
  matchesNotesRule,
  normalizeNotesPolicy,
} from '../notes-policy.js'

function temporaryVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-notes-policy-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function writeNote(notesRoot, relativePath, text = '# 测试\n') {
  const target = path.join(notesRoot, ...relativePath.split('/'))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text, 'utf8')
}

test('默认类语义与 YAML 策略可生成并回读', (t) => {
  const vault = temporaryVault(t)
  const policy = loadNotesPolicy(vault)
  assert.equal(policy.classes.note.authority, 1)
  assert.equal(policy.classes.note.freshnessDays, 180)
  assert.equal(policy.classes.literature.authority, 1.2)
  assert.equal(policy.classes.literature.freshnessDays, 730)
  assert.equal(policy.classes.reflection.modality, 'belief')
  assert.equal(policy.classes.reflection.freshnessDays, 90)
  assert.ok(fs.existsSync(path.join(vault, '.wiki/notes-policy.yaml')))
  const loaded = loadNotesPolicy(vault)
  assert.deepEqual(loaded.rules, policy.rules)
  assert.deepEqual(loaded.classes, policy.classes)
})

test('目录规则支持 * / ?，并可覆盖权威度与复验天数', (t) => {
  assert.equal(matchesNotesRule('项目-Alpha', '项目-*'), true)
  assert.equal(matchesNotesRule('项目-A', '项目-?'), true)
  assert.equal(matchesNotesRule('项目-Alpha', '项目-?'), false)
  assert.equal(matchesNotesRule('Clippings', 'Clippings/'), true)
  assert.equal(matchesNotesRule('Clippings-old', 'Clippings/'), false)

  const vault = temporaryVault(t)
  const notes = path.join(vault, 'notes')
  writeNote(notes, '项目-Alpha/方案.md', '# 方案\n')
  writeNote(notes, '其他-Beta/方案.md', '# 方案\n')
  const policy = normalizeNotesPolicy({
    ...defaultNotesPolicy(),
    default: 'note',
    rules: [{ match: '项目-*', class: 'note', authority: 0.6, freshnessDays: 365 }],
  })
  const result = classifyNotesTree(notes, policy)
  const alpha = result.entries.find((entry) => entry.path === '项目-Alpha')
  assert.equal(alpha.class, 'note')
  assert.equal(alpha.authority, 0.6)
  assert.equal(alpha.freshnessDays, 365)
  assert.equal(result.files.find((file) => file.path === '项目-Alpha/方案.md').authority, 0.6)
  assert.equal(result.files.find((file) => file.path === '其他-Beta/方案.md').authority, 1)
})

test('通用 Profile：default=note 时未命中目录不会被误排除', (t) => {
  const vault = temporaryVault(t)
  const notes = path.join(vault, 'notes')
  writeNote(notes, '咖啡冲煮/手冲基础.md', '# 手冲\n')
  writeNote(notes, '咖啡冲煮/研磨度.md', '# 研磨\n')
  const policy = normalizeNotesPolicy({ ...defaultNotesPolicy(), default: 'note', rules: [] })
  const result = classifyNotesTree(notes, policy)
  assert.equal(result.counts.note, 1)
  assert.equal(result.files.length, 2)
  assert.equal(result.files[0].class, 'note')
  assert.equal(result.unmatched.length, 0)
  assert.ok(!result.warnings.some((warning) => warning.code === 'UNMATCHED_DIRECTORY'))
})

test('分类只看第一层文件夹，内部目录与文件名不改变父类', (t) => {
  const vault = temporaryVault(t)
  const notes = path.join(vault, 'notes')
  writeNote(notes, '【Agent】智能体/(内部反思)/。文献名.md')
  writeNote(notes, '= 专题笔记 = agentscope/10.1 （进阶）消息广播.md')
  writeNote(notes, '(碎碎念)日记/【不是主笔记】.md')
  writeNote(notes, '。相关书籍资料扩展阅读/研究论文/paper.pdf', 'pdf')

  const result = classifyNotesTree(notes, defaultNotesPolicy())
  const byPath = new Map(result.files.map((file) => [file.path, file]))
  assert.equal(byPath.get('【Agent】智能体/(内部反思)/。文献名.md').class, 'note')
  assert.equal(byPath.get('= 专题笔记 = agentscope/10.1 （进阶）消息广播.md').class, 'note')
  assert.equal(byPath.get('(碎碎念)日记/【不是主笔记】.md').class, 'reflection')
  assert.equal(byPath.get('。相关书籍资料扩展阅读/研究论文/paper.pdf').class, 'literature')
  assert.equal(byPath.get('。相关书籍资料扩展阅读/研究论文/paper.pdf').note, false)
  assert.equal(classifyNotesPath('notes/【Agent】智能体/(日记)/@文献.md').class, 'excluded')
})

test('notes 根目录所有文件均 excluded/root-file，并有提示', (t) => {
  const vault = temporaryVault(t)
  const notes = path.join(vault, 'notes')
  writeNote(notes, 'README.md')
  writeNote(notes, '【看似有前缀】.md')
  writeNote(notes, 'image.png', 'png')

  const result = classifyNotesTree(notes)
  assert.equal(result.rootFiles.length, 3)
  assert.ok(result.rootFiles.every((file) => file.class === 'excluded' && file.reason === 'root-file'))
  assert.equal(result.files.length, 0)
  assert.equal(result.counts.rootFiles, 3)
  assert.ok(result.warnings.some((warning) => warning.code === 'ROOT_FILES' && warning.count === 3))
})

test('@【排除文件】内部【文件名】仍 excluded，内部隐藏路径跳过', (t) => {
  const vault = temporaryVault(t)
  const notes = path.join(vault, 'notes')
  writeNote(notes, '@【排除文件】/【Agent】/主笔记.md')
  writeNote(notes, '【Agent】智能体/.trash/secret.md')
  writeNote(notes, '【Agent】智能体/@temp/draft.md')
  writeNote(notes, '【Agent】智能体/.hidden.md')
  writeNote(notes, '【Agent】智能体/visible.md')

  const result = classifyNotesTree(notes)
  const excluded = result.entries.find((entry) => entry.path === '@【排除文件】')
  assert.equal(excluded.class, 'excluded')
  assert.equal(excluded.files.length, 0)
  assert.equal(classifyNotesPath('@【排除文件】/【Agent】/主笔记.md').class, 'excluded')
  assert.deepEqual(result.files.map((file) => file.path), ['【Agent】智能体/visible.md'])
  assert.equal(result.skipped.length, 3)
  assert.ok(result.skipped.every((entry) => entry.reason === 'hidden-path'))
})

test('inbox、attachments、Clippings 例外语义正确', (t) => {
  const vault = temporaryVault(t)
  const notes = path.join(vault, 'notes')
  writeNote(notes, 'inbox/待归档.md')
  writeNote(notes, 'attachments/说明.md')
  writeNote(notes, 'attachments/image.png', 'png')
  writeNote(notes, 'Clippings/web.md')

  const result = classifyNotesTree(notes)
  const inbox = result.entries.find((entry) => entry.path === 'inbox')
  const attachments = result.entries.find((entry) => entry.path === 'attachments')
  const clippings = result.entries.find((entry) => entry.path === 'Clippings')
  assert.equal(inbox.class, 'note')
  assert.equal(inbox.staging, true)
  assert.equal(inbox.files[0].note, true)
  assert.equal(attachments.class, 'technical')
  assert.ok(attachments.files.every((file) => file.note === false))
  assert.equal(clippings.class, 'excluded')
  assert.equal(clippings.optional, true)
  assert.equal(clippings.files.length, 0)
  assert.equal(result.unmatched.length, 0)
})

test('Clippings 缺失与 notes 根目录缺失都容错', (t) => {
  const vault = temporaryVault(t)
  const notes = path.join(vault, 'notes')
  fs.mkdirSync(notes, { recursive: true })
  const present = classifyNotesTree(notes)
  assert.equal(present.entries.length, 0)
  assert.equal(present.warnings.length, 0)
  assert.ok(!present.entries.some((entry) => entry.path === 'Clippings'))

  const missing = classifyNotesTree(path.join(vault, 'not-created'))
  assert.equal(missing.missing, true)
  assert.deepEqual(missing.entries, [])
  assert.deepEqual(missing.rootFiles, [])
  assert.ok(missing.warnings.every((warning) => warning.code === 'NOTES_ROOT_MISSING'))
})

test('其他顶层目录默认排除并产生 unmatched 告警', (t) => {
  const vault = temporaryVault(t)
  const notes = path.join(vault, 'notes')
  writeNote(notes, 'Foo/不会入库.md')

  const result = classifyNotesTree(notes)
  assert.deepEqual(result.unmatched, ['Foo'])
  assert.equal(result.entries[0].class, 'excluded')
  assert.equal(result.entries[0].reason, 'unmatched')
  assert.equal(result.files.length, 0)
  assert.ok(result.warnings.some((warning) => warning.code === 'UNMATCHED_DIRECTORY' && warning.path === 'Foo'))
})
