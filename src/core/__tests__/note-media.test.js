// 笔记图片引用解析：本地图片、随文位置、外链/越界/缺失的降级。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { ensureVault } from '../store.js'
import { extractImageRefs, resolveNoteImage, collectNoteImages } from '../note-media.js'

function makeVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-note-media-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  ensureVault(root)
  const dir = path.join(root, 'notes', '【大模型】')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(root, 'notes', 'outside.png'), 'png')
  fs.writeFileSync(path.join(dir, 'shot.png'), 'png')
  fs.writeFileSync(path.join(dir, 'chart.jpg'), 'jpg')
  return { root, dir }
}

test('extractImageRefs：识别 wikilink / markdown，忽略外链', () => {
  const text = [
    '# 笔记',
    '![[shot.png]]',
    '![alt](../【大模型】/chart.jpg "t")',
    '![](https://example.com/x.png)',
    '![[shot.png|300]]',
  ].join('\n')
  const refs = extractImageRefs(text)
  assert.equal(refs.length, 3)
  assert.equal(refs[0].target, 'shot.png')
  assert.equal(refs[1].target, '../【大模型】/chart.jpg')
  assert.equal(refs[2].target, 'shot.png')
})

test('collectNoteImages：解析本地图片、去重、缺失与外链降级为警告', (t) => {
  const { root } = makeVault(t)
  const rel = 'notes/【大模型】/note.md'
  const notePath = path.join(root, ...rel.split('/'))
  fs.writeFileSync(notePath, [
    '![[shot.png]]',
    '![[missing.png]]',
    '![](https://example.com/x.png)',
    '![[shot.png]]',
    '![[chart.jpg]]',
  ].join('\n'), 'utf8')

  const result = collectNoteImages(root, rel)
  const rels = result.images.map((img) => img.rel).sort()
  assert.deepEqual(rels, ['notes/【大模型】/chart.jpg', 'notes/【大模型】/shot.png'])
  assert.ok(result.warnings.some((w) => w.includes('missing.png')))
  assert.ok(result.images.every((img) => img.mediaType === 'image/png' || img.mediaType === 'image/jpeg'))

  // 越界：逃出 vault 的路径被拒绝（notes/ 外的 vault 内图片由 collectNoteImages 拒绝）
  const resolved = resolveNoteImage(root, rel, '../../../outside.png')
  assert.equal(resolved, null)
  const noteRels = collectNoteImages(root, rel).images.map((img) => img.rel)
  assert.ok(noteRels.every((r) => r.startsWith('notes/')))
})

test('collectNoteImages：超出张数上限不乱报错', (t) => {
  const { root, dir } = makeVault(t)
  for (let i = 0; i < 6; i++) fs.writeFileSync(path.join(dir, `extra${i}.png`), 'png')
  const rel = 'notes/【大模型】/many.md'
  fs.writeFileSync(path.join(root, ...rel.split('/')), Array.from({ length: 6 }, (_, i) => `![[extra${i}.png]]`).join('\n'), 'utf8')
  const result = collectNoteImages(root, rel, { maxImages: 4 })
  assert.equal(result.images.length, 4)
  assert.ok(result.warnings.some((w) => w.includes('超过 4 张')))
})
