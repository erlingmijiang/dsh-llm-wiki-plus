// 研究任务模型（Agent 主导的多轮研究 + U深研托管后端共用）。
// 设计要点：
//   1. 任务是 append-only 的事件流：start / round / status / archive 都追加记录，按 id 取最新；
//   2. 研究循环由 Agent 执行（Host 插件拿不到 agents 服务），插件只负责记账与归档；
//   3. 归档 = 可读笔记（notes/inbox）+ 原始证据（sources/<hash>）+ 断言提案（人工接受才入库）；
//   4. 预留 backend='agent' 的任务状态，未来 Host 侧若有研究循环可直接消费同一任务流。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { appendJsonl, readJsonl } from './store.js'

export const RESEARCH_BACKENDS = Object.freeze({ AGENT: 'agent', UNIFUNCS: 'unifuncs' })
export const RESEARCH_STATUS = Object.freeze({
  OPEN: 'open',            // 已建任务，等待 Agent 推进
  RESEARCHING: 'researching',
  ARCHIVED: 'archived',
  FAILED: 'failed',
  CANCELLED: 'cancelled',
  PENDING: 'pending',      // U深研远端排队
  COMPLETED: 'completed',  // U深研完成
})

export const RESEARCH_BUDGET = Object.freeze({
  maxRounds: 8,
  maxSources: 20,
  maxRoundsCap: 20,
  maxSourcesCap: 50,
})

const TASKS_FILE = '.wiki/research/tasks.jsonl'
const NOTE_TEXT_LIMIT = 60_000
const EVIDENCE_TEXT_LIMIT = 40_000

function tasksPath(vaultRoot) { return path.join(vaultRoot, ...TASKS_FILE.split('/')) }

function cleanId(value) {
  return String(value ?? '').replace(/[^A-Za-z0-9_-]/g, '')
}

/** 用问题原文做文件名：替换 Windows/Obsidian 非法字符，去掉首尾点与空格。 */
export function sanitizeFileBase(text, fallback = '研究笔记') {
  const cleaned = String(text ?? '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '')
    .trim()
  const base = cleaned || fallback
  return base.length > 80 ? base.slice(0, 80).trim() : base
}

/** 归一化预算：默认值 + 硬上限，越界收敛而不是报错。 */
export function normalizeResearchBudget(input = {}) {
  const rounds = Number(input.maxRounds)
  const sources = Number(input.maxSources)
  return {
    maxRounds: Number.isFinite(rounds) ? Math.max(1, Math.min(RESEARCH_BUDGET.maxRoundsCap, Math.round(rounds))) : RESEARCH_BUDGET.maxRounds,
    maxSources: Number.isFinite(sources) ? Math.max(1, Math.min(RESEARCH_BUDGET.maxSourcesCap, Math.round(sources))) : RESEARCH_BUDGET.maxSources,
  }
}

/** 把一条事件记录并进任务快照（后写覆盖，rounds/sources 累加）。 */
export function mergeTaskEvent(current, event) {
  const base = current ?? {
    id: event.id,
    backend: event.backend ?? RESEARCH_BACKENDS.AGENT,
    status: RESEARCH_STATUS.OPEN,
    question: '',
    budget: normalizeResearchBudget(),
    rounds: [],
    sources: [],
    noteRel: null,
    reportRel: null,
    questionId: null,
    gapIds: [],
    proposalIds: [],
    createdAt: event.at ?? null,
    updatedAt: event.at ?? null,
  }
  const next = { ...base }
  if (event.deleted) next.deleted = true
  if (event.backend) next.backend = event.backend
  if (event.searchProvider !== undefined) next.searchProvider = event.searchProvider
  if (event.status) next.status = event.status
  if (event.question !== undefined) next.question = String(event.question)
  if (event.budget) next.budget = normalizeResearchBudget(event.budget)
  if (event.round) next.rounds = [...(next.rounds ?? []), event.round]
  if (Array.isArray(event.sources) && event.sources.length) {
    const seen = new Set((next.sources ?? []).map((s) => s.url))
    const added = []
    for (const source of event.sources) {
      if (!source?.url || seen.has(source.url)) continue
      seen.add(source.url)
      added.push(source)
    }
    next.sources = [...(next.sources ?? []), ...added]
  }
  if (event.noteRel !== undefined) next.noteRel = event.noteRel
  if (event.reportRel !== undefined) next.reportRel = event.reportRel
  if (event.questionId !== undefined) next.questionId = event.questionId ? String(event.questionId) : null
  if (Array.isArray(event.gapIds)) next.gapIds = [...new Set([...(next.gapIds ?? []), ...event.gapIds.map(String).filter(Boolean)])]
  if (Array.isArray(event.proposalIds)) next.proposalIds = [...new Set([...(next.proposalIds ?? []), ...event.proposalIds.map(String).filter(Boolean)])]
  if (event.remoteTaskId !== undefined) next.remoteTaskId = event.remoteTaskId
  if (event.progress !== undefined) next.progress = event.progress
  if (event.error !== undefined) next.error = event.error
  if (event.title !== undefined) next.title = event.title
  next.updatedAt = event.at ?? new Date().toISOString()
  return next
}

export async function appendResearchEvent(vaultRoot, event) {
  const record = { kind: 'research-task', at: new Date().toISOString(), ...event }
  fs.mkdirSync(path.dirname(tasksPath(vaultRoot)), { recursive: true })
  appendJsonl(tasksPath(vaultRoot), record)
  return record
}

async function readTaskEvents(vaultRoot) {
  const file = tasksPath(vaultRoot)
  const out = []
  if (!fs.existsSync(file)) return out
  await readJsonl(file, (rec) => { if (rec?.id) out.push(rec) })
  return out
}

/** 全部任务快照（按 id 合并事件，最近更新的在前）。 */
export async function listResearchTasks(vaultRoot) {
  const byId = new Map()
  for (const rec of await readTaskEvents(vaultRoot)) {
    byId.set(rec.id, mergeTaskEvent(byId.get(rec.id), rec))
  }
  return [...byId.values()]
    .filter((task) => !task.deleted)
    .sort((a, b) => String(b.updatedAt ?? '').localeCompare(String(a.updatedAt ?? '')))
}

export async function getResearchTask(vaultRoot, id) {
  const safe = cleanId(id)
  if (!safe) return null
  const events = (await readTaskEvents(vaultRoot)).filter((rec) => rec.id === safe)
  if (!events.length) return null
  let task = null
  for (const rec of events) task = mergeTaskEvent(task, rec)
  return task?.deleted ? null : task
}

/** 创建任务：Agent 后端建 open 任务；U深研后端建 pending 任务并交给调用方去 create_task。 */
export async function createResearchTask(vaultRoot, { question, backend = RESEARCH_BACKENDS.AGENT, budget = {}, title = null, questionId = null, gapIds = [] } = {}) {
  const text = String(question ?? '').trim()
  if (!text) throw new Error('研究任务需要问题或话题')
  const id = `rt_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
  const event = {
    id,
    backend,
    status: backend === RESEARCH_BACKENDS.UNIFUNCS ? RESEARCH_STATUS.PENDING : RESEARCH_STATUS.OPEN,
    question: text,
    budget: normalizeResearchBudget(budget),
    title: title ? String(title) : null,
    questionId: questionId ? String(questionId) : null,
    gapIds: [...new Set((Array.isArray(gapIds) ? gapIds : []).map(String).filter(Boolean))],
  }
  const rec = await appendResearchEvent(vaultRoot, event)
  return mergeTaskEvent(null, rec)
}

/** 记录一轮研究（Agent 侧：查询、发现、来源、下一步）。 */
export async function addResearchRound(vaultRoot, { id, query = '', findings = '', sources = [], nextQueries = [], status = null } = {}) {
  const task = await getResearchTask(vaultRoot, id)
  if (!task) throw new Error(`研究任务不存在：${id}`)
  if (task.rounds.length >= (task.budget?.maxRounds ?? RESEARCH_BUDGET.maxRounds)) {
    throw new Error(`已达到最大轮数 ${task.budget?.maxRounds}；如需继续请新建任务或调大预算`)
  }
  const round = {
    index: task.rounds.length + 1,
    at: new Date().toISOString(),
    query: String(query ?? ''),
    findings: String(findings ?? '').slice(0, 4000),
    nextQueries: (Array.isArray(nextQueries) ? nextQueries : []).map((q) => String(q)).slice(0, 8),
    sources: (Array.isArray(sources) ? sources : []).filter((s) => s?.url).slice(0, 20).map((s) => ({
      url: String(s.url),
      title: s.title ? String(s.title).slice(0, 200) : null,
      snippet: s.snippet ? String(s.snippet).slice(0, 400) : null,
      provider: s.provider ?? null,
    })),
  }
  const rec = await appendResearchEvent(vaultRoot, {
    id: task.id,
    round,
    sources: round.sources,
    status: status ?? RESEARCH_STATUS.RESEARCHING,
  })
  return mergeTaskEvent(task, rec)
}

export async function updateResearchTask(vaultRoot, { id, patch = {} } = {}) {
  const task = await getResearchTask(vaultRoot, id)
  if (!task) throw new Error(`研究任务不存在：${id}`)
  const allowed = ['status', 'progress', 'error', 'noteRel', 'reportRel', 'title']
  const event = { id: task.id }
  for (const key of allowed) if (patch[key] !== undefined) event[key] = patch[key]
  if (Object.keys(event).length === 1) return task
  const rec = await appendResearchEvent(vaultRoot, event)
  return mergeTaskEvent(task, rec)
}

function frontmatter(pairs) {
  return ['---', ...pairs.map(([k, v]) => `${k}: ${String(v ?? '')}`), '---', ''].join('\n')
}

/** 研究笔记：用问题原文命名（非法字符替换），任务 ID 放 frontmatter；同名覆盖并标记 overwritten。 */
export function saveResearchNote(vaultRoot, { taskId, question, backend, markdown, sources = [], title = null, questionId = null, gapIds = [] }) {
  const safe = cleanId(taskId)
  if (!safe) throw new Error('缺少任务 id')
  const body = String(markdown ?? '').trim()
  if (!body) throw new Error('归档需要研究笔记正文')
  const base = sanitizeFileBase(question || title || safe, `研究笔记-${safe}`)
  const text = `${frontmatter([
    ['title', base],
    ['source', 'research'],
    ['task_id', safe],
    ['question_id', questionId ?? ''],
    ['gap_ids', (Array.isArray(gapIds) ? gapIds : []).join(',')],
    ['backend', backend ?? RESEARCH_BACKENDS.AGENT],
    ['question', String(question ?? '').replace(/\r?\n/g, ' ')],
    ['created_at', new Date().toISOString()],
    ['untrusted', 'true'],
  ])}${body.slice(0, NOTE_TEXT_LIMIT)}\n`
  const rel = `notes/inbox/${base}.md`
  const abs = path.join(vaultRoot, ...rel.split('/'))
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  const overwritten = fs.existsSync(abs)
  fs.writeFileSync(abs, text, 'utf8')
  return { rel, bytes: Buffer.byteLength(text), sources: (sources ?? []).length, overwritten }
}

/** 原始证据：每个有正文的来源写一份 sources/<sha256>/<问题名>-<n>.md。 */
export function saveResearchEvidence(vaultRoot, { taskId, baseName, sources = [] }) {
  const safe = cleanId(taskId)
  const base = sanitizeFileBase(baseName || safe, `研究证据-${safe}`)
  const written = []
  const skipped = []
  let index = 0
  for (const source of sources) {
    index++
    const url = String(source?.url ?? '')
    const content = String(source?.content ?? '').trim()
    if (!url) { skipped.push({ reason: '缺少 url' }); continue }
    if (!content) { skipped.push({ url, reason: '没有抓取正文' }); continue }
    const text = `${frontmatter([
      ['title', source.title || url],
      ['source', 'research-evidence'],
      ['task_id', safe],
      ['url', url],
      ['retrieved_at', source.retrievedAt || new Date().toISOString()],
      ['untrusted', 'true'],
    ])}${content.slice(0, EVIDENCE_TEXT_LIMIT)}\n`
    const hash = createHash('sha256').update(text).digest('hex')
    const rel = `sources/${hash}/${base}-${index}.md`
    const abs = path.join(vaultRoot, ...rel.split('/'))
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, text, 'utf8')
    written.push({ url, rel, bytes: Buffer.byteLength(text) })
  }
  return { written, skipped }
}

/**
 * 归档一组研究产出：笔记 + 证据 + 任务状态 archived。
 * 断言不在这里写；由 propose 单独产提案。
 */
export async function archiveResearch(wiki, { taskId, markdown, title = null, sources = [] } = {}) {
  const vaultRoot = wiki.vaultRoot
  const task = await getResearchTask(vaultRoot, taskId)
  if (!task) throw new Error(`研究任务不存在：${taskId}`)
  const note = saveResearchNote(vaultRoot, {
    taskId: task.id,
    question: task.question,
    backend: task.backend,
    markdown,
    title,
    sources,
    questionId: task.questionId,
    gapIds: task.gapIds,
  })
  const evidence = saveResearchEvidence(vaultRoot, {
    taskId: task.id,
    baseName: task.question || title,
    sources: sources.length ? sources : task.sources,
  })
  const updated = await updateResearchTask(vaultRoot, {
    id: task.id,
    patch: { status: RESEARCH_STATUS.ARCHIVED, noteRel: note.rel, title: title || undefined },
  })
  return { ok: true, noteRel: note.rel, overwritten: note.overwritten, evidence: evidence.written, skippedEvidence: evidence.skipped, task: updated }
}
