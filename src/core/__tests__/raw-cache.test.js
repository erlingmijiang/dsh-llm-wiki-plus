// P2-7 回归：原文旁路的查询侧缓存复用（候选/先验模式）。
// 铁律：候选只约束扫描范围，内容永远重读当前磁盘；越界路径拒绝；全失效退回全量。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../lib.js'
import { searchRawEvidence } from '../raw-search.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }

function seedVault() {
  const root = tmp('rawcache')
  openVault(root, { autoInit: true })
  fs.mkdirSync(path.join(root, 'notes'), { recursive: true })
  fs.writeFileSync(path.join(root, 'notes', 'a.md'), '# 笔记A\nBM25 是一种检索打分函数。\n', 'utf8')
  fs.writeFileSync(path.join(root, 'notes', 'b.md'), '# 笔记B\nBM25 的 IDF 加权原理。\n', 'utf8')
  fs.writeFileSync(path.join(root, 'notes', 'c.md'), '# 笔记C\n完全无关的园艺内容。\n', 'utf8')
  return root
}

test('候选模式：只扫候选文件，内容重读且带 headHash', () => {
  const root = seedVault()
  const r = searchRawEvidence(root, 'BM25', { candidateFiles: ['notes/a.md'] })
  assert.equal(r.budget.mode, 'candidates')
  assert.equal(r.budget.filesScanned, 1)
  assert.equal(r.budget.candidateFallback, false)
  assert.ok(r.hits.length >= 1)
  assert.equal(r.hits[0].path, 'notes/a.md')
  assert.match(r.hits[0].headHash, /^[0-9a-f]{16}$/)
})

test('候选模式：文件内容变化后重读返回新文本（绝不复用旧摘要）', () => {
  const root = seedVault()
  const r1 = searchRawEvidence(root, 'BM25', { candidateFiles: ['notes/a.md'] })
  fs.writeFileSync(path.join(root, 'notes', 'a.md'), '# 笔记A改\nBM25 已被替换为全新打分函数。\n', 'utf8')
  const r2 = searchRawEvidence(root, 'BM25', { candidateFiles: ['notes/a.md'] })
  assert.ok(r2.hits[0].snippet.includes('全新打分函数'))
  assert.notEqual(r1.hits[0].headHash, r2.hits[0].headHash)
})

test('候选全部失效：退回全量扫描并标记 candidateFallback', () => {
  const root = seedVault()
  const r = searchRawEvidence(root, 'BM25', { candidateFiles: ['notes/已删除.md'] })
  assert.equal(r.budget.mode, 'full')
  assert.equal(r.budget.candidateFallback, true)
  assert.ok(r.budget.filesScanned >= 3)
  assert.ok(r.hits.length >= 2)
})

test('越界候选拒绝：库外路径、.wiki 内部、非 md 一律不读', () => {
  const root = seedVault()
  const outside = tmp('rawcache-outside')
  fs.writeFileSync(path.join(outside, 'secret.md'), '# 库外\nBM25 机密内容。\n', 'utf8')
  const rel = path.relative(root, path.join(outside, 'secret.md')).replace(/\\/g, '/')
  const r = searchRawEvidence(root, 'BM25', {
    candidateFiles: [rel, '.wiki/claims.jsonl', 'wiki/x.md', 'notes/a.md'],
  })
  // 只有 notes/a.md 合法：命中不得包含库外文件与 .wiki 内容
  assert.equal(r.budget.filesScanned, 1)
  for (const h of r.hits) assert.equal(h.path, 'notes/a.md')
})

test('先验模式：先读候选再全量走盘，召回不缩水', () => {
  const root = seedVault()
  const full = searchRawEvidence(root, 'BM25')
  const prior = searchRawEvidence(root, 'BM25', { priorFiles: ['notes/b.md'] })
  assert.equal(prior.budget.mode, 'prior')
  assert.equal(prior.budget.filesScanned, full.budget.filesScanned)
  assert.deepEqual(prior.hits.map((h) => h.path).sort(), full.hits.map((h) => h.path).sort())
})

test('默认无缓存参数：行为与旧版一致（full 模式）', () => {
  const root = seedVault()
  const r = searchRawEvidence(root, 'BM25')
  assert.equal(r.budget.mode, 'full')
  assert.equal(r.budget.candidateFallback, false)
  assert.ok(r.hits.every((h) => h.not_claim_truth === true))
})