import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { isNoiseEntityName, isNoiseEntity, scanNoiseEntities } from '../entity-noise.js'
import { diagnoseEntities, proposeCleanup } from '../entity-cleanup.js'
import { pendingItems, getItem, REVIEW_KINDS } from '../review-queue.js'
import { ingestSource, DEFAULT_BUDGET } from '../ingest-pipeline.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }

test('isNoiseEntityName：纯数字/日期/数量度量短语判为噪声', () => {
  for (const n of ['1997', '2026-11-21', '2025-05', '1000 条精选示范数据', '1000-条精选示范数据', '150528 个像素值', '150528-个像素值', '224224-图片', '100个文档', '15mb', '16k', '175b', '2-3x speedup', '1e-8', '3.14', '127001', '196 个图块', '2-层数-kv头数-head-dim-上下文长度']) {
    assert.equal(isNoiseEntityName(n), true, `应判为噪声：${n}`)
  }
})

test('isNoiseEntityName：真实实体不误伤', () => {
  for (const n of ['React', '世界模型', 'LIMA', '3gpp 协议', 'bert-base', '2026 年人工智能发展报告', 'GPT-4', '注意力机制']) {
    assert.equal(isNoiseEntityName(n), false, `不应判为噪声：${n}`)
  }
})

test('scanNoiseEntities：只诊断不删', async () => {
  const wiki = openVault(tmp('noise'), { autoInit: true })
  wiki.upsertEntity({ id: 'ent_1997', canonical: '1997', type: 'Artifact' })
  wiki.upsertEntity({ id: 'ent_real', canonical: 'LIMA', type: 'Paper' })
  const r = scanNoiseEntities(wiki)
  assert.equal(r.total, 1)
  assert.equal(r.suspects[0].id, 'ent_1997')
  // 诊断不删：实体仍在
  assert.ok(wiki.entities()['ent_1997'])
})

test('proposeCleanup：只入队提案，接受后才退休', async () => {
  const wiki = openVault(tmp('cleanup'), { autoInit: true })
  wiki.upsertEntity({ id: 'ent_1997', canonical: '1997', type: 'Artifact' })
  wiki.upsertEntity({ id: 'ent_date', canonical: '2026-11-21', type: 'Artifact' })
  const r = await proposeCleanup(wiki, { noise: true, duplicates: false })
  assert.equal(r.queued, 2)
  // 提案阶段实体仍未退休
  assert.ok(!wiki.entities()['ent_1997'].retired)
  const items = await pendingItems(wiki.vaultRoot, { limit: 10 })
  assert.equal(items.length, 2)
  assert.equal(items[0].kind, REVIEW_KINDS.MERGE_PROPOSAL)
  assert.equal(items[0].payload.op, 'retire_entity')
  // 模拟人工接受：调用 retireEntity（reviewAccept 内部路径）
  await wiki.retireEntity('ent_1997', '测试接受')
  assert.equal(wiki.entities()['ent_1997'].retired, true)
})

test('diagnoseEntities：同物多名候选（合并提案）', async () => {
  const wiki = openVault(tmp('dup'), { autoInit: true })
  // canonical 唯一性阻止完全同名；同物多名在现实中以「归一化后同名」形式存在（如大小写/空格差异）
  wiki.upsertEntity({ id: 'ent_wm', canonical: 'World Model', type: 'Concept' })
  wiki.upsertEntity({ id: 'ent_wm2', canonical: 'world  model', type: 'Concept' })
  const diag = diagnoseEntities(wiki)
  assert.ok(diag.duplicates.total >= 1)
})

test('摄入落库不再为数字/日期短语建档', async () => {
  const vault = tmp('ingestnoise')
  const wiki = openVault(vault, { autoInit: true })
  const rel = 'sources/x/paper.md'
  fs.mkdirSync(path.join(vault, 'sources/x'), { recursive: true })
  fs.writeFileSync(path.join(vault, rel), 'LIMA 用了 1000 条精选示范数据，发表于 1997 年。', 'utf8')
  const llm = async ({ phase }) => {
    if (phase === 'outline') return { outline: '大纲' }
    return {
      claims: [
        { s: 'LIMA', p: 'measured_on', o: '1000 条精选示范数据', conf: 0.9 },
        { s: 'LIMA', p: 'related_to', o: '1997', conf: 0.8 },
        { s: 'LIMA', p: 'related_to', o: '2026-11-21', conf: 0.8 },
        { s: 'LIMA', p: 'proposes', o: 'Less Is More', conf: 0.9 },
      ],
    }
  }
  await ingestSource(wiki, rel, { llm, budget: { ...DEFAULT_BUDGET } })
  const entities = Object.values(wiki.entities())
  const noiseMade = entities.filter((e) => isNoiseEntityName(e.canonical))
  assert.equal(noiseMade.length, 0, `不应再建伪实体，但建了：${noiseMade.map((e) => e.canonical).join(',')}`)
})
