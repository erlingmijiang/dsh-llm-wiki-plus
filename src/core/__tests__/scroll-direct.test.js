import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { openVault } from '../lib.js'
import { ingestSource, DEFAULT_BUDGET } from '../ingest-pipeline.js'
import { isDirectDocumentSource, isScrollSource } from '../page-source.js'
import { prepareScrollDocument } from '../../host/scroll-source.js'

function makeScrollFixture(filePath) {
  const script = [
    'import json, sys, zipfile',
    'p = sys.argv[1]',
    "with zipfile.ZipFile(p, 'w') as z:",
    "    z.writestr('manifest.json', json.dumps({'title': 'Demo Scroll', 'source': {'url': 'https://example.test/demo'}, 'sections': [{'id': 'blog', 'title': 'Blog', 'chars': 26}], 'figures': []}))",
    "    z.writestr('article.md', '# Blog\\n\\nAlpha uses Beta.\\n')",
  ].join('\n')
  for (const python of ['python', 'python3']) {
    const result = spawnSync(python, ['-c', script, filePath], { encoding: 'utf8' })
    if (!result.error && result.status === 0) return true
  }
  return false
}

test('Scrollcase 直读：读取内嵌 article.md，不转码、不写缓存', async (t) => {
  assert.equal(isScrollSource('notes/a.scroll.html'), true)
  assert.equal(isDirectDocumentSource('notes/a.scroll.html'), true)
  assert.equal(isScrollSource('notes/a.pdf'), false)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-scroll-direct-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  const rel = 'notes/【博客】/demo.scroll.html'
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true })
  if (!makeScrollFixture(path.join(root, rel))) {
    t.skip('当前环境没有可用 Python，跳过 Scrollcase 包读取测试')
    return
  }
  const prepared = await prepareScrollDocument(root, rel)
  assert.match(prepared.text, /Alpha uses Beta\./)
  assert.equal(prepared.metadata.title, 'Demo Scroll')
  assert.equal(prepared.pageMap, null)
  const llm = async ({ phase }) => {
    if (phase === 'outline') return { outline: 'Blog' }
    if (phase === 'consolidate') return { claims: [], digest: '摘要' }
    return {
      claims: [{
        s: 'Alpha',
        p: 'uses',
        o: 'Beta',
        conf: 0.9,
        ev: [{ src: rel, quote: 'Alpha uses Beta.' }],
      }],
    }
  }
  const result = await ingestSource(wiki, rel, {
    llm,
    text: prepared.text,
    identity: prepared.identity,
    budget: { ...DEFAULT_BUDGET, consolidateThreshold: 99 },
  })
  assert.equal(result.status, 'ok')
  assert.equal(result.claims, 1)
  const claim = (await wiki.allClaims())[0]
  assert.equal(claim.ev[0].src, rel)
  assert.match(claim.ev[0].loc, /^chunk:/)
  assert.equal(fs.existsSync(path.join(root, 'notes', '【博客】', 'temp')), false)
})
