// P4 第二阶段：知识边界扩展（手动触发）。
// 只生成研究问题，不发起研究、不写断言、不接受提案；模型输出始终是不可信线索。
import fs from 'node:fs'
import path from 'node:path'

import { appendJsonl, vaultPaths } from './store.js'
import { ulid } from './ulid.js'
import { listResearchTasks } from './research-task.js'
import { scanStructuralGaps } from './knowledge-health.js'
import { rebuildNavigation } from './navigation-index.js'
import {
  normalizeQuestionText,
  readLedger,
  registerQuestion,
} from './question-ledger.js'
import {
  makeGapId,
  questionForStructuralGap,
  refreshUnknownQuestions,
} from './unknown-map.js'

export const EXPANSION_DEFAULTS = Object.freeze({ maxQuestions: 5, maxDepth: 3 })
const CONFIG_FILE = 'unknown-map/expansion-config.json'
const STATE_FILE = 'unknown-map/expansion-state.json'
const HISTORY_FILE = 'unknown-map/expansion-history.jsonl'
const MODES = new Set(['rule', 'model'])

function dotFile(vaultRoot, rel) {
  return path.join(vaultPaths(vaultRoot).dot, ...rel.split('/'))
}

function readJson(file, fallback) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(temporary, file)
}

function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(min, Math.min(max, Math.round(number)))
}

function cleanText(value, max = 500) {
  return String(value ?? '').normalize('NFKC').trim().slice(0, max)
}

function uniqStrings(values, max = 100) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => String(value ?? '').trim())
    .filter(Boolean))].slice(0, max)
}

export function normalizeExpansionConfig(input = {}, base = EXPANSION_DEFAULTS) {
  return {
    version: 1,
    maxQuestions: clampInt(input.maxQuestions, base.maxQuestions ?? EXPANSION_DEFAULTS.maxQuestions, 1, 20),
    maxDepth: clampInt(input.maxDepth, base.maxDepth ?? EXPANSION_DEFAULTS.maxDepth, 1, 5),
    updatedAt: new Date().toISOString(),
  }
}

export function readExpansionConfig(vaultRoot) {
  const value = readJson(dotFile(vaultRoot, CONFIG_FILE), null)
  if (!value) return { ...EXPANSION_DEFAULTS, version: 1, updatedAt: null }
  return normalizeExpansionConfig(value, value)
}

export function saveExpansionConfig(vaultRoot, input = {}) {
  const config = normalizeExpansionConfig(input, readExpansionConfig(vaultRoot))
  writeJsonAtomic(dotFile(vaultRoot, CONFIG_FILE), config)
  return config
}

function readExpansionState(vaultRoot) {
  const value = readJson(dotFile(vaultRoot, STATE_FILE), null)
  return {
    version: 1,
    knownClaimIds: Array.isArray(value?.knownClaimIds) ? value.knownClaimIds.map(String) : null,
    knownStructuralGapIds: Array.isArray(value?.knownStructuralGapIds) ? value.knownStructuralGapIds.map(String) : [],
    lastExpansionId: value?.lastExpansionId ?? null,
    lastExpandedAt: value?.lastExpandedAt ?? null,
  }
}

function saveExpansionState(vaultRoot, state) {
  writeJsonAtomic(dotFile(vaultRoot, STATE_FILE), state)
}

export function readExpansionHistory(vaultRoot, { limit = 20 } = {}) {
  const file = dotFile(vaultRoot, HISTORY_FILE)
  if (!fs.existsSync(file)) return []
  const rows = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean)
  const output = []
  for (const row of rows.slice(-Math.max(1, Math.min(200, Number(limit) || 20))).reverse()) {
    try { output.push(JSON.parse(row)) } catch { /* 坏行跳过 */ }
  }
  return output
}

function readHistoryCount(vaultRoot) {
  const file = dotFile(vaultRoot, HISTORY_FILE)
  if (!fs.existsSync(file)) return 0
  try { return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).length } catch { return 0 }
}

export function readExpansionOverview(vaultRoot, { limit = 20 } = {}) {
  const config = readExpansionConfig(vaultRoot)
  const state = readExpansionState(vaultRoot)
  const history = readExpansionHistory(vaultRoot, { limit })
  return {
    config,
    defaults: { ...EXPANSION_DEFAULTS },
    totalHistory: readHistoryCount(vaultRoot),
    state: {
      baselineEstablished: Array.isArray(state.knownClaimIds),
      knownClaims: Array.isArray(state.knownClaimIds) ? state.knownClaimIds.length : 0,
      knownStructuralGaps: state.knownStructuralGapIds.length,
      lastExpansionId: state.lastExpansionId,
      lastExpandedAt: state.lastExpandedAt,
    },
    last: history[0] ?? null,
    history,
  }
}

function appendHistory(vaultRoot, event) {
  appendJsonl(dotFile(vaultRoot, HISTORY_FILE), event)
}

async function refreshDerived(wiki) {
  const result = { pages: false, index: false, navigation: false, questions: 0, warnings: [] }
  try {
    await wiki.renderAll()
    result.pages = true
  } catch (error) { result.warnings.push(`页面刷新失败：${error.message}`) }
  try {
    await wiki.rebuildIndex()
    result.index = true
  } catch (error) { result.warnings.push(`索引重建失败：${error.message}`) }
  try {
    await rebuildNavigation(wiki)
    result.navigation = true
  } catch (error) { result.warnings.push(`主题导航重建失败：${error.message}`) }
  try {
    result.questions = (await refreshUnknownQuestions(wiki)).refreshed
  } catch (error) { result.warnings.push(`问题覆盖刷新失败：${error.message}`) }
  return result
}

function taskQuestionIndex(tasks) {
  const bySource = new Map()
  for (const task of tasks) {
    if (!task?.questionId) continue
    for (const rel of [task.noteRel, task.reportRel]) {
      if (!rel) continue
      const key = String(rel).replace(/\\/g, '/').replace(/^\.\//, '')
      if (!bySource.has(key)) bySource.set(key, task.questionId)
    }
  }
  return bySource
}

function claimQuestionText(claim, entities) {
  const name = (value) => {
    if (typeof value !== 'string') return JSON.stringify(value)
    return entities[value]?.canonical ?? value
  }
  const subject = name(claim.s)
  const object = name(claim.o)
  const templates = {
    uses: `请研究「${subject}」使用「${object}」的机制、适用条件与已知局限，并给出可核验证据。`,
    depends_on: `请研究「${subject}」依赖「${object}」的具体方式、替代方案与失效风险。`,
    proposes: `请核查「${subject}」提出「${object}」的原始出处、核心主张与后续验证。`,
    argues_for: `请核查「${subject}」支持「${object}」的论证、证据与反例。`,
    contradicts: `请研究「${subject}」与「${object}」冲突的证据与适用边界。`,
    related_to: `请研究「${subject}」与「${object}」的关系类型、证据与边界。`,
    measured_on: `请核验「${subject}」在「${object}」上的测量方法、数据来源与可复现性。`,
  }
  return templates[claim.p] ?? `请研究断言「${subject} ${claim.p} ${object}」成立的条件、证据与反例。`
}

function uniqueCandidates(candidates, limit = 200) {
  const seen = new Set()
  const output = []
  for (const candidate of candidates) {
    const key = normalizeQuestionText(candidate.text)
    if (!key || seen.has(key)) continue
    seen.add(key)
    output.push(candidate)
    if (output.length >= limit) break
  }
  return output
}

function ruleCandidates({ newClaims, ledger, tasks, entities, claimMap, structural, maxDepth }) {
  const candidates = []
  const skippedDepth = { value: 0 }
  const questionById = new Map(ledger.questions.map((question) => [question.id, question]))
  const sourceToQuestion = taskQuestionIndex(tasks)

  for (const claim of newClaims) {
    const parentQuestionId = (claim.ev ?? [])
      .map((ev) => String(ev?.src ?? '').replace(/\\/g, '/').replace(/^\.\//, ''))
      .map((src) => sourceToQuestion.get(src))
      .find(Boolean) ?? null
    const parent = parentQuestionId ? questionById.get(parentQuestionId) : null
    const depth = parent ? (Number(parent.derivedFrom?.depth) || 0) + 1 : 1
    if (depth > maxDepth) { skippedDepth.value++; continue }
    candidates.push({
      text: claimQuestionText(claim, entities),
      source: 'boundary-rule',
      parentQuestionIds: parent ? [parent.id] : [],
      claimIds: [claim.id],
      gapIds: [],
      depth,
      priority: parent ? 0 : 1,
      why: `新接受断言 ${claim.id} 照亮了新的知识边界`,
    })
  }

  for (const question of ledger.questions) {
    if (question.status === 'resolved') continue
    const parentDepth = Number(question.derivedFrom?.depth) || 0
    const depth = parentDepth + 1
    for (const coverage of question.coverage ?? []) {
      if (coverage.status === 'covered') continue
      if (depth > maxDepth) { skippedDepth.value++; continue }
      const prefix = coverage.status === 'partial' ? '请补强' : '请补充研究'
      candidates.push({
        text: `${prefix}「${coverage.text}」，当前${coverage.status === 'partial' ? '只有弱覆盖' : '没有覆盖'}；请给出可核验证据并说明边界。`,
        source: 'boundary-rule',
        parentQuestionIds: [question.id],
        claimIds: [],
        gapIds: question.gapIds ?? [],
        depth,
        priority: 2,
        why: `父问题「${question.text}」仍有${coverage.status === 'partial' ? '弱覆盖' : '未覆盖'}要求`,
      })
    }
  }

  for (const gap of structural) {
    if (gap.questionId) continue
    if (!gap.suggestedQuestion) continue
    candidates.push({
      text: gap.suggestedQuestion,
      source: 'boundary-rule',
      parentQuestionIds: [],
      claimIds: [],
      gapIds: [gap.id],
      depth: 1,
      priority: 3,
      why: gap.why || `结构缺口 ${gap.kind}`,
    })
  }

  return {
    candidates: uniqueCandidates(candidates.sort((a, b) => a.priority - b.priority)),
    skippedDepth: skippedDepth.value,
    claimMap,
  }
}

function modelCandidates({ response, maxDepth, ledger, entities, allClaims, structural, maxQuestions }) {
  const text = String(response?.text ?? '')
  const started = text.indexOf('{')
  const ended = text.lastIndexOf('}')
  if (started < 0 || ended <= started) throw new Error('模型没有返回可解析的边界问题 JSON')
  let parsed
  try { parsed = JSON.parse(text.slice(started, ended + 1)) } catch {
    throw new Error('模型返回的边界问题 JSON 无法解析')
  }
  if (!parsed || !Array.isArray(parsed.questions)) throw new Error('模型返回缺少 questions 数组')
  const questionById = new Map(ledger.questions.map((question) => [question.id, question]))
  const claimIds = new Set(allClaims.map((claim) => claim.id))
  const gapIds = new Set(structural.map((gap) => gap.id))
  const candidates = []
  let skippedDepth = 0
  for (const raw of parsed.questions.slice(0, maxQuestions * 3)) {
    const questionText = cleanText(raw?.question, 400)
    if (!questionText) continue
    const parentId = cleanText(raw?.parentQuestionId, 80)
    const parent = parentId ? questionById.get(parentId) : null
    const depth = parent ? (Number(parent.derivedFrom?.depth) || 0) + 1 : 1
    if (depth > maxDepth) { skippedDepth++; continue }
    candidates.push({
      text: questionText,
      source: 'boundary-model',
      parentQuestionIds: parent ? [parent.id] : [],
      claimIds: uniqStrings(raw?.claimIds, 20).filter((id) => claimIds.has(id)),
      gapIds: uniqStrings(raw?.gapIds, 20).filter((id) => gapIds.has(id)),
      depth,
      priority: 0,
      why: cleanText(raw?.why, 500),
      entityCount: Object.keys(entities).length,
    })
  }
  return { candidates: uniqueCandidates(candidates), skippedDepth }
}

function expansionPrompt({ purpose, newClaims, ledger, structural, maxQuestions, maxDepth, entities }) {
  const f = (id) => entities[id]?.canonical ?? id
  const claimLines = newClaims.slice(0, 40).map((claim) =>
    `- ${claim.id}: ${f(claim.s)} ${claim.p} ${typeof claim.o === 'string' ? f(claim.o) : JSON.stringify(claim.o)}`).join('\n') || '（无）'
  const questionLines = ledger.questions
    .filter((question) => question.status !== 'resolved')
    .slice(0, 40)
    .map((question) => {
      const missing = (question.coverage ?? []).filter((coverage) => coverage.status !== 'covered').map((coverage) => coverage.text)
      return `- ${question.id}: ${question.text}${missing.length ? `（缺口：${missing.join('；')}）` : ''}`
    }).join('\n') || '（无）'
  const gapLines = structural.slice(0, 40).map((gap) =>
    `- ${gap.id}: ${gap.title}${gap.suggestedQuestion ? ` → ${gap.suggestedQuestion}` : ''}`).join('\n') || '（无）'
  const existingLines = ledger.questions.slice(-80).map((question) => `- ${question.text}`).join('\n') || '（无）'
  return {
    system: [
      '你是知识库的探索编辑。只提出下一步值得研究的问题，不编造事实，不写断言。',
      '问题必须具体、可检索、可找到证据；优先覆盖新断言带来的边界和当前未覆盖要求。',
      '只输出一个 JSON 对象，不要 Markdown 代码块，不要解释。',
      'JSON 结构：{"questions":[{"question":"一句研究问题","why":"为什么值得研究（1 句）","parentQuestionId":"已有问题 id 或 null","claimIds":["仅可引用给定 claim id"],"gapIds":["仅可引用给定 gap id"]}]}',
      `最多输出 ${maxQuestions} 条；推导深度不得超过 ${maxDepth}；没有合适问题就返回 {"questions":[]}。`,
    ].join('\n'),
    user: [
      `【库目的】\n${purpose || '（未填写）'}`,
      `【自上次扩展以来新接受的断言】\n${claimLines}`,
      `【当前未解决的问题】\n${questionLines}`,
      `【结构缺口】\n${gapLines}`,
      `【已有问题（避免重复）】\n${existingLines}`,
    ].join('\n\n'),
  }
}

function stopReason({ candidates, newQuestions, skippedDepth, newClaims, structural, uncoveredQuestions }) {
  if (newQuestions > 0) return 'ok'
  if (candidates.length === 0) {
    if (!newClaims && !structural.length && !uncoveredQuestions) return 'no_new_inputs'
    if (skippedDepth > 0) return 'max_depth'
    return 'no_candidates'
  }
  if (skippedDepth > 0) return 'max_depth'
  return 'all_duplicates'
}

/** 运行一次手动边界扩展。所有问题都只登记为研究线索，不创建研究任务。 */
export async function runBoundaryExpansion(wiki, { mode = 'rule', chat = null, maxQuestions, maxDepth } = {}) {
  const vaultRoot = wiki.vaultRoot
  const resolvedMode = MODES.has(mode) ? mode : 'rule'
  if (resolvedMode === 'model' && typeof chat !== 'function') throw new Error('模型深扫缺少模型能力')
  const config = saveExpansionConfig(vaultRoot, { maxQuestions, maxDepth })
  const startedAt = new Date().toISOString()
  const startedMs = Date.now()
  const expansionId = `exp_${ulid().toLowerCase()}`
  const event = {
    version: 1,
    id: expansionId,
    at: startedAt,
    mode: resolvedMode,
    config: { maxQuestions: config.maxQuestions, maxDepth: config.maxDepth },
    status: 'running',
    stopReason: null,
    refresh: null,
    inputs: null,
    generated: 0,
    registered: 0,
    duplicates: 0,
    skippedDepth: 0,
    newQuestionIds: [],
    model: null,
    error: null,
    durationMs: 0,
  }

  const refresh = await refreshDerived(wiki)
  event.refresh = refresh
  try {
    const ledger = readLedger(vaultRoot)
    const allClaims = await wiki.allClaims()
    const activeClaims = allClaims.filter((claim) => ['asserted', 'contested'].includes(claim.status))
    const state = readExpansionState(vaultRoot)
    const knownClaims = state.knownClaimIds ? new Set(state.knownClaimIds) : null
    const newClaims = (knownClaims ? activeClaims.filter((claim) => !knownClaims.has(claim.id)) : activeClaims)
      .sort((a, b) => String(b.t?.asserted_at ?? '').localeCompare(String(a.t?.asserted_at ?? '')))
    const entities = wiki.entities()
    const claimMap = new Map(allClaims.map((claim) => [claim.id, claim]))
    const scan = await scanStructuralGaps(wiki)
    const structural = scan.gaps.map((gap) => {
      const id = makeGapId('structural', gap)
      const linked = ledger.questions.find((question) => (question.gapIds ?? []).includes(id))
      return {
        ...gap,
        id,
        questionId: linked?.id ?? null,
        suggestedQuestion: questionForStructuralGap(gap, { entities, claims: claimMap }),
      }
    })
    const knownGaps = new Set(state.knownStructuralGapIds)
    const newStructuralGaps = structural.filter((gap) => !knownGaps.has(gap.id)).length
    const uncoveredQuestions = ledger.questions.filter((question) =>
      question.status !== 'resolved'
      && (question.coverage ?? []).some((coverage) => coverage.status !== 'covered')).length
    const tasks = await listResearchTasks(vaultRoot)
    event.inputs = {
      activeClaims: activeClaims.length,
      newClaims: newClaims.length,
      questions: ledger.questions.length,
      uncoveredQuestions,
      structuralGaps: structural.length,
      newStructuralGaps,
    }

    let candidates = []
    let skippedDepth = 0
    let modelStats = null
    if (resolvedMode === 'rule') {
      const ruled = ruleCandidates({
        newClaims,
        ledger,
        tasks,
        entities,
        claimMap,
        structural,
        maxDepth: config.maxDepth,
      })
      candidates = ruled.candidates
      skippedDepth = ruled.skippedDepth
    } else {
      let purpose = ''
      try {
        if (fs.existsSync(wiki.P.purpose)) purpose = fs.readFileSync(wiki.P.purpose, 'utf8').slice(0, 1200)
      } catch { /* 目的文件不可读不阻断 */ }
      const prompt = expansionPrompt({
        purpose,
        newClaims,
        ledger,
        structural,
        maxQuestions: config.maxQuestions,
        maxDepth: config.maxDepth,
        entities,
      })
      const response = await chat({ system: prompt.system, user: prompt.user, maxTokens: 1800 })
      const modeled = modelCandidates({
        response,
        maxDepth: config.maxDepth,
        ledger,
        entities,
        allClaims: activeClaims,
        structural,
        maxQuestions: config.maxQuestions,
      })
      candidates = modeled.candidates
      skippedDepth = modeled.skippedDepth
      modelStats = {
        promptTokens: response?.promptTokens ?? 0,
        completionTokens: response?.completionTokens ?? 0,
      }
      event.model = modelStats
    }

    const existingIds = new Set(ledger.questions.map((question) => question.id))
    const seen = new Set()
    const newQuestionIds = []
    let duplicates = 0
    for (const candidate of candidates) {
      if (newQuestionIds.length >= config.maxQuestions) break
      const key = normalizeQuestionText(candidate.text)
      if (!key || seen.has(key)) { duplicates++; continue }
      seen.add(key)
      const registered = await registerQuestion(wiki, {
        text: candidate.text,
        source: candidate.source,
        gapIds: candidate.gapIds,
        derivedFrom: {
          parentQuestionIds: candidate.parentQuestionIds,
          claimIds: candidate.claimIds,
          gapIds: candidate.gapIds,
          expansionIds: [expansionId],
          mode: resolvedMode,
          depth: candidate.depth,
        },
      })
      if (existingIds.has(registered.id)) {
        duplicates++
      } else {
        existingIds.add(registered.id)
        newQuestionIds.push(registered.id)
      }
    }

    const reason = stopReason({
      candidates,
      newQuestions: newQuestionIds.length,
      skippedDepth,
      newClaims: newClaims.length,
      structural,
      uncoveredQuestions,
    })
    event.status = newQuestionIds.length ? 'ok' : 'stopped'
    event.stopReason = reason
    event.generated = candidates.length
    event.registered = newQuestionIds.length
    event.duplicates = duplicates
    event.skippedDepth = skippedDepth
    event.newQuestionIds = newQuestionIds
    event.durationMs = Date.now() - startedMs

    saveExpansionState(vaultRoot, {
      version: 1,
      knownClaimIds: activeClaims.map((claim) => claim.id).sort(),
      knownStructuralGapIds: structural.map((gap) => gap.id).sort(),
      lastExpansionId: expansionId,
      lastExpandedAt: event.at,
    })
    appendHistory(vaultRoot, event)
    return event
  } catch (error) {
    event.status = 'failed'
    event.stopReason = 'failed'
    event.error = error.message
    event.durationMs = Date.now() - startedMs
    appendHistory(vaultRoot, event)
    throw error
  }
}
