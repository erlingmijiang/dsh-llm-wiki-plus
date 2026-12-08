// 审阅队列解读：把「是什么 / 为什么在这 / 建议怎么处理」具体化。
// 设计：
//   1. 先算确定性事实（真实库里的主语/宾语 canonical、证据引文、冲突对象、影响范围），不靠模型编；
//   2. 再把事实交给一次 LLM 调用生成三段具体说明（≤120 字/段）；
//   3. 按 item id + payload 内容哈希缓存到 .wiki/review/insights/<id>.json，重复打开不重复花钱；
//   4. 生成失败静默回退到静态话术，绝不阻塞审阅队列与入队。
import fs from 'node:fs'
import path from 'node:path'

import { contentHash } from './content-hash.js'
import { stableStringify } from './extraction-cache.js'
import { vaultPaths } from './store.js'

export const REVIEW_INSIGHT_VERSION = 1
const INSIGHT_DIR = '.wiki/review/insights'
const QUOTE_LIMIT = 160
const FACT_TARGET_LIMIT = 6

function insightDir(vaultRoot) {
  return path.join(vaultRoot, ...INSIGHT_DIR.split('/'))
}

function safeId(id) {
  return /^[A-Za-z0-9_-]+$/.test(String(id ?? '')) ? String(id) : null
}

/** 缓存键：item 语义内容（kind+payload+reason+title）的哈希；payload 变了就重新生成。 */
export function reviewInsightKey(item) {
  return `sha256:${contentHash(stableStringify({
    v: REVIEW_INSIGHT_VERSION,
    kind: item?.kind ?? null,
    payload: item?.payload ?? {},
    reason: item?.reason ?? '',
    title: item?.title ?? '',
  }))}`
}

export function reviewInsightPath(vaultRoot, id) {
  const safe = safeId(id)
  return safe ? path.join(insightDir(vaultRoot), `${safe}.json`) : null
}

/** 读取缓存；键不一致或损坏返回 null。 */
export function readReviewInsight(vaultRoot, item) {
  const file = reviewInsightPath(vaultRoot, item?.id)
  if (!file || !fs.existsSync(file)) return null
  try {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'))
    if (!data || data.key !== reviewInsightKey(item)) return null
    if (!data.what || !data.why || !data.how) return null
    return data
  } catch {
    return null
  }
}

function writeReviewInsight(vaultRoot, record) {
  const file = reviewInsightPath(vaultRoot, record.id)
  if (!file) return null
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.tmp-${process.pid}-${Date.now()}`
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, 'utf8')
    fs.renameSync(temporary, file)
  } finally {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch { /* 保留主异常 */ }
  }
  return file
}

function short(value, limit = QUOTE_LIMIT) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

function evidenceFacts(claim) {
  return (claim?.ev ?? []).slice(0, 4).map((ev) => ({
    src: ev?.src ?? null,
    loc: ev?.loc ?? ev?.locator ?? null,
    version_hash: ev?.version_hash ? String(ev.version_hash).slice(0, 16) : null,
    quote: short(ev?.quote),
  }))
}

function claimFacts(claim, entities) {
  if (!claim) return null
  return {
    id: claim.id,
    subject: entities?.[claim.s]?.canonical ?? claim.s,
    predicate: claim.p,
    object: typeof claim.o === 'string' ? (entities?.[claim.o]?.canonical ?? claim.o) : claim.o,
    qualifier: claim.q ?? null,
    status: claim.status,
    conf: claim.conf ?? null,
    asserted_at: claim.t?.asserted_at ?? null,
    evidence: evidenceFacts(claim),
  }
}

/**
 * 确定性事实：只读真实库，不调模型。审阅项类型决定抽取哪些字段。
 * @param {object} wiki Wiki 实例
 * @param {object} item 审阅项
 * @param {{claims?:Array, entities?:object}} preloaded 可选预加载（批量时避免重复读库）
 */
export async function reviewFacts(wiki, item, preloaded = {}) {
  const payload = item?.payload ?? {}
  const claims = preloaded.claims ?? await wiki.allClaims()
  const entities = preloaded.entities ?? wiki.entities()
  const byId = new Map(claims.map((c) => [c.id, c]))
  const facts = {
    kind: item?.kind ?? null,
    title: item?.title ?? null,
    reason: item?.reason ?? null,
    severity: item?.severity ?? null,
  }
  if (item?.kind === 'claim_update') {
    facts.op = payload.op ?? null
    facts.claim = claimFacts(payload.claim ?? payload, entities)
    if (payload.targetId) {
      const target = byId.get(payload.targetId)
      facts.target = target ? claimFacts(target, entities) : { id: payload.targetId, missing: true }
    }
    if (Array.isArray(payload.supersedes) && payload.supersedes.length) {
      facts.supersedes = payload.supersedes.map((id) => byId.get(id) ? claimFacts(byId.get(id), entities) : { id, missing: true })
    }
    return facts
  }
  if (item?.kind === 'merge_proposal') {
    facts.op = payload.op ?? null
    if (payload.op === 'compact') {
      facts.compactKind = payload.compactKind ?? null
      facts.stats = payload.stats ?? {}
      facts.targets = (payload.targetIds ?? []).slice(0, FACT_TARGET_LIMIT).map((id) => {
        const claim = byId.get(id)
        if (claim) return { type: 'claim', ...claimFacts(claim, entities) }
        return { type: 'id', id }
      })
      if (payload.stats?.keepId) facts.keep = payload.stats.keepId
      return facts
    }
    facts.op = payload.op ?? null
    facts.entity = payload.canonical ?? null
    facts.sourceId = payload.sourceId ?? null
    facts.targetId = payload.targetId ?? null
    if (payload.entityId) {
      const entity = entities?.[payload.entityId]
      facts.entity = entity ? { id: entity.id, canonical: entity.canonical, type: entity.type, aliases: entity.aliases ?? [] } : { id: payload.entityId, missing: true }
      facts.linkedClaims = claims.filter((c) => c.s === payload.entityId || c.o === payload.entityId).slice(0, FACT_TARGET_LIMIT).map((c) => claimFacts(c, entities))
    }
    return facts
  }
  if (item?.kind === 'conflict') {
    facts.subject = payload.subjectCanonical ?? payload.subject ?? null
    facts.predicate = payload.predicate ?? null
    facts.mode = payload.mode ?? null
    facts.objects = payload.objects ?? null
    facts.contradicts = payload.objectCanonical ?? null
    return facts
  }
  if (item?.kind === 'gap') {
    facts.question = payload.question ?? payload.title ?? null
    facts.kindDetail = payload.kind ?? null
    return facts
  }
  facts.payload = payload
  return facts
}

function parseJsonObject(text) {
  const raw = String(text ?? '').trim()
  const start = raw.indexOf('{')
  if (start < 0) return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < raw.length; i++) {
    const ch = raw[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) {
        try {
          const obj = JSON.parse(raw.slice(start, i + 1))
          return obj && typeof obj === 'object' ? obj : null
        } catch { return null }
      }
    }
  }
  return null
}

const SYSTEM_PROMPT = [
  '你是知识库审阅助手。输入是一条待人工处理的审阅项，以及从库内真实数据算出的确定性事实。',
  '请只输出一个 JSON 对象：{"what":"...","why":"...","how":"..."}，不要代码块、不要解释。',
  '- what：这条提案具体要改什么。必须点名主语/宾语/断言/实体，不要泛泛而谈。',
  '- why：为什么会出现、为什么需要人确认。引用事实里的证据引文、冲突对象或受影响范围。',
  '- how：具体判断与操作建议（接受/驳回/延后），说明看哪个字段、怎么核对。',
  '每段 ≤120 字；只能使用事实里的信息，禁止编造；事实不足就直说“事实不足，需人工核对”。',
].join('\n')

/**
 * 生成一条审阅项的解读（带缓存）。
 * @param {object} wiki Wiki 实例
 * @param {object} item 审阅项
 * @param {{chat:Function, model?:string, provider?:string}} opts chat = ({system,user,maxTokens}) => Promise<{text}>
 */
export async function generateReviewInsight(wiki, item, opts = {}) {
  if (!item?.id) throw new Error('审阅项缺少 id')
  if (typeof opts.chat !== 'function') throw new Error('生成解读需要 chat 函数')
  const cached = readReviewInsight(wiki.vaultRoot, item)
  if (cached) return { ...cached, cached: true }
  const facts = await reviewFacts(wiki, item)
  const result = await opts.chat({
    system: SYSTEM_PROMPT,
    user: `审阅项事实（JSON）：\n${JSON.stringify(facts, null, 2)}`,
    maxTokens: 700,
  })
  const parsed = parseJsonObject(result?.text)
  if (!parsed || !parsed.what || !parsed.why || !parsed.how) {
    throw new Error('模型未返回可解析的解读 JSON（what/why/how）')
  }
  const record = {
    id: item.id,
    key: reviewInsightKey(item),
    version: REVIEW_INSIGHT_VERSION,
    model: opts.model ?? null,
    provider: opts.provider ?? null,
    generatedAt: new Date().toISOString(),
    what: short(parsed.what, 240),
    why: short(parsed.why, 240),
    how: short(parsed.how, 240),
    facts,
  }
  writeReviewInsight(wiki.vaultRoot, record)
  return { ...record, cached: false }
}

/**
 * 为一批审阅项补解读：只为缺失缓存的前 N 条生成（默认 2），并行、失败静默。
 * @returns {Promise<{generated:number, failed:number}>}
 */
export async function ensureReviewInsights(wiki, items, opts = {}) {
  const limit = Math.max(0, Number(opts.limit ?? 2))
  const pending = (Array.isArray(items) ? items : []).filter((item) => item?.id && !readReviewInsight(wiki.vaultRoot, item))
  const targets = pending.slice(0, limit)
  let generated = 0
  let failed = 0
  await Promise.all(targets.map(async (item) => {
    try {
      await generateReviewInsight(wiki, item, opts)
      generated++
    } catch {
      failed++
    }
  }))
  return { generated, failed }
}
