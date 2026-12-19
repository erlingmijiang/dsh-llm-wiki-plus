import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { planNoteIngestBatch } from '../ingest-batch-plan.js'

test('批量规划：notes 目录同时收集文本笔记、待转换材料与缓存 markdown', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-plan-batch-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  openVault(root, { autoInit: true })
  const dir = path.join(root, 'notes', '【Agent】')
  fs.mkdirSync(path.join(dir, 'temp', 'book.pdf'), { recursive: true })
  fs.writeFileSync(path.join(dir, 'a.md'), '# A\n正文\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'paper.pdf'), 'fake pdf', 'utf8')
  fs.writeFileSync(path.join(dir, 'book.pdf'), 'fake cached pdf', 'utf8')
  fs.writeFileSync(path.join(dir, 'temp', 'book.pdf', 'book.md'), '# Book\n缓存正文\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'ignore.pdf'), 'ignored', 'utf8')

  const planned = planNoteIngestBatch(root, [dir], { ignored: ['notes/【Agent】/ignore.pdf'] })
  const pairs = planned.items.map((item) => `${item.kind}:${item.source}`).sort()
  assert.ok(pairs.includes('note:notes/【Agent】/a.md'))
  assert.ok(pairs.includes('material:notes/【Agent】/paper.pdf'))
  assert.ok(pairs.includes('note:notes/【Agent】/temp/book.pdf/book.md'))
  assert.ok(!pairs.includes('material:notes/【Agent】/book.pdf'), '有缓存的材料不再重复转换')
  assert.ok(!pairs.includes('material:notes/【Agent】/ignore.pdf'), '忽略清单中的材料不得入队')
  assert.equal(pairs.filter((value) => value.startsWith('material:')).length, 1)
})

test('批量规划：单文件目标只收该材料，不把同目录其他材料带入', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-plan-single-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  openVault(root, { autoInit: true })
  const dir = path.join(root, 'notes', '【Agent】')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'a.md'), '# A\n正文\n', 'utf8')
  fs.writeFileSync(path.join(dir, 'paper.pdf'), 'fake pdf', 'utf8')
  fs.writeFileSync(path.join(dir, 'other.pdf'), 'fake other', 'utf8')
  const planned = planNoteIngestBatch(root, [path.join(dir, 'paper.pdf')])
  assert.deepEqual(planned.items, [{ source: 'notes/【Agent】/paper.pdf', kind: 'material' }])
})
