import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { sourceIdentity } from '../content-hash.js'
import { ingestSource, chunkSource, writeProgress, readProgress, DEFAULT_BUDGET } from '../ingest-pipeline.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }

function setupResume(tag, completedThrough) {
  const vault = tmp(tag)
  const wiki = openVault(vault, { autoInit: true })
  const rel = 'sources/x.md'
  fs.mkdirSync(path.join(vault, 'sources'), { recursive: true })
  const text = 'A'.repeat(1000)
  fs.writeFileSync(path.join(vault, rel), text, 'utf8')
  const id = sourceIdentity(text)
  const budget = { ...DEFAULT_BUDGET, chunkTargetChars: 200, chunkOverlapChars: 0, headingAlignChars: 0, consolidateThreshold: 999 }
  const { chunks } = chunkSource(text, budget)
  const analyses = chunks.slice(0, completedThrough + 1).map((_, i) => ({
    index: i,
    claims: [{ s: 'Alpha', p: 'uses', o: `B${i}`, conf: 0.9 }],
  }))
  writeProgress(vault, rel, {
    sourceIdentity: rel, hash: id.hash, sourceLength: id.length,
    chunkTotal: chunks.length, completedThrough, outline: '大纲', analyses, truncated: false,
  })
  return { vault, wiki, rel, budget, chunkTotal: chunks.length, completedThrough }
}

test('ingestSource 续跑：从 progress.analyses 恢复已抽断言，只重跑未完成的块', async () => {
  const { wiki, rel, budget, chunkTotal } = setupResume('resume-partial', 1)
  let extractCalls = 0
  const llm = async ({ phase, chunk }) => {
    if (phase === 'outline') return { outline: '大纲' }
    extractCalls++
    return { claims: [{ s: 'Alpha', p: 'uses', o: `B${chunk.index}`, conf: 0.9 }] }
  }
  const r = await ingestSource(wiki, rel, { llm, budget, resume: true })
  assert.equal(r.status, 'ok')
  assert.equal(r.parsed, chunkTotal, '最终断言数应包含断点里已抽的块与续跑新块')
  assert.equal(extractCalls, chunkTotal - 2, '只对剩余未完成块调用 LLM')
  const claims = await wiki.allClaims()
  assert.equal(claims.length, chunkTotal)
})

test('ingestSource 续跑：所有块都已完成时也不得丢断言（THU-MAIC 场景）', async () => {
  const { wiki, rel, budget, chunkTotal } = setupResume('resume-all', 4)
  let extractCalls = 0
  const llm = async () => { extractCalls++; return { claims: [] } }
  const r = await ingestSource(wiki, rel, { llm, budget, resume: true })
  assert.equal(r.status, 'ok')
  assert.equal(extractCalls, 0, '全部块都已完成时不应再调用 LLM')
  assert.equal(r.parsed, chunkTotal)
  assert.equal(r.claims, chunkTotal)
  assert.equal((await wiki.allClaims()).length, chunkTotal)
})

test('超长源路径的断点文件用哈希短名，避免 Windows MAX_PATH ENOENT', () => {
  const vault = tmp('resume-longpath')
  openVault(vault, { autoInit: true })
  const longName = 'Easy Dataset：A Unified and Extensible Framework for Synthesizing LLM Fine-Tuning Data@arXiv：2507.04009@非结构化文档合成微调数据的可视化框架'.repeat(2)
  const rel = `notes/。相关书籍资料扩展阅读/研究论文/temp/${longName}.pdf/${longName}.md`
  assert.ok(rel.length > 220, '构造的源路径应足够长')
  writeProgress(vault, rel, { sourceIdentity: rel, chunkTotal: 3, completedThrough: 1 })
  const back = readProgress(vault, rel)
  assert.equal(back.completedThrough, 1, '长名源应能写读断点')
  const dir = path.join(vault, '.wiki', 'ingest-progress')
  const files = fs.readdirSync(dir)
  assert.equal(files.length, 1)
  assert.ok(path.join(dir, files[0]).length < 260, '断点文件全路径必须低于 MAX_PATH')
  assert.ok(files[0].startsWith('h_'), '长名应落哈希短名')
})
