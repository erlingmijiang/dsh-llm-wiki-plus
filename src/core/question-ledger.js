// P1-B：问题—原子要求—证据覆盖缺口台账。
// 把研究问题（来自 wiki_ask gap 模板或用户显式提交）登记进台账，拆成原子要求，
// 对照库内断言与证据算覆盖，给每条缺口附建议研究动作（含原文旁路线索）。
// 零 LLM：拆解与覆盖判定都是确定性规则；可选的模型拆解留给后续阶段。
// 台账存 .wiki/question-ledger.json —— 机器管理数据，不是真相；不写断言、不改本体。

import fs from 'node:fs'
import path from 'node:path'
import { vaultPaths } from './store.js'
import { tokenize, SearchIndex, addTruthDocs } from './search-index.js'
import { claimsVersionHash } from './version-state.js'
import { searchRawEvidence } from './raw-search.js'
import { ulid } from './ulid.js'

const MAX_QUESTIONS = 200

export function questionLedgerPath(vaultRoot) {
  return path.join(vaultPaths(vaultRoot).dot, 'question-ledger.json')
}

export function readLedger(vaultRoot) {
  const p = questionLedgerPath(vaultRoot)
  if (!fs.existsSync(p)) return { version: 1, questions: [] }
  try {
    const j = JSON.parse(fs.readFileSync(p, 'utf8'))
    return { version: 1, questions: Array.isArray(j?.questions) ? j.questions : [] }
  } catch {
    return { version: 1, questions: [] }
  }
}

function writeLedger(vaultRoot, ledger) {
  const p = questionLedgerPath(vaultRoot)
  fs.mkdirSync(path.dirname(p), { recursive: true })
  const temporary = `${p}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(ledger, null, 2), 'utf8')
  fs.renameSync(temporary, p)
}

export const normalizeQuestionText = (t) => String(t ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ')

function cleanDerivedIds(values, max = 80) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value ?? '').trim())
    .filter((value) => /^[A-Za-z0-9_-]+$/.test(value)))].slice(0, max)
}

function normalizeDerivedFrom(value) {
  if (!value || typeof value !== 'object') return null
  const parentQuestionIds = cleanDerivedIds(value.parentQuestionIds)
  const claimIds = cleanDerivedIds(value.claimIds, 120)
  const gapIds = cleanDerivedIds(value.gapIds, 120)
  const expansionIds = cleanDerivedIds(value.expansionIds, 20)
  const mode = ['rule', 'model', 'manual'].includes(value.mode) ? value.mode : 'manual'
  const depthRaw = Number(value.depth)
  const depth = Number.isFinite(depthRaw) ? Math.max(0, Math.min(10, Math.round(depthRaw))) : 0
  if (!parentQuestionIds.length && !claimIds.length && !gapIds.length && !expansionIds.length) return null
  return { parentQuestionIds, claimIds, gapIds, expansionIds, mode, depth }
}

function mergeDerivedFrom(current, incoming) {
  const next = normalizeDerivedFrom(incoming)
  if (!next) return current ?? null
  if (!current) return next
  return {
    parentQuestionIds: cleanDerivedIds([...(current.parentQuestionIds ?? []), ...next.parentQuestionIds]),
    claimIds: cleanDerivedIds([...(current.claimIds ?? []), ...next.claimIds], 120),
    gapIds: cleanDerivedIds([...(current.gapIds ?? []), ...next.gapIds], 120),
    expansionIds: cleanDerivedIds([...(current.expansionIds ?? []), ...next.expansionIds], 20),
    mode: current.mode === 'model' || next.mode === 'model' ? 'model' : next.mode,
    depth: Math.min(current.depth ?? next.depth, next.depth),
  }
}

export function getQuestion(vaultRoot, questionId) {
  const id = String(questionId ?? '').trim()
  return readLedger(vaultRoot).questions.find((question) => question.id === id) ?? null
}

/** 零 LLM 拆解：按标点/连词切成原子要求，去掉疑问脚手架。
 *  例：「KV Cache 的原理与优化方法」→ [「KV Cache 的原理」,「优化方法」] */
export function decomposeQuestion(text) {
  const raw = String(text ?? '').normalize('NFKC').trim()
  if (!raw) return []
  const parts = raw
    .split(/[，。；、！？?,;!\n]+|以及|还有|和|与/)
    .map((s) => s
      .replace(/^(请问|请|帮我|我想知道|什么是|为什么|如何|怎么|怎样|是否|有哪些|哪些)/, '')
      .replace(/(吗|呢|？|\?)$/g, '')
      .trim())
    .filter((s) => s.length >= 2)
  const list = parts.length ? parts : [raw]
  return list.map((s, i) => ({ id: `req_${i + 1}`, text: s, tokens: tokenize(s) }))
}

/** 单条原子要求的覆盖判定（确定性）：
 *  covered = 有强相关断言命中（top 分 ≥ 4）且该断言带证据；
 *  partial = 有命中但弱相关或缺证据；missing = 无命中。 */
export function coverageOfRequirement(idx, req, claimMap) {
  const hits = idx.search(req.text, { limit: 5, kinds: ['claim'] })
  const top = hits[0]
  let status = 'missing'
  if (top && top.score >= 4) {
    const c = claimMap.get(top.doc.ref?.claim)
    status = c?.ev?.length ? 'covered' : 'partial'
  } else if (hits.length) {
    status = 'partial'
  }
  return {
    reqId: req.id,
    text: req.text,
    status,
    claimIds: hits.slice(0, 3).map((h) => h.doc.ref?.claim).filter(Boolean),
    topScore: top ? Number(top.score.toFixed(2)) : 0,
  }
}

/** 给未覆盖/弱覆盖的要求生成研究动作；用原文旁路找候选材料（只读、带标记）。 */
export function suggestActions(vaultRoot, coverage, opts = {}) {
  const actions = []
  for (const cov of coverage.filter((c) => c.status !== 'covered')) {
    let rawCandidates = []
    try {
      const raw = searchRawEvidence(vaultRoot, cov.text, {
        maxResults: 3,
        maxSnippetChars: 160,
        maxTotalChars: 1200,
        evidenceSrcs: opts.evidenceSrcs,
      })
      rawCandidates = raw.hits.map((h) => ({ path: h.path, ingested: h.ingested, snippet: h.snippet }))
    } catch { /* 旁路失败不阻断台账 */ }
    actions.push({
      reqId: cov.reqId,
      type: 'research',
      text: cov.status === 'missing'
        ? `研究任务：库内没有覆盖「${cov.text}」的断言；检索并摄入相关材料`
        : `补强任务：「${cov.text}」只有弱相关或缺证据的断言；补充更直接的证据`,
      rawCandidates,
    })
  }
  return actions
}

/** 登记（或复用）一个研究问题并评估覆盖。同文本归一化后去重。
 *  @param wiki Wiki 实例
 *  @param opts {text, source: 'ask-gap'|'user'|'lint'|'semantic-gap'|'structural-gap'|'boundary-rule'|'boundary-model', gapIds: string[], derivedFrom?: object}
 *  @returns 完整问题记录（含 requirements/coverage/actions/status）
 */
export async function registerQuestion(wiki, { text, source = 'user', gapIds = [], derivedFrom = null }) {
  const vaultRoot = wiki.vaultRoot
  const key = normalizeQuestionText(text)
  if (!key) throw new Error('问题文本为空')
  const ledger = readLedger(vaultRoot)
  const now = new Date().toISOString()
  const linkedGapIds = [...new Set((Array.isArray(gapIds) ? gapIds : []).map(String).filter(Boolean))]
  let q = ledger.questions.find((x) => normalizeQuestionText(x.text) === key)
  if (!q) {
    q = {
      id: `q_${ulid().toLowerCase()}`,
      text: String(text).trim(),
      source,
      sources: [source],
      gapIds: linkedGapIds,
      createdAt: now,
      requirements: decomposeQuestion(text),
      status: 'open',
    }
    const normalizedOrigin = normalizeDerivedFrom(derivedFrom)
    if (normalizedOrigin) q.derivedFrom = normalizedOrigin
    ledger.questions.push(q)
  } else {
    q.sources = [...new Set([...(q.sources ?? [q.source].filter(Boolean)), source])]
    q.gapIds = [...new Set([...(q.gapIds ?? []), ...linkedGapIds])]
    q.derivedFrom = mergeDerivedFrom(q.derivedFrom, derivedFrom)
  }
  const allClaims = await wiki.allClaims()
  // 覆盖只能由当前活跃断言提供；历史、退休、驳回内容不得把问题误判为已解决。
  const claims = allClaims.filter((claim) => ['asserted', 'contested'].includes(claim.status))
  const claimMap = new Map(claims.map((c) => [c.id, c]))
  const evidenceSrcs = new Set()
  for (const c of claims) for (const e of c.ev ?? []) if (e?.src) evidenceSrcs.add(e.src)
  const idx = new SearchIndex()
  addTruthDocs(idx, wiki.entities(), claims)
  q.coverage = q.requirements.map((req) => coverageOfRequirement(idx, req, claimMap))
  q.actions = suggestActions(vaultRoot, q.coverage, { evidenceSrcs })
  q.updatedAt = now
  q.evaluatedAt = now
  q.claimsHash = claimsVersionHash(allClaims)
  q.status = q.coverage.length && q.coverage.every((c) => c.status === 'covered') ? 'resolved' : 'open'
  // 容量保护：超限时先淘汰最旧的已解决问题
  if (ledger.questions.length > MAX_QUESTIONS) {
    const resolved = ledger.questions.filter((x) => x.status === 'resolved').sort((a, b) => String(a.updatedAt).localeCompare(String(b.updatedAt)))
    const drop = new Set(resolved.slice(0, ledger.questions.length - MAX_QUESTIONS).map((x) => x.id))
    ledger.questions = ledger.questions.filter((x) => !drop.has(x.id))
  }
  writeLedger(vaultRoot, ledger)
  return q
}

/** 台账摘要（零 LLM，供 lint/Studio/图谱侧栏）。questions 新→旧，最多 50 条。 */
export function ledgerSummary(vaultRoot) {
  const ledger = readLedger(vaultRoot)
  const qs = ledger.questions
  const open = qs.filter((q) => q.status === 'open')
  let requirements = 0
  let missing = 0
  let partial = 0
  for (const q of qs) {
    requirements += q.requirements?.length ?? 0
    for (const c of q.coverage ?? []) {
      if (c.status === 'missing') missing++
      else if (c.status === 'partial') partial++
    }
  }
  return {
    total: qs.length,
    open: open.length,
    resolved: qs.length - open.length,
    requirements,
    missing,
    partial,
    questions: [...qs].reverse().slice(0, 50),
  }
}