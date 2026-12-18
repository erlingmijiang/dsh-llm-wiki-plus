import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { lintVault } from '../lint.js'
import { ingestSource, DEFAULT_BUDGET } from '../ingest-pipeline.js'
import { normalizeDigestLinks } from '../digest-links.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }

function writeNoteIndex(vault, noteId, rel) {
  const dir = path.join(vault, '.wiki/notes', noteId)
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'index.json'), JSON.stringify({
    noteId, path: rel, pathHistory: [rel], status: 'clean', class: 'note',
  }), 'utf8')
}

test('normalizeDigestLinks：实体页/笔记/页面/纯文本/嵌入链接分别处理', () => {
  const vault = tmp('digest-links')
  openVault(vault, { autoInit: true })
  fs.mkdirSync(path.join(vault, 'wiki/concepts'), { recursive: true })
  fs.writeFileSync(path.join(vault, 'wiki/concepts/已有页面.md'), '# 已有页面\n', 'utf8')
  const noteRel = 'notes/【提示词】/提示词工程（Prompt Engineering）.md'
  fs.mkdirSync(path.join(vault, 'notes/【提示词】'), { recursive: true })
  fs.writeFileSync(path.join(vault, noteRel), '# 提示词工程\n正文\n', 'utf8')
  writeNoteIndex(vault, 'nte_dl_1', noteRel)
  const entities = [
    { id: 'ent_llm', canonical: '大语言模型（LLM）', type: 'Concept', aliases: ['LLM'] },
  ]
  const md = [
    '- [[大语言模型（LLM）]]',
    '- [[LLM]]',
    '- [[提示词工 程（Prompt Engineering）]]',
    '- [[已有页面]]',
    '- [[concepts/已有页面|已有页面]]',
    '- [[模型编造的名字]]',
    '![[image.png]]',
  ].join('\n')
  const { text, stats } = normalizeDigestLinks(md, { vaultRoot: vault, entities })
  assert.ok(text.includes('- [[concepts/大语言模型llm|大语言模型（LLM）]]'), '实体 canonical 应改写到实体页')
  assert.ok(text.includes('- [[concepts/大语言模型llm|大语言模型（LLM）]]') && stats.entity >= 2, '别名也应命中同一实体页')
  assert.ok(text.includes(`- [[${noteRel.replace(/\.md$/, '')}|提示词工程（Prompt Engineering）]]`), '去掉空格的笔记标题应改写到真实笔记路径')
  assert.ok(text.includes('- [[concepts/已有页面|已有页面]]'))
  assert.ok(text.includes('- [[concepts/已有页面|已有页面]]'))
  assert.ok(text.includes('- 模型编造的名字'), '匹配不上的链接应降级为纯文本')
  assert.ok(!text.includes('[[模型编造的名字]]'))
  assert.ok(text.includes('![[image.png]]'), '嵌入语法原样保留')
  assert.equal(stats.total, 6)
  assert.equal(stats.plain, 1)
})

test('lint：指向 notes 真实笔记的 wikilink 不算断链，编造目标仍算断链', async () => {
  const vault = tmp('lint-note-links')
  const wiki = openVault(vault, { autoInit: true })
  const noteRel = 'notes/【提示词】/提示词工程.md'
  fs.mkdirSync(path.join(vault, 'notes/【提示词】'), { recursive: true })
  fs.writeFileSync(path.join(vault, noteRel), '# 提示词工程\n正文\n', 'utf8')
  writeNoteIndex(vault, 'nte_dl_2', noteRel)
  fs.mkdirSync(path.join(vault, 'wiki/concepts'), { recursive: true })
  fs.writeFileSync(path.join(vault, 'wiki/concepts/p.md'), '# P\n[[提示词工程]]\n[[真断链]]\n', 'utf8')
  const res = await lintVault(wiki, { limit: 100 })
  assert.equal(res.counts.broken_wikilink, 1)
  assert.ok(res.issues.some((i) => i.kind === 'broken_wikilink' && i.target === '真断链'))
  assert.ok(!res.issues.some((i) => i.kind === 'broken_wikilink' && i.target === '提示词工程'))
})

test('ingestSource：摘要页 wikilink 写盘前按实体页/笔记/纯文本规范化', async () => {
  const vault = tmp('digest-links-ingest')
  const wiki = openVault(vault, { autoInit: true })
  wiki.upsertEntity({ id: 'ent_llm', canonical: '大语言模型（LLM）', type: 'Concept' })
  fs.mkdirSync(path.join(vault, 'wiki/concepts'), { recursive: true })
  fs.writeFileSync(path.join(vault, 'wiki/concepts/大语言模型llm.md'), '# 大语言模型（LLM）\n', 'utf8')
  const noteRel = 'notes/【提示词】/提示词工程.md'
  fs.mkdirSync(path.join(vault, 'notes/【提示词】'), { recursive: true })
  fs.writeFileSync(path.join(vault, noteRel), '# 提示词工程\n正文\n', 'utf8')
  writeNoteIndex(vault, 'nte_dl_3', noteRel)
  const rel = 'notes/【主题】/src.md'
  fs.mkdirSync(path.join(vault, 'notes/【主题】'), { recursive: true })
  fs.writeFileSync(path.join(vault, rel), '# 源\n正文内容足够长，可抽一条断言。\n', 'utf8')
  const llm = async ({ phase }) => {
    if (phase === 'outline') return { outline: '大纲' }
    if (phase === 'consolidate') {
      return {
        claims: [{ s: 'Alpha', p: 'uses', o: 'Beta', conf: 0.9, ev: [{ src: rel, loc: 'chunk:0' }] }],
        digest: '# 摘要\n- [[大语言模型（LLM）]]\n- [[提示词工程]]\n- [[不存在的东西]]\n',
      }
    }
    return { claims: [{ s: 'Alpha', p: 'uses', o: 'Beta', conf: 0.9, ev: [{ src: rel, loc: 'chunk:0' }] }] }
  }
  const r = await ingestSource(wiki, rel, { llm, budget: { ...DEFAULT_BUDGET, consolidateThreshold: 0 } })
  assert.equal(r.status, 'ok')
  const text = fs.readFileSync(path.join(vault, r.digest), 'utf8')
  assert.ok(text.includes('[[concepts/大语言模型llm|大语言模型（LLM）]]'))
  assert.ok(text.includes('[[notes/【提示词】/提示词工程|提示词工程]]'))
  assert.ok(text.includes('- 不存在的东西'))
  assert.ok(!text.includes('[[不存在的东西]]'))
})
