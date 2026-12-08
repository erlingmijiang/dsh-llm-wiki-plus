// P1-C 回归：原文旁路只读、显式标记、硬预算强制、ingested 判定。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../lib.js'
import { searchRawEvidence, bestWindow, RAW_BUDGET } from '../raw-search.js'
import { ledgerAppend, LEDGER_OPS } from '../ingest-ledger.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }

function seedVault() {
  const root = tmp('raw')
  openVault(root, { autoInit: true })
  fs.mkdirSync(path.join(root, 'notes', 'sub'), { recursive: true })
  fs.writeFileSync(path.join(root, 'notes', 'a.md'), '# 笔记A\nBM25 是一种检索打分函数。\n', 'utf8')
  fs.writeFileSync(path.join(root, 'notes', 'sub', 'b.md'), '# 笔记B\n完全无关的内容，讲的是园艺。\n', 'utf8')
  const srcDir = path.join(root, 'sources', 'abcd1234abcd1234')
  fs.mkdirSync(srcDir, { recursive: true })
  fs.writeFileSync(path.join(srcDir, 'paper.md'), '# 论文\nBM25 原理与 IDF 加权。\n', 'utf8')
  return root
}

function listFiles(root) {
  const out = []
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const f = path.join(d, e.name)
      if (e.isDirectory()) walk(f)
      else out.push(path.relative(root, f))
    }
  }
  walk(root)
  return out.sort()
}

test('原文旁路：命中带 not_claim_truth 标记、路径与摘要', () => {
  const root = seedVault()
  const r = searchRawEvidence(root, 'BM25 原理')
  assert.ok(r.hits.length >= 1)
  for (const h of r.hits) {
    assert.equal(h.not_claim_truth, true)
    assert.ok(h.path.startsWith('notes/') || h.path.startsWith('sources/'))
    assert.ok(h.snippet.length <= RAW_BUDGET.maxSnippetChars)
    assert.equal(typeof h.ingested, 'boolean')
  }
  assert.ok(r.disclaimer.includes('not_claim_truth'))
})

test('原文旁路：maxResults 与 maxTotalChars 硬预算强制', () => {
  const root = seedVault()
  const r1 = searchRawEvidence(root, 'BM25', { maxResults: 1 })
  assert.ok(r1.hits.length <= 1)
  const r2 = searchRawEvidence(root, 'BM25', { maxTotalChars: 10 })
  assert.ok(r2.budget.charsReturned <= 10)
  assert.equal(r2.budget.truncated, true, '首条摘要超总预算应截断并标记')
})

test('原文旁路：maxFiles 截断标记', () => {
  const root = seedVault()
  const r = searchRawEvidence(root, 'BM25', { maxFiles: 1 })
  assert.equal(r.budget.filesScanned, 1)
  assert.equal(r.budget.truncated, true)
})

test('原文旁路：ingested 判定——sources 走台账、notes 走证据集合', () => {
  const root = seedVault()
  const srcRel = 'sources/abcd1234abcd1234/paper.md'
  ledgerAppend(root, LEDGER_OPS.SOURCE_INGESTED, { src: srcRel, hash: 'abcd1234abcd1234', claimsWritten: 3 })
  const r = searchRawEvidence(root, 'BM25', { evidenceSrcs: new Set(['notes/a.md']) })
  const byPath = new Map(r.hits.map((h) => [h.path, h]))
  assert.equal(byPath.get(srcRel)?.ingested, true)
  assert.equal(byPath.get('notes/a.md')?.ingested, true)
})

test('原文旁路：只读，绝不写库', () => {
  const root = seedVault()
  const before = listFiles(root)
  searchRawEvidence(root, 'BM25 原理')
  searchRawEvidence(root, '园艺', { maxResults: 3 })
  assert.deepEqual(listFiles(root), before)
})

test('bestWindow：窗口定位查询词首次出现处', () => {
  const body = 'x'.repeat(300) + ' BM25 打分 ' + 'y'.repeat(300)
  const w = bestWindow(body, 'BM25', 100)
  assert.ok(w.includes('BM25'))
  assert.ok(w.length <= 100)
})