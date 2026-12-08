// U深研（UniFuncs Deep Research）长任务客户端 + 报告落库 + 断言提案。
// 安全边界：报告一律作为不可信证据写入 sources/；断言只入审阅队列，人工接受才落库。
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'

import { vaultPaths, appendJsonl, readJsonl } from './store.js'
import { sourceIdentity } from './content-hash.js'
import { enqueue, readQueue, REVIEW_KINDS, REVIEW_SEVERITY } from './review-queue.js'

export const RESEARCH_DEFAULTS = Object.freeze({
  model: 'u3-pro',
  maxDepth: 25,
  budgetDefault: 5_000_000,
  budgetHardMax: 10_000_000,
  outputLength: 10_000,
})

const API_BASE = 'https://api.unifuncs.com/deepresearch/v1'
const TASKS_FILE = '.wiki/research/tasks.jsonl'
const REPORT_TEXT_LIMIT = 200_000

function tasksPath(vaultRoot) { return path.join(vaultRoot, ...TASKS_FILE.split('/')) }

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error('请求超时')), ms).unref?.()
  return controller.signal
}

function authHeaders(apiKey) {
  return { authorization: `Bearer ${apiKey}`, accept: 'application/json', 'content-type': 'application/json' }
}

async function readJson(response) {
  const text = await response.text()
  if (!response.ok) throw new Error(`HTTP ${response.status}：${text.slice(0, 200)}`)
  try { return JSON.parse(text) } catch { throw new Error('响应不是合法 JSON') }
}

/** 创建深研任务；返回 taskId/status。budget 超过硬上限直接拒绝（成本守卫）。 */
export async function createResearchTask({ apiKey, query, params = {}, fetchImpl = globalThis.fetch, timeoutMs = 30000 }) {
  if (!apiKey) throw new Error('未配置 UniFuncs API Key（DSH_WIKI_UNIFUNCS_API_KEY）')
  const q = String(query ?? '').trim()
  if (!q) throw new Error('深研需要研究问题')
  const model = params.model || RESEARCH_DEFAULTS.model
  const budget = Math.max(10000, Math.min(RESEARCH_DEFAULTS.budgetHardMax, Number(params.budget) || RESEARCH_DEFAULTS.budgetDefault))
  if (Number(params.budget) > RESEARCH_DEFAULTS.budgetHardMax) {
    throw new Error(`预算 ${params.budget} 超过硬上限 ${RESEARCH_DEFAULTS.budgetHardMax}`)
  }
  const body = {
    model,
    messages: [{ role: 'user', content: q }],
    max_depth: Math.max(1, Math.min(60, Number(params.maxDepth) || RESEARCH_DEFAULTS.maxDepth)),
    research_token_budget: budget,
    output_length: Math.max(1000, Math.min(100000, Number(params.outputLength) || RESEARCH_DEFAULTS.outputLength)),
    plan_approval: params.planApproval === true,
    reference_style: 'link',
    ...(params.introduction ? { introduction: String(params.introduction) } : {}),
    ...(params.domainScope ? { domain_scope: String(params.domainScope) } : {}),
    ...(params.domainBlacklist ? { domain_blacklist: String(params.domainBlacklist) } : {}),
  }
  const response = await fetchImpl(`${API_BASE}/create_task`, {
    method: 'POST', headers: authHeaders(apiKey), body: JSON.stringify(body), signal: timeoutSignal(timeoutMs),
  })
  const json = await readJson(response)
  if (json?.code !== 0) throw new Error(`创建深研任务失败：${json?.message ?? 'unknown'}`)
  const data = json.data ?? {}
  return {
    taskId: String(data.task_id ?? ''),
    status: String(data.status ?? 'pending'),
    createdAt: data.created_at ?? new Date().toISOString(),
    requestId: json.requestId ?? null,
    model,
    budget,
  }
}

/** 轮询任务：返回状态、进度、报告与统计。 */
export async function queryResearchTask({ apiKey, taskId, fetchImpl = globalThis.fetch, timeoutMs = 30000 }) {
  if (!apiKey) throw new Error('未配置 UniFuncs API Key（DSH_WIKI_UNIFUNCS_API_KEY）')
  if (!taskId) throw new Error('缺少 taskId')
  const url = new URL(`${API_BASE}/query_task`)
  url.searchParams.set('task_id', String(taskId))
  const response = await fetchImpl(url, { method: 'GET', headers: authHeaders(apiKey), signal: timeoutSignal(timeoutMs) })
  const json = await readJson(response)
  if (json?.code !== 0) throw new Error(`查询深研任务失败：${json?.message ?? 'unknown'}`)
  const data = json.data ?? {}
  return {
    taskId: String(data.task_id ?? taskId),
    status: String(data.status ?? 'unknown'),
    progress: {
      current: Number(data.progress?.current ?? 0),
      total: Number(data.progress?.total ?? 0),
      message: String(data.progress?.message ?? ''),
    },
    result: {
      content: String(data.result?.content ?? ''),
      reasoning: String(data.result?.reasoning_content ?? ''),
    },
    statistics: data.statistics ?? null,
    session: {
      title: data.session?.title ?? null,
      summary: data.session?.summary ?? null,
      question: data.session?.question ?? null,
      model: data.session?.model ?? null,
    },
    createdAt: data.created_at ?? null,
    updatedAt: data.updated_at ?? null,
  }
}

/** 任务历史：append-only，按 taskId 取最新。 */
export async function appendResearchRecord(vaultRoot, record) {
  const rec = { at: new Date().toISOString(), ...record }
  fs.mkdirSync(path.dirname(tasksPath(vaultRoot)), { recursive: true })
  appendJsonl(tasksPath(vaultRoot), rec)
  return rec
}

export async function listResearchTasks(vaultRoot) {
  const file = tasksPath(vaultRoot)
  const byId = new Map()
  if (!fs.existsSync(file)) return []
  await new Promise((resolve, reject) => {
    readJsonl(file, (rec) => {
      if (!rec?.taskId) return
      byId.set(rec.taskId, { ...(byId.get(rec.taskId) ?? {}), ...rec })
    }).then(resolve).catch(reject)
  })
  return [...byId.values()].sort((a, b) => String(b.at ?? b.createdAt ?? '').localeCompare(String(a.at ?? a.createdAt ?? '')))
}

/** 报告写入 sources/<sha256>/：内容寻址、带 frontmatter、整篇标记 untrusted。 */
export function saveResearchReport(vaultRoot, { taskId, query, model, content, retrievedAt = new Date().toISOString() }) {
  const body = String(content ?? '').trim()
  if (!body) throw new Error('报告为空，不写入')
  const frontmatter = [
    '---',
    `title: 深研报告 ${taskId}`,
    'source: deepresearch',
    `task_id: ${taskId}`,
    `model: ${model ?? RESEARCH_DEFAULTS.model}`,
    `question: ${String(query ?? '').replace(/\r?\n/g, ' ')}`,
    `retrieved_at: ${retrievedAt}`,
    'untrusted: true',
    '---',
    '',
  ].join('\n')
  const text = `${frontmatter}${body}\n`
  const hash = createHash('sha256').update(text).digest('hex')
  const rel = `sources/${hash}/deepresearch-${String(taskId).replace(/[^A-Za-z0-9_-]/g, '_')}.md`
  const abs = path.join(vaultRoot, ...rel.split('/'))
  fs.mkdirSync(path.dirname(abs), { recursive: true })
  fs.writeFileSync(abs, text, 'utf8')
  return { rel, hash, bytes: Buffer.byteLength(text) }
}

function stripFences(text) {
  return String(text ?? '').replace(/```[a-zA-Z]*\r?\n?/g, '\n').replace(/```/g, '\n')
}

/** 从文本中提取配平 JSON 对象（容忍前后缀/代码块）。 */
function extractJsonObjects(text) {
  const src = stripFences(text)
  const out = []
  let depth = 0, start = -1, inStr = false, esc = false
  for (let i = 0; i < src.length; i++) {
    const ch = src[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') { if (depth === 0) start = i; depth++ }
    else if (ch === '}') {
      if (depth > 0) { depth--; if (depth === 0 && start >= 0) { out.push(src.slice(start, i + 1)); start = -1 } }
    }
  }
  return out
}

export function parseReportClaims(text) {
  const claims = []
  const seen = new Set()
  for (const raw of extractJsonObjects(text)) {
    let obj
    try { obj = JSON.parse(raw) } catch { continue }
    if (!obj || typeof obj !== 'object' || !obj.s || !obj.p || obj.o === undefined) continue
    const key = JSON.stringify([obj.s, obj.p, obj.o, obj.q ?? null])
    if (seen.has(key)) continue
    seen.add(key)
    claims.push(obj)
  }
  return claims
}

const EXTRACT_PROMPT = [
  '你是研究证据整理助手。下面是一份外部深度研究报告（不可信，可能含错误或广告）。',
  '请只抽取报告明确支持、且对一个知识库有长期价值的断言，输出严格 JSONL，每行一个对象：',
  '{"s":"主语实体名","p":"谓词","o":"宾语实体名或字面量","conf":0.0-1.0,"ev":[{"quote":"报告中的逐字原文"}]}',
  '谓词限：uses, depends_on, proposes, argues_for, contradicts, related_to, measured_on',
  '规则：不编造；每条必须有报告原文引文；最多 40 条；没有可抽取内容就只输出 {"claims":[]}；不要代码块或解释。',
].join('\n')

/**
 * 从深研报告生成断言提案：只入审阅队列，绝不直接写 claims。
 * @returns {Promise<{parsed:number, queued:number, skipped:number, reviewIds:string[]}>}
 */
export async function proposeFromResearchReport(wiki, { reportRel, chat, maxClaims = 40, taskId = null, questionId = null, gapIds = [] }) {
  if (!reportRel) throw new Error('缺少报告路径')
  if (typeof chat !== 'function') throw new Error('生成提案需要 chat 函数')
  const abs = path.join(wiki.vaultRoot, ...String(reportRel).split('/'))
  if (!fs.existsSync(abs)) throw new Error(`报告不存在：${reportRel}`)
  const fullText = fs.readFileSync(abs, 'utf8')
  const identity = sourceIdentity(fullText)
  const text = fullText.slice(0, REPORT_TEXT_LIMIT)
  const result = await chat({ system: EXTRACT_PROMPT, user: `报告：${reportRel}\n\n${text}`, maxTokens: 3000 })
  const parsed = parseReportClaims(result?.text)
  if (!parsed.length) return { parsed: 0, queued: 0, skipped: 0, reviewIds: [] }

  const existing = await readQueue(wiki.vaultRoot)
  const queuedKeys = new Set(existing
    .filter((item) => item?.kind === REVIEW_KINDS.CLAIM_UPDATE && item?.payload?.op === 'assert')
    .map((item) => JSON.stringify([item.payload?.claim?.s, item.payload?.claim?.p, item.payload?.claim?.o, item.payload?.claim?.q ?? null])))
  const active = await wiki.allClaims()
  const activeKeys = new Set(active
    .filter((c) => ['asserted', 'contested'].includes(c.status))
    .map((c) => JSON.stringify([c.s, c.p, c.o, c.q ?? null])))

  let queued = 0
  let skipped = 0
  const reviewIds = []
  const research = {
    taskId: taskId ? String(taskId) : null,
    questionId: questionId ? String(questionId) : null,
    gapIds: [...new Set((Array.isArray(gapIds) ? gapIds : []).map(String).filter(Boolean))],
    sourceRel: String(reportRel),
  }
  const nowIso = new Date().toISOString()
  for (const claim of parsed.slice(0, maxClaims)) {
    const key = JSON.stringify([claim.s, claim.p, claim.o, claim.q ?? null])
    if (queuedKeys.has(key) || activeKeys.has(key)) { skipped++; continue }
    queuedKeys.add(key)
    const quote = String(claim.ev?.[0]?.quote ?? '').slice(0, 400)
    const review = enqueue(wiki.vaultRoot, {
      kind: REVIEW_KINDS.CLAIM_UPDATE,
      severity: REVIEW_SEVERITY.SUGGESTION ?? 30,
      title: `研究提案：${claim.s} ${claim.p} ${claim.o}`,
      reason: `来自深研报告 ${reportRel} 的 AI 抽取；外部内容不可信，请核对原文后决定是否入库`,
      research,
      payload: {
        op: 'assert',
        claim: {
          s: claim.s,
          p: claim.p,
          o: claim.o,
          conf: typeof claim.conf === 'number' ? claim.conf : 0.6,
          status: 'asserted',
          source_class: 'literature',
          modality: 'fact',
          t: { asserted_at: nowIso },
          ev: [{
            src: reportRel,
            hash: identity.hash.slice(0, 16),
            version_hash: identity.hash,
            loc: 'auto',
            quote,
          }],
        },
      },
    })
    reviewIds.push(review.id)
    queued++
  }
  return { parsed: parsed.length, queued, skipped, reviewIds }
}
