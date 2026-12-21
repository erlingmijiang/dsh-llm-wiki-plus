import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { listIntakeCandidates } from '../intake-candidates.js'
import {
  isCacheableMaterial, materialStem, materialCacheDir, findMaterialCache, writeMaterialMarkdown,
} from '../material-cache.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }

test('material-cache：路径约定 temp/<原始文件名含扩展名>/ 与原文件名推导', () => {
  assert.equal(isCacheableMaterial('notes/。lit/a.pdf'), true)
  assert.equal(isCacheableMaterial('notes/。lit/a.epub'), true)
  assert.equal(isCacheableMaterial('notes/。lit/a.scroll.html'), true)
  assert.equal(isCacheableMaterial('notes/。lit/a.md'), false)
  assert.equal(materialStem('notes/。lit/a.pdf'), 'a')
  assert.equal(materialStem('notes/。lit/a.scroll.html'), 'a')
  const dir = materialCacheDir('D:/vault', 'notes/。lit/paper.pdf')
  assert.equal(dir, path.join('D:/vault', 'notes', '。lit', 'temp', 'paper.pdf'))
})

test('material-cache：listIntakeCandidates 优先识别缓存，不再把原材料列为 needsProcessing', () => {
  const vault = tmp('material-cache')
  openVault(vault, { autoInit: true })
  const base = path.join(vault, 'notes', '。lit')
  const cacheDir = path.join(base, 'temp', 'paper.pdf')
  fs.mkdirSync(path.join(cacheDir, 'images'), { recursive: true })
  fs.writeFileSync(path.join(base, 'paper.pdf'), 'not really a pdf', 'utf8')
  fs.writeFileSync(path.join(cacheDir, 'paper.md'), '# Paper\n正文\n', 'utf8')
  fs.writeFileSync(path.join(cacheDir, 'images', 'fig1.png'), 'x', 'utf8')

  const cache = findMaterialCache(vault, 'notes/。lit/paper.pdf')
  assert.ok(cache)
  assert.equal(cache.mdRel, 'notes/。lit/temp/paper.pdf/paper.md')
  assert.equal(cache.hasImages, true)

  const listed = listIntakeCandidates(vault)
  assert.ok(listed.candidates.some((c) => c.path === 'notes/。lit/temp/paper.pdf/paper.md'), '缓存 markdown 应成为笔记候选')
  assert.ok(!listed.needsProcessing.some((n) => n.path === 'notes/。lit/paper.pdf'), '有缓存的原 PDF 不应再要求转换')
  assert.equal(listed.counts.materialCached, 1)
})

test('material-cache：无缓存时原材料仍进入 needsProcessing', () => {
  const vault = tmp('material-cache-miss')
  openVault(vault, { autoInit: true })
  const base = path.join(vault, 'notes', '。lit')
  fs.mkdirSync(base, { recursive: true })
  fs.writeFileSync(path.join(base, 'paper.pdf'), 'not really a pdf', 'utf8')
  const listed = listIntakeCandidates(vault)
  assert.ok(listed.needsProcessing.some((n) => n.path === 'notes/。lit/paper.pdf'))
  assert.equal(listed.counts.materialCached, 0)
})

test('material-cache：多模态兜底写入缓存后复用，pages/images 不进入待转换清单', () => {
  const vault = tmp('material-vision')
  openVault(vault, { autoInit: true })
  const base = path.join(vault, 'notes', '。lit')
  fs.mkdirSync(base, { recursive: true })
  fs.writeFileSync(path.join(base, 'paper.pdf'), 'fake', 'utf8')
  const cache = writeMaterialMarkdown(vault, 'notes/。lit/paper.pdf', '# 视觉整理\n\n页面正文\n')
  assert.equal(cache.mdRel, 'notes/。lit/temp/paper.pdf/paper.md')
  const pagesDir = path.join(base, 'temp', 'paper.pdf', 'pages')
  fs.mkdirSync(pagesDir, { recursive: true })
  fs.writeFileSync(path.join(pagesDir, 'page-001.png'), 'x', 'utf8')
  const listed = listIntakeCandidates(vault)
  assert.ok(listed.candidates.some((c) => c.path === 'notes/。lit/temp/paper.pdf/paper.md'))
  assert.ok(!listed.needsProcessing.some((n) => n.path === 'notes/。lit/temp/paper.pdf/pages/page-001.png'))
})

test('material-cache：writeMaterialMarkdown append 可分段追加并按主文件名复用', () => {
  const vault = tmp('material-append')
  openVault(vault, { autoInit: true })
  const base = path.join(vault, 'notes', '。lit')
  fs.mkdirSync(base, { recursive: true })
  fs.writeFileSync(path.join(base, 'paper.pdf'), 'fake', 'utf8')
  writeMaterialMarkdown(vault, 'notes/。lit/paper.pdf', '# 第一页\n内容一\n')
  writeMaterialMarkdown(vault, 'notes/。lit/paper.pdf', '# 第二页\n内容二\n', { append: true })
  const cache = findMaterialCache(vault, 'notes/。lit/paper.pdf')
  const text = fs.readFileSync(cache.mdAbs, 'utf8')
  assert.match(text, /第一页/)
  assert.match(text, /第二页/)
  assert.ok(text.indexOf('第一页') < text.indexOf('第二页'))
})
