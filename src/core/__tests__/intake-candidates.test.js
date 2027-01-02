import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureVault } from '../store.js'
import { listIntakeCandidates, validateIntakeSources } from '../intake-candidates.js'

function fixture() {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-intake-candidates-'))
  ensureVault(vault)
  const write = (rel, text = '# 内容') => {
    const full = path.join(vault, ...rel.split('/'))
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, text)
  }
  write('sources/incoming/a.md')
  write('raw/sources/old.md')
  write('sources/incoming/image.png', 'png')
  write('notes/【Agent】智能体/ok.md')
  write('notes/(碎碎念)/thought.md')
  write('notes/。文献/paper.pdf', '%PDF')
  write('notes/。博客/example.scroll.html', '<html></html>')
  write('notes/@【排除文件】/no.md')
  write('notes/root.md')
  return vault
}

test('摄入候选同时包含 sources 与有效 notes，根目录和排除项不进入', () => {
  const vault = fixture()
  const result = listIntakeCandidates(vault)
  const paths = result.candidates.map((item) => item.path)
  for (const expected of ['sources/incoming/a.md', 'raw/sources/old.md', 'notes/【Agent】智能体/ok.md', 'notes/(碎碎念)/thought.md']) {
    assert.ok(paths.includes(expected), expected)
  }
  const pdf = result.candidates.find((item) => item.path === 'notes/。文献/paper.pdf')
  assert.ok(pdf, 'PDF 应成为可直接摄入的候选')
  assert.equal(pdf.kind, 'pdf')
  assert.equal(pdf.document, true)
  assert.equal(result.counts.pdf, 1)
  const scroll = result.candidates.find((item) => item.path === 'notes/。博客/example.scroll.html')
  assert.ok(scroll, '.scroll.html 应成为可直接摄入的候选')
  assert.equal(scroll.kind, 'scroll')
  assert.equal(scroll.document, true)
  assert.equal(result.counts.scroll, 1)
  assert.ok(!paths.includes('notes/root.md'))
  assert.ok(!paths.some((p) => p.includes('@【排除文件】')))
  assert.ok(result.needsProcessing.some((item) => item.path === 'sources/incoming/image.png' && item.kind === 'image'))
  assert.ok(!result.needsProcessing.some((item) => item.path === 'notes/。文献/paper.pdf'))
  assert.equal(result.rootFiles.length, 1)
})

test('启动白名单接受笔记直读并拒绝路径穿越、草稿与二进制', () => {
  const vault = fixture()
  const valid = validateIntakeSources(vault, ['notes/【Agent】智能体/ok.md', 'sources/incoming/a.md', 'notes/。文献/paper.pdf', 'notes/。博客/example.scroll.html', 'notes/【Agent】智能体/ok.md'])
  assert.deepEqual(valid, ['notes/【Agent】智能体/ok.md', 'sources/incoming/a.md', 'notes/。文献/paper.pdf', 'notes/。博客/example.scroll.html'])
  for (const bad of ['../outside.md', 'notes/root.md', 'sources/incoming/image.png']) {
    assert.throws(() => validateIntakeSources(vault, [bad]), (error) => error.code === 'INTAKE_SOURCE_INVALID')
  }
})

test('超过 20 个候选必须显式 all=true', () => {
  const vault = fixture()
  const sources = []
  for (let i = 0; i < 21; i++) {
    const rel = `sources/incoming/f${i}.md`
    fs.writeFileSync(path.join(vault, 'sources', 'incoming', `f${i}.md`), `# ${i}`)
    sources.push(rel)
  }
  assert.throws(() => validateIntakeSources(vault, sources), (error) => error.code === 'INTAKE_TOO_MANY')
  assert.equal(validateIntakeSources(vault, sources, { all: true }).length, 21)
})

test('notes 或 Clippings 不存在时扫描不报错', () => {
  const vault = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-intake-empty-'))
  ensureVault(vault)
  const result = listIntakeCandidates(vault)
  assert.deepEqual(result.candidates, [])
  assert.equal(result.counts.needsProcessing, 0)
})

test('笔记引用的本地图片随笔记摄入，不再单列「需要先转换」', () => {
  const vault = fixture()
  const dir = path.join(vault, 'notes', '【Agent】智能体')
  fs.writeFileSync(path.join(dir, 'shot.png'), 'png')
  fs.appendFileSync(path.join(dir, 'ok.md'), '\n![[shot.png]]\n')
  const result = listIntakeCandidates(vault)
  assert.ok(result.candidates.some((c) => c.path === 'notes/【Agent】智能体/ok.md'))
  assert.ok(!result.needsProcessing.some((n) => n.path === 'notes/【Agent】智能体/shot.png'))

  fs.writeFileSync(path.join(dir, 'orphan.png'), 'png')
  const again = listIntakeCandidates(vault)
  assert.ok(again.needsProcessing.some((n) => n.path === 'notes/【Agent】智能体/orphan.png'))
})
