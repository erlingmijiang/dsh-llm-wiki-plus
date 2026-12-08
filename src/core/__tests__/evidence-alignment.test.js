import test from 'node:test'
import assert from 'node:assert/strict'
import { ALIGNMENT, alignClaimEvidence, locateQuote } from '../evidence-alignment.js'

test('引文对齐：中文与 chunk 全局偏移精确命中', () => {
  const text = '# 标题\n\nBM25 使用词频和逆文档频率。\n'
  const start = text.indexOf('BM25')
  const hit = locateQuote(text, 'BM25 使用词频和逆文档频率。', { start, end: text.length })
  assert.equal(hit.status, ALIGNMENT.EXACT)
  assert.equal(text.slice(hit.start, hit.end), hit.quote)
})

test('引文对齐：NFKC 与折叠空白仍能映射回原文', () => {
  const text = 'KV\u00a0Cache  使用\r\n  键值缓存。'
  const hit = locateQuote(text, 'KV Cache 使用 键值缓存。')
  assert.equal(hit.status, ALIGNMENT.NORMALIZED)
  assert.equal(text.slice(hit.start, hit.end), text)
  assert.ok(Number.isInteger(hit.char_start) || hit.start >= 0)
})

test('引文对齐：重复精确文本不猜测位置', () => {
  const hit = locateQuote('相同。甲。相同。', '相同。')
  assert.equal(hit.status, ALIGNMENT.AMBIGUOUS)
  assert.equal(hit.candidates.length, 2)
})

test('引文对齐：模糊只降级返回，无法对齐明确失败', () => {
  const text = 'BM25 通过词频和逆文档频率计算文档相关性。'
  const fuzzy = locateQuote(text, 'BM25 使用词频与逆文档频率计算文档相关性。', { allowFuzzy: true, fuzzyThreshold: 0.55 })
  assert.equal(fuzzy.status, ALIGNMENT.FUZZY)
  assert.ok(fuzzy.score >= 0.55)
  const strict = locateQuote(text, '完全无关的另一句话', { allowFuzzy: true })
  assert.equal(strict.status, ALIGNMENT.FAILED)
  const noFuzzy = locateQuote(text, 'BM25 使用词频与逆文档频率计算文档相关性。')
  assert.equal(noFuzzy.status, ALIGNMENT.FAILED)
})

test('断言引文：写字符区间/quote_hash；模糊置信度降级，失败不冒充精确', () => {
  const text = '甲。BM25 使用词频。乙。'
  const claim = { s: 'BM25', p: 'uses', o: '词频', conf: 0.95, _chunk: 0, ev: [{ src: 'notes/a.md', loc: 'chunk:0', quote: 'BM25 使用词频。' }] }
  const aligned = alignClaimEvidence(claim, { text, chunks: [{ index: 0, start: text.indexOf('BM25'), end: text.indexOf('乙。') }] })
  assert.equal(aligned.ev[0].alignment, ALIGNMENT.EXACT)
  assert.equal(text.slice(aligned.ev[0].char_start, aligned.ev[0].char_end), 'BM25 使用词频。')
  assert.equal(aligned.ev[0].loc, 'chunk:0', '旧 loc 契约不变')
  assert.match(aligned.ev[0].char_loc, /char:\d+-\d+/)
  assert.match(aligned.ev[0].quote_hash, /^sha256:/)
  assert.equal(claim.ev[0].alignment, undefined, '不修改输入')

  const fuzzy = alignClaimEvidence({ ...claim, ev: [{ ...claim.ev[0], quote: 'BM25 使用词频计算相关性。' }] }, { text, allowFuzzy: true, fuzzyThreshold: 0.4 })
  assert.equal(fuzzy.ev[0].alignment, ALIGNMENT.FUZZY)
  assert.equal(fuzzy.conf, 0.6)

  const failed = alignClaimEvidence({ ...claim, ev: [{ ...claim.ev[0], quote: '不存在的引文。' }] }, { text })
  assert.equal(failed.ev[0].alignment, ALIGNMENT.FAILED)
  assert.equal(failed.ev[0].char_start, undefined)
})
