// P1-D 回归：实体类型判定——名称规则、提示校验、谓词 domain/range 闸门、旧库回退、摄入集成。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../lib.js'
import { inferEntityType, pickEntityType } from '../entity-typing.js'
import { ingestSource } from '../ingest-pipeline.js'
import { defaultOntology } from '../ontology.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }

const fullOnt = defaultOntology()
const fullWiki = { readOntology: () => fullOnt }

test('inferEntityType：名称模式规则', () => {
  assert.equal(inferEntityType('Attention Is All You Need 论文'), 'Paper')
  assert.equal(inferEntityType('OpenAI 公司'), 'Organization')
  assert.equal(inferEntityType('Qwen 模型'), 'Model')
  assert.equal(inferEntityType('Transformer'), 'Model')
  assert.equal(inferEntityType('LangChain 框架'), 'Library')
  assert.equal(inferEntityType('信息论理论'), 'Theory')
  assert.equal(inferEntityType('注意力机制'), 'Concept')
  assert.equal(inferEntityType('某个普通名字'), null)
})

test('inferEntityType：只在本体声明的类里选', () => {
  assert.equal(inferEntityType('Qwen 模型', ['Artifact', 'Concept']), null)
})

test('pickEntityType：合法提示 > 推断 > Artifact 兜底；非法提示忽略', () => {
  assert.equal(pickEntityType(fullWiki, '任意名字', 'Paper'), 'Paper')
  assert.equal(pickEntityType(fullWiki, '任意名字', '不存在的类'), 'Artifact')
  assert.equal(pickEntityType(fullWiki, 'KV Cache 缓存机制', null), 'Concept')
  assert.equal(pickEntityType(fullWiki, '普通名字', undefined), 'Artifact')
})

test('pickEntityType：谓词上下文——新本体 Concept 过 uses；旧本体回退 Artifact（零回归）', () => {
  // 新默认本体：uses domain 含 Concept
  assert.equal(pickEntityType(fullWiki, '注意力机制', null, { p: 'uses', role: 's' }), 'Concept')
  // 旧库本体：uses domain 仅 Artifact，Concept 不继承 Artifact → 回退
  const oldOnt = defaultOntology()
  oldOnt.properties.uses = { domain: ['Artifact'], range: ['Artifact'], conflict: 'supersede' }
  const oldWiki = { readOntology: () => oldOnt }
  assert.equal(pickEntityType(oldWiki, '注意力机制', null, { p: 'uses', role: 's' }), 'Artifact')
  // related_to 旧库也允许 Concept
  assert.equal(pickEntityType(oldWiki, '注意力机制', null, { p: 'related_to', role: 's' }), 'Concept')
  // Model 沿 parent 链继承 Artifact，旧库 uses 也过
  assert.equal(pickEntityType(oldWiki, 'Qwen 模型', null, { p: 'uses', role: 's' }), 'Model')
})

test('摄入集成：类型提示与名称推断生效（新默认本体）', async () => {
  const vault = tmp('typing')
  const wiki = openVault(vault, { autoInit: true })
  const rel = 'sources/h1/doc.md'
  fs.mkdirSync(path.join(vault, 'sources/h1'), { recursive: true })
  fs.writeFileSync(path.join(vault, rel), '# 文档\nBM25 是一种打分函数。Transformer 是模型。\n', 'utf8')
  const llm = async ({ phase }) => {
    if (phase === 'outline') return { outline: '# 文档' }
    if (phase === 'extract') {
      return {
        claims: [
          { s: 'BM25 打分函数', p: 'related_to', o: '检索', conf: 0.9, ev: [{ src: rel, loc: 'chunk:0' }], s_class: 'Concept' },
          { s: 'Transformer', p: 'related_to', o: '注意力机制', conf: 0.9, ev: [{ src: rel, loc: 'chunk:0' }] },
          { s: 'KV Cache', p: 'uses', o: '显存', conf: 0.9, ev: [{ src: rel, loc: 'chunk:0' }] },
        ],
      }
    }
    return {}
  }
  const r = await ingestSource(wiki, rel, { llm })
  assert.equal(r.status, 'ok')
  const ents = Object.values(wiki.entities())
  const byName = (n) => ents.find((e) => e.canonical === n)
  assert.equal(byName('BM25 打分函数')?.type, 'Concept', '模型提示 s_class 应生效')
  assert.equal(byName('Transformer')?.type, 'Model', '名称推断应生效')
  assert.equal(byName('KV Cache')?.type, 'Concept', '缓存→Concept，新本体 uses 允许')
  assert.equal(byName('注意力机制')?.type, 'Concept')
})