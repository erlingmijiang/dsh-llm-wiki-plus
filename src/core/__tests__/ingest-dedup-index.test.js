// syncMode 去重索引回归（v0.1.25 真实瓶颈）：
// 此前每条断言都 wiki.allClaims() 全库扫描去重（万级断言库下约 10s/条，
// 并发时三进程同时全库扫描更慢）。现在每次摄入构建一次 Map、写入后增量更新。
// 覆盖：跨源重复事实经索引复用既有断言（不重复建）、库内只留一条；
// 同一事实的库内去重语义与旧实现一致。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { ingestSource, DEFAULT_BUDGET } from '../ingest-pipeline.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }

const budget = { ...DEFAULT_BUDGET, chunkTargetChars: 200, chunkOverlapChars: 0, headingAlignChars: 0, consolidateThreshold: 999 }
const llmSameFact = async ({ phase }) => {
  if (phase === 'outline') return { outline: '大纲' }
  return { claims: [{ s: 'Alpha', p: 'uses', o: 'Beta', conf: 0.9 }] }
}

test('syncMode 去重索引：跨源重复事实复用既有断言，不重复建，且不再逐条全库扫描', async () => {
  const vault = tmp('dedup-index')
  const wiki = openVault(vault, { autoInit: true })
  fs.mkdirSync(path.join(vault, 'sources'), { recursive: true })

  // 第一轮：源 A 建立 Alpha uses Beta
  fs.writeFileSync(path.join(vault, 'sources/a.md'), '## 甲\n' + 'Alpha uses Beta. '.repeat(40), 'utf8')
  const r1 = await ingestSource(wiki, 'sources/a.md', { llm: llmSameFact, budget, resume: false, syncMode: true })
  assert.equal(r1.status, 'ok')
  assert.equal(r1.claims, 1)

  // 第二轮：源 B（不同文本）产出同一事实 → 应经去重索引复用，而不是新建
  fs.writeFileSync(path.join(vault, 'sources/b.md'), '## 乙\n' + 'Alpha uses Beta. '.repeat(40) + '\n\n## 丙\n' + 'Alpha uses Beta. '.repeat(40), 'utf8')
  let allClaimsCalls = 0
  const origAllClaims = wiki.allClaims.bind(wiki)
  wiki.allClaims = async () => { allClaimsCalls++; return origAllClaims() }
  const r2 = await ingestSource(wiki, 'sources/b.md', { llm: llmSameFact, budget, resume: false, syncMode: true })
  wiki.allClaims = origAllClaims

  assert.equal(r2.status, 'ok')
  assert.equal(r2.claims, 0, '重复事实不应新建断言')
  assert.equal(r2.reusedClaimIds.length, 1, '应复用第一轮建立的断言')
  assert.deepEqual(r2.reusedClaimIds, r1.claimIds)
  // 新实现：1 次建索引 + deriveRelations/核验的常数次；旧实现写入循环逐条扫描。
  assert.ok(allClaimsCalls <= 6, `allClaims 调用数应为常数次（实际 ${allClaimsCalls}）`)
  assert.equal((await origAllClaims()).length, 1, '库内同一事实只留一条')
})
