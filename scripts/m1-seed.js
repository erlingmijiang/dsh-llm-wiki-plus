// M1 验收：摄入流水线。
// 测试：同一性跳过 / 分块预算 / 断点续传 / 冲突检测。

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openVault, Wiki } from '../src/core/lib.js'
import { ingestSource, listInterrupted, readProgress } from '../src/core/ingest-pipeline.js'
import { sourceIdentity, normalizeContent, contentHash } from '../src/core/content-hash.js'
import { ulid } from '../src/core/ulid.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const VAULT = 'D:/桌面/AgentWorspace/llm_wiki优化/.m1-test-vault'

// 清库：Windows 下 fs.rmSync 可能因文件占用而静默失败，改为逐个删除
if (fs.existsSync(VAULT)) {
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        walk(full)
        try { fs.rmdirSync(full) } catch {}
      } else {
        try { fs.unlinkSync(full) } catch {}
      }
    }
  }
  walk(VAULT)
  try { fs.rmdirSync(VAULT) } catch {}
}
fs.mkdirSync(VAULT, { recursive: true })
const wiki = openVault(VAULT, { autoInit: true })
console.log('[M1] vault:', VAULT)

// ── 准备测试源 ────────────────────────────────────────────────
const SRC = 'raw/sources/test-paper.md'
const full = path.join(VAULT, SRC)
fs.mkdirSync(path.dirname(full), { recursive: true })
fs.writeFileSync(full, `# 测试论文：一种新型检索架构

## 摘要
本文提出 HybridRAG，结合 BM25 与向量检索。

## 方法
HybridRAG 使用 RRF 融合两路结果。实验表明召回率提升 12%。

## 结论
HybridRAG 优于单路检索。
`, 'utf8')

// 准备两个实体，让 LLM 返回的断言能落库
wiki.upsertEntity({ id: 'ent_hybridrag', canonical: 'HybridRAG', type: 'Library' })
wiki.upsertEntity({ id: 'ent_bm25', canonical: 'BM25', type: 'Library' })
wiki.upsertEntity({ id: 'ent_vector', canonical: '向量检索', type: 'Library' })
wiki.upsertEntity({ id: 'ent_rrf', canonical: 'RRF', type: 'Concept' })

// ── Mock LLM：根据 phase 返回固定结果 ──────────────────────────
let llmCallCount = 0
const llmCalls = []
function makeMockLlm(behavior = {}) {
  return async function mockLlm({ phase, source, chunk, outline, priorClaims }) {
    llmCallCount++
    llmCalls.push({ phase, chunkIndex: chunk?.index, source: source.rel })
    if (behavior.failOnChunk !== undefined && chunk?.index === behavior.failOnChunk) {
      throw new Error('模拟 LLM 失败')
    }
    if (phase === 'outline') {
      return { outline: '本源介绍 HybridRAG 架构，涉及 BM25、向量检索、RRF。' }
    }
    if (phase === 'extract') {
      // 第一块：返回 HybridRAG uses BM25
      if (chunk.index === 0) {
        return {
          claims: [
            {
              s: 'ent_hybridrag', p: 'uses', o: 'ent_bm25',
              conf: 0.95,
              ev: [{ src: source.rel, hash: source.hash.slice(0, 16), loc: 'chunk:0' }],
            },
            {
              s: 'ent_hybridrag', p: 'uses', o: 'ent_vector',
              conf: 0.95,
              ev: [{ src: source.rel, hash: source.hash.slice(0, 16), loc: 'chunk:0' }],
            },
          ],
        }
      }
      // 第二块：返回 RRF 融合
      if (chunk.index === 1) {
        return {
          claims: [
            {
              s: 'ent_hybridrag', p: 'uses', o: 'ent_rrf',
              conf: 0.9,
              ev: [{ src: source.rel, hash: source.hash.slice(0, 16), loc: 'chunk:1' }],
            },
          ],
        }
      }
      return { claims: [] }
    }
    return {}
  }
}

// ── 测试 1：正常摄入 ────────────────────────────────────────────
console.log('\n--- 测试 1：正常摄入 ---')
llmCallCount = 0
const r1 = await ingestSource(wiki, SRC, { llm: makeMockLlm() })
console.log('结果:', { status: r1.status, claims: r1.claims, llmCalls: r1.llmCalls, chunks: r1.chunks, writeErrors: r1.writeErrors })
console.assert(r1.status === 'ok', '摄入应成功')
console.assert(r1.claims === 2, `应写入 2 条断言（源文只分 1 块），实际 ${r1.claims}`)
console.assert(r1.llmCalls === llmCallCount, 'LLM 调用数应一致')

// ── 测试 2：同一性跳过（0 LLM 调用）─────────────────────────────
console.log('\n--- 测试 2：同源重复摄入应跳过 ---')
const beforeCalls = llmCallCount
const r2 = await ingestSource(wiki, SRC, { llm: makeMockLlm() })
console.log('结果:', r2)
console.assert(r2.status === 'skipped', '应跳过')
console.assert(r2.llmCalls === 0, 'LLM 调用应为 0')
console.assert(llmCallCount === beforeCalls, 'mock 不应被调用')

// ── 测试 3：换行/空白变化也应跳过（规范化哈希）─────────────────
console.log('\n--- 测试 3：CRLF / 尾随空白变化 ---')
const origText = fs.readFileSync(full, 'utf8')
// 构造 CRLF + 每行尾随空格：先按 LF split，再加尾随空格，最后用 CRLF join
const crlfVersion = origText.split('\n').map((l) => l + '  ').join('\r\n')
fs.writeFileSync(full, crlfVersion, 'utf8')
const r3 = await ingestSource(wiki, SRC, { llm: makeMockLlm() })
console.log('结果:', r3.status)
console.assert(r3.status === 'skipped', `CRLF/空白变化应跳过，实际 ${r3.status}`)
// 还原
fs.writeFileSync(full, origText, 'utf8')

// ── 测试 4：内容变化触发重算 ───────────────────────────────────
console.log('\n--- 测试 4：内容真变了应重算 ---')
fs.appendFileSync(full, '\n## 补充\n后续工作：探索多模态。\n', 'utf8')
const beforeR4 = llmCallCount
const r4 = await ingestSource(wiki, SRC, { llm: makeMockLlm() })
console.log('结果:', { status: r4.status, llmCalls: r4.llmCalls })
console.assert(r4.status === 'ok', '应重新摄入')
console.assert(llmCallCount > beforeR4, '应调用 LLM')

// ── 测试 5：长文分块 ────────────────────────────────────────────
console.log('\n--- 测试 5：长文分块与预算 ---')
const LONG_SRC = 'raw/sources/long.md'
const longFull = path.join(VAULT, LONG_SRC)
const longText = '段落内容。'.repeat(8000) // ~40k 字
fs.writeFileSync(longFull, longText, 'utf8')
const r5 = await ingestSource(wiki, LONG_SRC, { llm: makeMockLlm() })
console.log('结果:', { status: r5.status, chunks: r5.chunks, llmCalls: r5.llmCalls })
console.assert(r5.chunks > 1, '长文应分多 chunk')
console.assert(r5.chunks <= 40, '不超过预算上限')

// ── 测试 6：断点续传 ────────────────────────────────────────────
console.log('\n--- 测试 6：断点续传 ---')
const RESUME_SRC = 'raw/sources/resume.md'
const resumeFull = path.join(VAULT, RESUME_SRC)
fs.writeFileSync(resumeFull, '块内容。'.repeat(5000), 'utf8')
// 第 2 块失败
const r6a = await ingestSource(wiki, RESUME_SRC, { llm: makeMockLlm({ failOnChunk: 2 }) })
console.log('首次（chunk 2 失败）:', { status: r6a.status, failedChunk: r6a.failedChunk })
console.assert(r6a.status === 'failed', '应失败')
const interrupted = listInterrupted(VAULT)
console.log('中断列表:', interrupted)
console.assert(interrupted.some((i) => i.src === RESUME_SRC), '应在中断列表中')

// 续跑：这次不失败
const r6b = await ingestSource(wiki, RESUME_SRC, { llm: makeMockLlm() })
console.log('续跑:', { status: r6b.status, claims: r6b.claims })
console.assert(r6b.status === 'ok', '续跑应成功')

// ── 测试 7：冲突检测 ────────────────────────────────────────────
console.log('\n--- 测试 7：冲突检测 ---')
// 造一条与已有断言冲突的：HybridRAG uses BM25 已存在；
// 我们再写一条 HybridRAG depends_on ent_bm25（不同谓词，不冲突）
// 然后写一条 HybridRAG uses ent_new（同主语同谓词不同宾语 → 冲突）
wiki.upsertEntity({ id: 'ent_new', canonical: 'NewLib', type: 'Library' })
const conflictClaim = await wiki.assert({
  s: 'ent_hybridrag', p: 'uses', o: 'ent_new',
  ev: [{ src: SRC, hash: 'manual', loc: 'manual' }],
  t: { asserted_at: new Date().toISOString() },
  conf: 0.5,
})
console.log('冲突标记:', conflictClaim._conflict)
console.assert(conflictClaim._conflict?.kind === 'supersede', 'uses 是 supersede 类谓词，应进裁决队列')

// 列冲突
const conflictDir = path.join(VAULT, '.wiki', 'review', 'conflicts')
const conflicts = fs.existsSync(conflictDir) ? fs.readdirSync(conflictDir) : []
console.log('冲突记录数:', conflicts.length)
console.assert(conflicts.length > 0, '应有冲突记录')

// ── 测试 8：coexist 类冲突 ──────────────────────────────────────
console.log('\n--- 测试 8：coexist 类冲突（Theory argues_for）---')
wiki.upsertEntity({ id: 'ent_t1', canonical: '理论A', type: 'Theory' })
wiki.upsertEntity({ id: 'ent_t2', canonical: '理论B', type: 'Theory' })
wiki.upsertEntity({ id: 'ent_t3', canonical: '理论C', type: 'Theory' })
await wiki.assert({
  s: 'ent_t1', p: 'argues_for', o: 'ent_t2',
  ev: [{ src: 'manual', hash: 'm1' }], t: { asserted_at: new Date().toISOString() }, conf: 0.8,
})
const coexist = await wiki.assert({
  s: 'ent_t1', p: 'argues_for', o: 'ent_t3',
  ev: [{ src: 'manual', hash: 'm2' }], t: { asserted_at: new Date().toISOString() }, conf: 0.8,
})
console.log('coexist 冲突标记:', coexist._conflict)
console.assert(coexist._conflict?.kind === 'coexist', 'argues_for 是 coexist，应标 contested')

// ── 总结 ───────────────────────────────────────────────────────
console.log('\n========== M1 验收核对 ==========')
const pass = []
const fail = []
function check(name, cond) {
  (cond ? pass : fail).push(name)
  console.log(`${cond ? '✓' : '✗'} ${name}`)
}
check('正常摄入', r1.status === 'ok' && r1.claims === 2)
check('同源跳过（0 LLM）', r2.status === 'skipped' && r2.llmCalls === 0)
check('CRLF/空白归一', r3.status === 'skipped')
check('内容变化重算', r4.status === 'ok')
check('长文分块', r5.chunks > 1 && r5.chunks <= 40)
check('断点记录', r6a.status === 'failed')
check('断点续传', r6b.status === 'ok')
check('supersede 冲突', conflictClaim._conflict?.kind === 'supersede')
check('coexist 冲突', coexist._conflict?.kind === 'coexist')

console.log(`\n通过 ${pass.length} 项，失败 ${fail.length} 项`)
if (fail.length) {
  console.log('失败项:', fail)
  process.exit(1)
}
console.log('\n[M1] 验收通过。')
