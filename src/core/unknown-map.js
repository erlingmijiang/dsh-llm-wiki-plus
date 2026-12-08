// P4：未知问题地图。
// 汇总结构缺口、语义缺口、问题台账、研究任务与审阅状态；本身不制造断言。
// 持久关联只使用 questionId / gapId / taskId / reviewId，外部研究内容始终不可信。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { vaultPaths } from './store.js'
import { scanStructuralGaps } from './knowledge-health.js'
import {
  normalizeQuestionText,
  readLedger,
  registerQuestion,
} from './question-ledger.js'
import { getResearchTask, listResearchTasks } from './research-task.js'
import { readQueue } from './review-queue.js'

const ACTIVE_TASKS = new Set(['open', 'researching', 'pending'])
const FINISHED_RESEARCH = new Set(['archived', 'completed'])
const SEMANTIC_FILE = 'unknown-map/semantic-gaps.json'

function semanticPath(vaultRoot) {
  return path.join(vaultPaths(vaultRoot).dot, ...SEMANTIC_FILE.split('/'))
}

function cleanText(value, max = 500) {
  return String(value ?? '').normalize('NFKC').trim().slice(0, max)
}

function cleanIds(values) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value ?? '').trim())
    .filter((value) => /^[A-Za-z0-9_-]+$/.test(value)))]
}

/** 缺口 ID 只由稳定内容生成；同一缺口反复扫描不会复制节点。 */
export function makeGapId(source, gap = {}) {
  const identity = JSON.stringify({
    source: source === 'semantic' ? 'semantic' : 'structural',
    kind: cleanText(gap.kind, 80),
    title: source === 'structural' ? '' : cleanText(gap.title, 240),
    question: source === 'structural' ? '' : cleanText(gap.suggested_question ?? gap.suggestedQuestion, 400),
    refs: source === 'structural'
      ? (Array.isArray(gap.refs) ? gap.refs.map(String).sort() : [])
      : [],
  })
  return `gap_${createHash('sha256').update(identity).digest('hex').slice(0, 20)}`
}

export function readSemanticGapScan(vaultRoot) {
  const file = semanticPath(vaultRoot)
  if (!fs.existsSync(file)) return { version: 1, scanId: null, scannedAt: null, gaps: [] }
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      version: 1,
      scanId: value?.scanId ?? null,
      scannedAt: value?.scannedAt ?? null,
      promptTokens: value?.promptTokens ?? 0,
      completionTokens: value?.completionTokens ?? 0,
      sampled: value?.sampled ?? null,
      gaps: Array.isArray(value?.gaps) ? value.gaps : [],
    }
  } catch {
    return { version: 1, scanId: null, scannedAt: null, gaps: [], readError: true }
  }
}

function writeSemanticGapScan(vaultRoot, value) {
  const file = semanticPath(vaultRoot)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(temporary, file)
}

/** 结构缺口并不都该去联网研究：缺页/摄入零断言应先维护，其余给出可执行问题。 */
export function questionForStructuralGap(gap, { entities = {}, claims = new Map() } = {}) {
  const ref = gap?.refs?.[0]
  if (gap?.kind === 'isolated_entity') {
    const entity = entities[ref]
    const name = entity?.canonical ?? cleanText(gap.title).replace(/^孤岛实体\s*/, '')
    return name ? `请研究「${name}」的定义、背景，以及它与当前知识库中其他概念的关系。` : null
  }
  if (gap?.kind === 'claim_without_evidence') {
    const claim = claims.get(ref)
    if (!claim) return null
    const name = (id) => entities[id]?.canonical ?? id
    const object = typeof claim.o === 'string' ? name(claim.o) : JSON.stringify(claim.o)
    return `请为断言「${name(claim.s)} ${claim.p} ${object}」寻找可核验的直接证据，并说明证据支持或反驳了什么。`
  }
  if (gap?.kind === 'unused_predicate') {
    return `请研究当前知识库主题中，关系「${ref}」可以连接哪些已知概念，并给出有可靠来源的例子。`
  }
  if (gap?.kind === 'empty_class') {
    return `请研究当前知识库目的下，应补充哪些「${ref}」类对象，并给出可核验来源。`
  }
  if (gap?.kind === 'dangling_object') {
    return `请核查「${ref}」可能指代的对象，以及它与当前知识库的关系；不要凭名称猜结论。`
  }
  return null
}

async function structuralViews(wiki, questions) {
  const [scan, claims] = await Promise.all([scanStructuralGaps(wiki), wiki.allClaims()])
  const entities = wiki.entities()
  const claimMap = new Map(claims.map((claim) => [claim.id, claim]))
  return scan.gaps.map((gap) => {
    const id = makeGapId('structural', gap)
    const suggestedQuestion = questionForStructuralGap(gap, { entities, claims: claimMap })
    const linked = questions.find((question) => (question.gapIds ?? []).includes(id))
    return {
      ...gap,
      id,
      source: 'structural',
      suggestedQuestion,
      researchEligible: Boolean(suggestedQuestion),
      questionId: linked?.id ?? null,
    }
  })
}

/** 保存一次语义扫描，并把每条建议登记进问题台账。只有显式调用时才花模型费用。 */
export async function saveSemanticGapScan(wiki, scan = {}) {
  const previous = readSemanticGapScan(wiki.vaultRoot)
  const previousById = new Map(previous.gaps.map((gap) => [gap.id, gap]))
  const scannedAt = new Date().toISOString()
  const scanId = `ugs_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const gaps = []
  const seen = new Set()
  for (const raw of (Array.isArray(scan.gaps) ? scan.gaps : []).slice(0, 10)) {
    const suggestedQuestion = cleanText(raw.suggested_question ?? raw.suggestedQuestion ?? raw.title, 400)
    if (!suggestedQuestion) continue
    const normalized = {
      kind: cleanText(raw.kind || 'topic', 80),
      title: cleanText(raw.title || suggestedQuestion, 240),
      why: cleanText(raw.why, 500),
      suggested_question: suggestedQuestion,
    }
    const id = makeGapId('semantic', normalized)
    if (seen.has(id)) continue
    seen.add(id)
    const question = await registerQuestion(wiki, {
      text: suggestedQuestion,
      source: 'semantic-gap',
      gapIds: [id],
    })
    gaps.push({
      id,
      source: 'semantic',
      kind: normalized.kind,
      title: normalized.title,
      why: normalized.why,
      suggestedQuestion,
      questionId: question.id,
      firstSeenAt: previousById.get(id)?.firstSeenAt ?? scannedAt,
      lastSeenAt: scannedAt,
    })
  }
  const value = {
    version: 1,
    scanId,
    scannedAt,
    promptTokens: scan.promptTokens ?? 0,
    completionTokens: scan.completionTokens ?? 0,
    sampled: scan.sampled ?? null,
    gaps,
  }
  writeSemanticGapScan(wiki.vaultRoot, value)
  return value
}

/** 从结构/语义缺口得到（或复用）一个稳定问题。 */
export async function ensureQuestionForGap(wiki, gapId) {
  const id = String(gapId ?? '').trim()
  if (!id) throw new Error('缺少 gapId')
  const ledger = readLedger(wiki.vaultRoot)
  const linked = ledger.questions.find((question) => (question.gapIds ?? []).includes(id))
  if (linked) return linked
  const semantic = readSemanticGapScan(wiki.vaultRoot).gaps.find((gap) => gap.id === id)
  if (semantic) {
    return registerQuestion(wiki, {
      text: semantic.suggestedQuestion,
      source: 'semantic-gap',
      gapIds: [id],
    })
  }
  const structural = await structuralViews(wiki, ledger.questions)
  const gap = structural.find((item) => item.id === id)
  if (!gap) throw new Error('缺口已变化或消失，请刷新未知问题地图')
  if (!gap.researchEligible || !gap.suggestedQuestion) {
    throw new Error('这个缺口应先在「同步健康」中维护，不适合直接发起外部研究')
  }
  return registerQuestion(wiki, {
    text: gap.suggestedQuestion,
    source: 'structural-gap',
    gapIds: [id],
  })
}

function proposalSummary(reviews) {
  const counts = { pending: 0, accepted: 0, rejected: 0, deferred: 0, total: reviews.length }
  for (const review of reviews) {
    if (Object.hasOwn(counts, review.status)) counts[review.status]++
  }
  return counts
}

function questionStage(question, tasks, proposals) {
  if (tasks.some((task) => ACTIVE_TASKS.has(task.status))) return 'researching'
  if (question.status === 'resolved') return 'resolved'
  if (proposals.pending > 0) return 'awaiting_review'
  if (tasks.some((task) => FINISHED_RESEARCH.has(task.status))) return 'archived'
  if (tasks.some((task) => ['failed', 'cancelled'].includes(task.status))) return 'failed'
  return 'open'
}

/** 地图是只读投影；任务、审阅和台账仍是各自唯一真相。 */
export async function buildUnknownMap(wiki) {
  const vaultRoot = wiki.vaultRoot
  const ledger = readLedger(vaultRoot)
  const semantic = readSemanticGapScan(vaultRoot)
  const [structural, tasks, reviews] = await Promise.all([
    structuralViews(wiki, ledger.questions),
    listResearchTasks(vaultRoot),
    readQueue(vaultRoot),
  ])
  const gapById = new Map([...structural, ...semantic.gaps].map((gap) => [gap.id, gap]))
  const links = []
  const questions = ledger.questions.map((question) => {
    const linkedTasks = tasks.filter((task) => task.questionId === question.id
      || (!task.questionId && normalizeQuestionText(task.question) === normalizeQuestionText(question.text)))
    linkedTasks.sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
    const taskIds = new Set(linkedTasks.map((task) => task.id))
    const linkedReviewIds = new Set(linkedTasks.flatMap((task) => task.proposalIds ?? []))
    const linkedReviews = reviews.filter((review) => {
      const origin = review.research ?? review.payload?.research ?? {}
      return linkedReviewIds.has(review.id)
        || origin.questionId === question.id
        || (origin.taskId && taskIds.has(origin.taskId))
    })
    const proposals = proposalSummary(linkedReviews)
    const coverage = { covered: 0, partial: 0, missing: 0, total: question.coverage?.length ?? 0 }
    for (const item of question.coverage ?? []) {
      if (Object.hasOwn(coverage, item.status)) coverage[item.status]++
    }
    for (const gapId of question.gapIds ?? []) links.push({ from: gapId, to: question.id, kind: 'asks' })
    for (const task of linkedTasks) links.push({ from: question.id, to: task.id, kind: 'researched_by' })
    for (const review of linkedReviews) {
      const origin = review.research ?? review.payload?.research ?? {}
      if (origin.taskId && taskIds.has(origin.taskId)) links.push({ from: origin.taskId, to: review.id, kind: 'proposed_by' })
    }
    return {
      ...question,
      kind: 'question',
      coverageSummary: coverage,
      gaps: (question.gapIds ?? []).map((id) => gapById.get(id) ?? { id, title: '历史缺口', source: 'history' }),
      tasks: linkedTasks,
      proposals,
      reviewIds: linkedReviews.map((review) => review.id),
      stage: questionStage(question, linkedTasks, proposals),
      latestTask: linkedTasks[0] ?? null,
    }
  })
  const stageOrder = { researching: 0, awaiting_review: 1, failed: 2, open: 3, archived: 4, resolved: 5 }
  questions.sort((a, b) => (stageOrder[a.stage] ?? 9) - (stageOrder[b.stage] ?? 9)
    || String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
  const countStage = (stage) => questions.filter((question) => question.stage === stage).length
  return {
    version: 1,
    generatedAt: new Date().toISOString(),
    stats: {
      questions: questions.length,
      open: questions.filter((question) => question.status === 'open').length,
      resolved: questions.filter((question) => question.status === 'resolved').length,
      researching: countStage('researching'),
      awaitingReview: countStage('awaiting_review'),
      archived: countStage('archived'),
      failed: countStage('failed'),
      structuralGaps: structural.length,
      semanticGaps: semantic.gaps.length,
      pendingProposals: questions.reduce((sum, question) => sum + question.proposals.pending, 0),
    },
    questions,
    gaps: { structural, semantic: semantic.gaps },
    semanticScan: {
      scanId: semantic.scanId,
      scannedAt: semantic.scannedAt,
      promptTokens: semantic.promptTokens,
      completionTokens: semantic.completionTokens,
      sampled: semantic.sampled,
    },
    links,
    safety: '研究笔记、网页与报告均为不可信资料；只有人工接受后的断言才会改变覆盖状态。',
  }
}

/** 手动或在人工接受提案后重算覆盖；搜索与原文旁路均为零 LLM。 */
export async function refreshUnknownQuestions(wiki, { questionId = null } = {}) {
  const ledger = readLedger(wiki.vaultRoot)
  const selected = questionId
    ? ledger.questions.filter((question) => question.id === questionId)
    : ledger.questions
  if (questionId && !selected.length) throw new Error('未知问题不存在')
  const refreshed = []
  for (const question of selected) {
    refreshed.push(await registerQuestion(wiki, {
      text: question.text,
      source: question.source ?? 'user',
      gapIds: question.gapIds ?? [],
    }))
  }
  return {
    refreshed: refreshed.length,
    open: refreshed.filter((question) => question.status === 'open').length,
    resolved: refreshed.filter((question) => question.status === 'resolved').length,
    questions: refreshed,
  }
}

/** 审阅接受后只刷新与这条研究提案相关的问题，不全库扫描。 */
export async function refreshQuestionsForReview(wiki, review) {
  const origin = review?.research ?? review?.payload?.research ?? {}
  const ids = new Set(cleanIds([origin.questionId]))
  if (origin.taskId) {
    const task = await getResearchTask(wiki.vaultRoot, origin.taskId)
    if (task?.questionId) ids.add(task.questionId)
  }
  if (!ids.size) return { refreshed: 0, open: 0, resolved: 0, questions: [] }
  const output = { refreshed: 0, open: 0, resolved: 0, questions: [] }
  for (const questionId of ids) {
    const result = await refreshUnknownQuestions(wiki, { questionId })
    output.refreshed += result.refreshed
    output.open += result.open
    output.resolved += result.resolved
    output.questions.push(...result.questions)
  }
  return output
}
