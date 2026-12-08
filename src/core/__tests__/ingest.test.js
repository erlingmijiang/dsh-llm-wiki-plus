import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { normalizeContent, contentHash, sourceIdentity } from '../content-hash.js'
import { chunkSource, DEFAULT_BUDGET } from '../ingest-pipeline.js'
import { detectConflicts } from '../conflict.js'
import { defaultOntology } from '../ontology.js'

test('normalizeContent：CRLF / 尾随空白 / NFKC', () => {
  const a = 'hello\nworld\n'
  const b = 'hello  \r\nworld  \r\n'
  assert.equal(contentHash(a), contentHash(b))
  const c = 'Ｈｅｌｌｏ\nworld\n' // 全角 Hello
  const d = 'Hello\nworld\n'
  assert.equal(contentHash(c), contentHash(d))
})

test('sourceIdentity：同内容不同路径 hash 相同', () => {
  const a = sourceIdentity('foo\nbar\n')
  const b = sourceIdentity('foo\r\nbar\r\n')
  assert.equal(a.hash, b.hash)
  assert.equal(a.length, b.length)
})

test('chunkSource：预算与重叠', () => {
  const text = 'x'.repeat(25_000)
  const { chunks, truncated } = chunkSource(text, { ...DEFAULT_BUDGET, chunkTargetChars: 6000, chunkOverlapChars: 400 })
  assert.ok(chunks.length > 1)
  assert.ok(chunks.length <= 40)
  // 验证重叠
  for (let i = 1; i < chunks.length; i++) {
    const prevEnd = chunks[i - 1].end
    const curStart = chunks[i].start
    assert.ok(curStart < prevEnd, 'chunk 间应有重叠')
    assert.ok(prevEnd - curStart <= 400)
  }
})

test('chunkSource：长文截断', () => {
  const text = 'x'.repeat(300_000)
  const { chunks, truncated } = chunkSource(text)
  assert.equal(truncated, true)
})

test('detectConflicts：supersede', () => {
  const ont = defaultOntology()
  const existing = [
    { id: 'old1', s: 'ent_a', p: 'uses', o: 'ent_b', status: 'asserted' },
  ]
  const newClaim = { id: 'new1', s: 'ent_a', p: 'uses', o: 'ent_c' }
  const r = detectConflicts(newClaim, existing, ont)
  assert.equal(r.kind, 'supersede')
  assert.deepEqual(r.conflicts, ['old1'])
})

test('detectConflicts：coexist', () => {
  const ont = defaultOntology()
  const existing = [
    { id: 'old1', s: 'ent_a', p: 'argues_for', o: 'ent_b', status: 'asserted' },
  ]
  const newClaim = { id: 'new1', s: 'ent_a', p: 'argues_for', o: 'ent_c' }
  const r = detectConflicts(newClaim, existing, ont)
  assert.equal(r.kind, 'coexist')
})

test('detectConflicts：同宾语不算冲突（是佐证）', () => {
  const ont = defaultOntology()
  const existing = [
    { id: 'old1', s: 'ent_a', p: 'uses', o: 'ent_b', status: 'asserted' },
  ]
  const newClaim = { id: 'new1', s: 'ent_a', p: 'uses', o: 'ent_b' }
  const r = detectConflicts(newClaim, existing, ont)
  assert.equal(r.kind, null)
})
