import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'

test('Host unknownExpand：规则扩展返回地图与历史，配置可保存', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-boundary-host-'))
  const home = path.join(root, 'dsh-home')
  const vault = path.join(root, 'vault')
  fs.mkdirSync(home, { recursive: true })
  const wiki = openVault(vault, { autoInit: true })
  wiki.upsertEntity({ id: 'ent_a', canonical: 'Alpha', type: 'Artifact' })
  wiki.upsertEntity({ id: 'ent_b', canonical: 'Beta', type: 'Artifact' })
  await wiki.assert({
    s: 'ent_a',
    p: 'uses',
    o: 'ent_b',
    conf: 0.8,
    status: 'asserted',
    source_class: 'literature',
    modality: 'fact',
    t: { asserted_at: new Date().toISOString() },
    ev: [{ src: 'sources/test.md', hash: 'abcdef1234567890', loc: 'auto' }],
  })
  const oldHome = process.env.DSH_HOME
  const oldVault = process.env.DSH_LLM_WIKI_VAULT
  process.env.DSH_HOME = home
  process.env.DSH_LLM_WIKI_VAULT = vault
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    if (oldVault === undefined) delete process.env.DSH_LLM_WIKI_VAULT
    else process.env.DSH_LLM_WIKI_VAULT = oldVault
    fs.rmSync(root, { recursive: true, force: true })
  })
  const { handleApi } = await import(`../../../index.js?boundary-host=${Date.now()}`)
  const expanded = await handleApi({}, 'unknownExpand', { mode: 'rule', maxQuestions: 1, maxDepth: 3 })
  assert.equal(expanded.expansion.registered, 1)
  assert.equal(expanded.overview.totalHistory, 1)
  assert.ok(expanded.map.questions.some((question) => question.source === 'boundary-rule' && question.derivedFrom?.mode === 'rule'))

  const saved = await handleApi({}, 'unknownExpansionConfig', { maxQuestions: 2, maxDepth: 2 })
  assert.equal(saved.config.maxQuestions, 2)
  assert.equal(saved.config.maxDepth, 2)
  const status = await handleApi({}, 'unknownExpansion', {})
  assert.equal(status.overview.config.maxQuestions, 2)
  assert.equal(status.overview.history.length, 1)
})
