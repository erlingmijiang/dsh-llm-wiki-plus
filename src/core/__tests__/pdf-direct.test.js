import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { ingestSource, DEFAULT_BUDGET } from '../ingest-pipeline.js'
import { buildPagedText, evidencePageNumbers, pageOfOffset } from '../page-source.js'

test('PDF 分页文本与页码映射', () => {
  const { text, pageMap } = buildPagedText([
    { page: 1, text: 'Alpha uses Beta.' },
    { page: 2, text: '' },
    { page: 3, text: 'Gamma depends on Delta.' },
  ])
  assert.equal(pageMap.length, 3)
  assert.equal(pageOfOffset(pageMap, 0), 1)
  const second = text.indexOf('[PDF 第 2 页]')
  assert.equal(pageOfOffset(pageMap, second), 2)
  const third = text.indexOf('Gamma depends')
  assert.ok(third > second)
  // 第三页引文对齐后得到 p.3；无字符位置时按块回退。
  assert.deepEqual(evidencePageNumbers({ char_start: third }, { _chunk: 2 }, [{ index: 2, page: 3 }], pageMap), [3])
  assert.deepEqual(evidencePageNumbers({}, { _chunk: 2 }, [{ index: 2, page: 3 }], pageMap), [3])
})

test('PDF 摄入：证据 src 为原 PDF，loc 为 PDF 页码，且不生成 temp 缓存', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-pdf-direct-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  const rel = 'notes/【论文】/paper.pdf'
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  fs.writeFileSync(path.join(root, rel), '%PDF-1.4 fake pdf bytes', 'utf8')
  const { text, pageMap } = buildPagedText([
    { page: 1, text: 'Alpha uses Beta in the first page.' },
    { page: 2, text: 'Gamma depends on Delta in the second page.' },
  ])
  const llm = async ({ phase, chunk }) => {
    if (phase === 'outline') return { outline: 'PDF 大纲' }
    if (phase === 'consolidate') return { claims: [], digest: '摘要' }
    const quote = chunk.page === 1
      ? 'Alpha uses Beta in the first page.'
      : 'Gamma depends on Delta in the second page.'
    return {
      claims: [{
        s: chunk.page === 1 ? 'Alpha' : 'Gamma',
        p: chunk.page === 1 ? 'uses' : 'depends_on',
        o: chunk.page === 1 ? 'Beta' : 'Delta',
        conf: 0.9,
        ev: [{ src: rel, quote }],
      }],
    }
  }
  const identity = { hash: 'pdf-file-sha', length: text.length, lines: text.split('\n').length }
  const result = await ingestSource(wiki, rel, {
    llm,
    text,
    pageMap,
    identity,
    budget: { ...DEFAULT_BUDGET, consolidateThreshold: 99 },
  })
  assert.equal(result.status, 'ok')
  assert.equal(result.claims, 2)
  const claims = await wiki.allClaims()
  const uses = claims.find((claim) => claim.p === 'uses')
  const depends = claims.find((claim) => claim.p === 'depends_on')
  assert.equal(uses.ev[0].src, rel)
  assert.equal(uses.ev[0].loc, 'p.1')
  assert.equal(uses.ev[0].page, 1)
  assert.equal(uses.ev[0].version_hash, 'pdf-file-sha')
  assert.equal(depends.ev[0].loc, 'p.2')
  assert.equal(depends.ev[0].page, 2)
  assert.equal(depends.ev[0].src, rel)
  assert.equal(fs.existsSync(path.join(root, 'notes', '【论文】', 'temp')), false, '不得生成 temp 缓存')
})
