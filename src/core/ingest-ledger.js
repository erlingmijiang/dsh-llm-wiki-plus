// 摄入台账：source → 断言 → 页面 的三层映射。
// 存储：.wiki/ingest-ledger.jsonl（append-only）。
// 用途：改一个源时只重算受影响的断言与页面，避免全量重算。

import fs from 'node:fs'
import path from 'node:path'
import { vaultPaths, appendJsonl, readJsonl } from './store.js'

const LEDGER_FILE = '.wiki/ingest-ledger.jsonl'

/** 会改变「源状态」的记录类型；claim_linked / page_rendered 只是明细，不改变状态。 */
const STATE_OPS = new Set(['source_seen', 'source_ingested', 'source_stale'])

export const LEDGER_OPS = Object.freeze({
  SOURCE_SEEN: 'source_seen',         // 第一次见到某源
  SOURCE_INGESTED: 'source_ingested', // 摄入完成
  SOURCE_STALE: 'source_stale',       // 源内容变化，标记为待重算
  CLAIM_LINKED: 'claim_linked',       // 断言归属到某源
  PAGE_RENDERED: 'page_rendered',     // 页面由哪些断言渲染而成
})

// ─── 唯一的「已完成」口径（摄入清单与摄入跳过共用）──────────────────
// 只认最后一次 source_ingested 记录实际产出的断言数：本次新写入 + 复用的旧断言。
// 历史 claim_linked 累计不能当作依据——否则一次 0 条断言的抽取失败会被之前的
// 成功记录顶上，出现「清单显示可摄入、一摄却永远跳过」的口径不一致。
// 老版本记录没有 claimsWritten/reusedClaims 字段时回退到历史 claim_linked 计数，
// 避免既有库的语义突变。

/** 从一条 source_ingested 记录里取「本次产出的断言数」；老记录无计数字段时返回 null。 */
export function producedClaimsOf(record) {
  if (!record || record.op !== LEDGER_OPS.SOURCE_INGESTED) return null
  const hasCounters = record.claimsWritten !== undefined || record.reusedClaims !== undefined
  if (!hasCounters) return null
  return (record.claimsWritten ?? 0) + (record.reusedClaims ?? 0)
}

/**
 * 源是否「已摄入完成」：内容哈希未变，且上次摄入确实产出过断言。
 * 清单的 processed 判定与摄入的跳过判定都必须调它，保证两边永远同一结论。
 * @param {{lastOp?:string,lastHash?:string|null,lastClaims?:number,claimCount?:number}|null} status
 * @param {string|null|undefined} currentHash 当前内容哈希
 */
export function isSourceSettled(status, currentHash) {
  if (!status) return false
  const stateOp = status.lastStateOp ?? status.lastOp
  if (stateOp !== LEDGER_OPS.SOURCE_INGESTED) return false
  const produced = Number(status.lastClaims ?? status.claimCount ?? 0)
  if (!(produced > 0)) return false
  if (!currentHash || !status.lastHash) return false
  return String(status.lastHash) === String(currentHash)
}

function ledgerPath(vaultRoot) {
  return path.join(vaultRoot, LEDGER_FILE)
}

export function ledgerAppend(vaultRoot, op, payload) {
  const rec = {
    ts: new Date().toISOString(),
    op,
    ...payload,
  }
  appendJsonl(ledgerPath(vaultRoot), rec)
  return rec
}

export async function ledgerReadAll(vaultRoot) {
  const out = []
  const p = ledgerPath(vaultRoot)
  if (!fs.existsSync(p)) return out
  await readJsonl(p, (rec) => out.push(rec))
  return out
}

/** 从该源的记录里取「最近一次已知内容哈希」「最近一次状态记录」「最近一次摄入记录」。 */
function summarize(records) {
  let last = null
  let lastHashed = null
  let lastIngest = null
  let lastStateOp = null
  for (const rec of records) {
    last = rec
    if (rec.hash) lastHashed = rec
    if (rec.op === LEDGER_OPS.SOURCE_INGESTED) lastIngest = rec
    if (STATE_OPS.has(rec.op)) lastStateOp = rec.op
  }
  return { last, lastHashed, lastIngest, lastStateOp }
}

/** 把一组记录折算成统一状态（同步索引与异步查询共用同一段逻辑）。 */
function statusOf(src, records) {
  const { last, lastHashed, lastIngest, lastStateOp } = summarize(records)
  const linkedCount = records.filter((r) => r.op === LEDGER_OPS.CLAIM_LINKED).length
  const produced = lastIngest ? producedClaimsOf(lastIngest) : null
  const lastClaims = produced === null ? linkedCount : produced
  return {
    src,
    lastOp: last?.op ?? null,
    lastStateOp: lastStateOp ?? last?.op ?? null,
    lastTs: last?.ts ?? null,
    // 最近一次已知内容哈希：与同步索引口径一致，避免「后追加的无哈希记录把哈希抹掉」
    lastHash: lastHashed?.hash ?? null,
    // 上次摄入产出的断言数（新写入 + 复用）；老记录回退历史 claim_linked
    lastClaims,
    lastClaimsSource: produced === null ? 'linked-fallback' : 'last-ingest',
    linkedCount,
    lastIngestTs: lastIngest?.ts ?? null,
    pagePaths: [...new Set(records.filter((r) => r.op === LEDGER_OPS.PAGE_RENDERED && r.page).map((r) => r.page))],
  }
}

/** 查询某源当前的最新状态（摄入跳过判定用这个口径）。 */
export async function sourceStatus(vaultRoot, sourcePath) {
  const all = await ledgerReadAll(vaultRoot)
  const mine = all.filter((r) => r.src === sourcePath)
  if (!mine.length) return null
  const status = statusOf(sourcePath, mine)
  // 兼容字段：老代码读 claimCount，值与新口径一致
  return { ...status, claimCount: status.lastClaims }
}

/** 同步一次性读台账，聚合 src → 最新状态（候选列表哈希检测用，避免每源全量读）。 */
export function ledgerSourceIndexSync(vaultRoot) {
  const bySrc = new Map()
  const p = ledgerPath(vaultRoot)
  if (!fs.existsSync(p)) return new Map()
  let text = ''
  try { text = fs.readFileSync(p, 'utf8') } catch { return new Map() }
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let rec
    try { rec = JSON.parse(line) } catch { continue }
    if (!rec?.src) continue
    let list = bySrc.get(rec.src)
    if (!list) { list = []; bySrc.set(rec.src, list) }
    list.push(rec)
  }
  const out = new Map()
  for (const [src, records] of bySrc) {
    const status = statusOf(src, records)
    out.set(src, { ...status, claimCount: status.lastClaims })
  }
  return out
}

/** 列出某源关联的所有断言 ID。 */
export async function claimsOfSource(vaultRoot, sourcePath) {
  const all = await ledgerReadAll(vaultRoot)
  return all
    .filter((r) => r.op === LEDGER_OPS.CLAIM_LINKED && r.src === sourcePath)
    .map((r) => r.claim)
}

/** 列出某源影响到的页面路径。 */
export async function pagesOfSource(vaultRoot, sourcePath) {
  const all = await ledgerReadAll(vaultRoot)
  return [...new Set(
    all.filter((r) => r.op === LEDGER_OPS.PAGE_RENDERED && r.src === sourcePath).map((r) => r.page)
  )]
}

/** 反向：某条断言来自哪些源。 */
export async function sourcesOfClaim(vaultRoot, claimId) {
  const all = await ledgerReadAll(vaultRoot)
  return [...new Set(
    all.filter((r) => r.op === LEDGER_OPS.CLAIM_LINKED && r.claim === claimId).map((r) => r.src)
  )]
}
