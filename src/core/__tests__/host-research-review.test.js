import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { sourceIdentity } from '../content-hash.js'
import { enqueue, readQueue, REVIEW_KINDS } from '../review-queue.js'
import { saveResearchReport } from '../deep-research.js'
import { createResearchTask, updateResearchTask } from '../research-task.js'

test('Host reviewAccept：旧研究提案补齐 hash/来源副本/实体；无来源时拒绝且不写断言', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-research-review-'))
  const home = path.join(root, 'dsh-home')
  const vault = path.join(root, 'vault')
  fs.mkdirSync(home, { recursive: true })
  const wiki = openVault(vault, { autoInit: true })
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
  const { handleApi } = await import(`../../../index.js?research-review=${Date.now()}`)
  const ctx = {}

  const saved = saveResearchReport(vault, {
    taskId: 'old-task',
    query: '旧提案来源',
    model: 'u3-pro',
    content: '报告：Alpha 使用 Beta。Gamma 使用 Delta。',
  })
  const reportAbs = path.join(vault, ...saved.rel.split('/'))
  const reportHash = sourceIdentity(fs.readFileSync(reportAbs, 'utf8')).hash
  const task = await createResearchTask(vault, { question: '旧提案任务' })
  await updateResearchTask(vault, { id: task.id, patch: { status: 'archived', noteRel: saved.rel } })

  function proposal(title, claim, extra = {}) {
    return enqueue(vault, {
      kind: REVIEW_KINDS.CLAIM_UPDATE,
      severity: 20,
      title,
      reason: `来自深研报告 ${saved.rel} 的 AI 抽取；外部内容不可信，请核对原文后决定是否入库`,
      payload: {
        op: 'assert',
        claim: {
          s: claim.s,
          p: claim.p,
          o: claim.o,
          conf: 0.8,
          status: 'asserted',
          source_class: 'literature',
          modality: 'fact',
          t: { asserted_at: new Date().toISOString() },
          ev: claim.ev,
        },
      },
      ...extra,
    })
  }

  // 1) v0.18.1 及以前的旧提案：没有 research 元数据，ev.src 是真实笔记。
  const legacy = proposal('研究提案：Alpha uses Beta', {
    s: 'Alpha', p: 'uses', o: 'Beta',
    ev: [{ src: saved.rel, loc: 'auto', quote: 'Alpha 使用 Beta' }],
  })
  const accepted = await handleApi(ctx, 'reviewAccept', { id: legacy.id })
  assert.equal(accepted.ok, true)
  assert.ok(accepted.applied?.claimId)
  const stored = (await wiki.allClaims()).find((claim) => claim.id === accepted.applied.claimId)
  assert.ok(stored, '接受后断言必须真正入库')
  assert.equal(stored.ev[0].src, saved.rel)
  assert.equal(stored.ev[0].hash, reportHash.slice(0, 16), 'hash 必须对应真实报告内容')
  assert.equal(stored.ev[0].version_hash, reportHash)
  assert.equal((await readQueue(vault)).find((item) => item.id === legacy.id).status, 'accepted')

  // 2) 有关联任务但 ev.src 只是远端 URL：回退到任务已归档笔记，保留原 URL 作审计。
  const remote = proposal('研究提案：Gamma uses Delta', {
    s: 'Gamma', p: 'uses', o: 'Delta',
    ev: [{ src: 'https://example.invalid/deepresearch.md', loc: 'auto', quote: 'Gamma 使用 Delta' }],
  }, { research: { taskId: task.id, questionId: null, gapIds: [] } })
  const fallback = await handleApi(ctx, 'reviewAccept', { id: remote.id })
  const fallbackClaim = (await wiki.allClaims()).find((claim) => claim.id === fallback.applied.claimId)
  assert.equal(fallbackClaim.ev[0].src, saved.rel)
  assert.equal(fallbackClaim.ev[0].original_src, 'https://example.invalid/deepresearch.md')
  assert.equal(fallbackClaim.ev[0].hash, reportHash.slice(0, 16))

  // 3) 原笔记已删除、但同名来源副本仍在 sources/：按引文重合度定位副本并改写真实 src。
  const movedRel = 'sources/0123456789abcdef/旧研究笔记-2.md'
  const movedAbs = path.join(vault, ...movedRel.split('/'))
  fs.mkdirSync(path.dirname(movedAbs), { recursive: true })
  fs.writeFileSync(movedAbs, '# 旧研究\n\nMoved 使用 Source。\n', 'utf8')
  const moved = proposal('研究提案：Moved uses Source', {
    s: 'Moved', p: 'uses', o: 'Source',
    ev: [{ src: 'notes/inbox/旧研究笔记.md', loc: 'auto', quote: 'Moved 使用 Source' }],
  })
  const movedAccepted = await handleApi(ctx, 'reviewAccept', { id: moved.id })
  const movedClaim = (await wiki.allClaims()).find((claim) => claim.id === movedAccepted.applied.claimId)
  assert.equal(movedClaim.ev[0].src, movedRel)
  assert.equal(movedClaim.ev[0].original_src, 'notes/inbox/旧研究笔记.md')
  assert.equal(movedClaim.ev[0].hash, sourceIdentity(fs.readFileSync(movedAbs, 'utf8')).hash.slice(0, 16))

  // 4) 既无可用来源也无关联任务：明确拒绝，不落断言，提案保持待处理。
  const broken = proposal('研究提案：Missing uses Nowhere', {
    s: 'Missing', p: 'uses', o: 'Nowhere',
    ev: [{ src: 'https://example.invalid/missing.md', loc: 'auto', quote: '没有本地来源' }],
  })
  const before = (await wiki.allClaims()).length
  await assert.rejects(
    () => handleApi(ctx, 'reviewAccept', { id: broken.id }),
    /研究提案证据无法核验：ev\[0\] 缺少 hash.*找不到可读取正文.*重新研究/,
  )
  assert.equal((await wiki.allClaims()).length, before, '无法核验时绝不能写入断言')
  assert.equal((await readQueue(vault)).find((item) => item.id === broken.id).status, 'pending')
})
