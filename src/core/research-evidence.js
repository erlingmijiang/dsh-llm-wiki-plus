// 研究提案证据兼容层：新提案在生成时写 hash；旧提案（v0.18.1 及以前）可能只写了 src/loc/quote。
// 接受旧提案时，从真实库内来源补齐 hash；不伪造、不放宽全局断言校验。
import fs from 'node:fs'
import path from 'node:path'

import { normalizeContent, sourceIdentity } from './content-hash.js'
import { getResearchTask } from './research-task.js'
import { findEvidenceSource, listSourceFiles } from './source-layout.js'

const REMOTE_SRC_RE = /^[a-z][a-z0-9+.-]*:\/\//i

function localCandidate(value) {
  if (typeof value !== 'string' || !value.trim()) return null
  if (REMOTE_SRC_RE.test(value.trim())) return null
  return value
}

function stemOf(rel) {
  const base = rel.split('/').pop() ?? ''
  return base.replace(/\.md$/i, '').replace(/-\d+$/i, '')
}

function evidenceKey(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[*_#>\[\]()（）【】「」“”"'，。；：、!?！？\s-]/g, '')
}

/** 引文与来源的字符二元组覆盖率；用于旧研究笔记已被删除时定位同一正文副本。 */
function quoteOverlap(quote, text) {
  const q = evidenceKey(quote)
  if (q.length < 8) return 0
  const grams = new Set()
  for (let i = 0; i < q.length - 1; i++) grams.add(q.slice(i, i + 2))
  const haystack = evidenceKey(text)
  let hit = 0
  for (const gram of grams) if (haystack.includes(gram)) hit++
  return hit / grams.size
}

/**
 * 原笔记被删除/改名时，摄入副本常以「原名-1.md / 原名-2.md」留在 sources/。
 * 只在同名副本中找；优先逐字命中，其次用引文重合度定位，弱相关一律拒绝。
 */
function findMovedSourceCopy(vaultRoot, src, quote) {
  const stem = stemOf(src)
  if (!stem) return null
  const candidates = listSourceFiles(vaultRoot).filter((item) => stemOf(item.path) === stem)
  if (!candidates.length) return null
  const exactQuote = String(quote ?? '').trim()
  if (exactQuote) {
    const normalizedQuote = normalizeContent(exactQuote)
    const scored = []
    for (const item of candidates) {
      let text = ''
      try { text = fs.readFileSync(item.full, 'utf8') } catch { continue }
      const score = text.includes(exactQuote) || normalizeContent(text).includes(normalizedQuote)
        ? 1
        : quoteOverlap(exactQuote, text)
      scored.push({ path: item.path, score })
    }
    scored.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path))
    return scored[0]?.score >= 0.5 ? scored[0].path : null
  }
  return candidates.length === 1 ? candidates[0].path : null
}

/** 旧版研究提案没有 research 元数据，只能从标题/原因识别来源；正常提案不走回填。 */
export function isResearchReviewItem(item) {
  if (!item || item.kind !== 'claim_update') return false
  if (item.research && typeof item.research === 'object') return true
  if (String(item.title ?? '').startsWith('研究提案：')) return true
  const reason = String(item.reason ?? '')
  return reason.includes('来自深研报告') || reason.includes('研究笔记')
}

/**
 * 为研究提案中缺 hash 的证据补齐真实内容哈希。
 * - 先按 ev.src 在当前库内解析；
 * - 再回退到 research.taskId 的已归档笔记/报告；
 * - 仍找不到可读来源则抛错，不写任何断言。
 */
export async function resolveResearchProposalEvidence(vaultRoot, item) {
  const claim = item?.payload?.claim
  if (!claim || !Array.isArray(claim.ev)) return claim
  if (!claim.ev.some((ev) => !ev?.hash)) return claim

  let taskSource = null
  const taskId = item?.research?.taskId
  if (taskId) {
    try {
      const task = await getResearchTask(vaultRoot, String(taskId))
      taskSource = task?.noteRel || task?.reportRel || null
    } catch { /* 任务已删除时走 ev.src 或明确报错 */ }
  }

  const identityCache = new Map()
  const resolveIdentity = (src, quote) => {
    let resolved = findEvidenceSource(vaultRoot, src)
    if (!resolved) resolved = findMovedSourceCopy(vaultRoot, src, quote)
    if (!resolved) return null
    if (!identityCache.has(resolved)) {
      const full = path.join(vaultRoot, ...resolved.split('/'))
      const text = fs.readFileSync(full, 'utf8')
      identityCache.set(resolved, { src: resolved, ...sourceIdentity(text) })
    }
    return identityCache.get(resolved)
  }

  const next = { ...claim, ev: claim.ev.map((ev) => (ev && typeof ev === 'object' ? { ...ev } : ev)) }
  for (let index = 0; index < next.ev.length; index++) {
    const ev = next.ev[index]
    if (!ev || typeof ev !== 'object') continue
    if (typeof ev.hash === 'string' && ev.hash.trim()) continue

    const candidates = [
      localCandidate(ev.src),
      localCandidate(item?.research?.sourceRel),
      localCandidate(taskSource),
    ].filter(Boolean)
    let source = null
    for (const candidate of [...new Set(candidates)]) {
      source = resolveIdentity(candidate, ev.quote)
      if (source) break
    }
    if (!source) {
      const shown = ev.src ? `"${ev.src}"` : '（空）'
      const taskHint = taskSource ? `；关联任务来源 "${taskSource}" 也不可读` : ''
      throw new Error(`研究提案证据无法核验：ev[${index}] 缺少 hash，来源 ${shown} 在库内找不到可读取正文${taskHint}；请重新研究、补齐证据或驳回该提案`)
    }
    if (ev.src !== source.src) {
      if (ev.src) ev.original_src = String(ev.src)
      ev.src = source.src
    }
    ev.hash = source.hash.slice(0, 16)
    if (!ev.version_hash) ev.version_hash = source.hash
    if (!ev.loc) ev.loc = 'auto'
  }
  return next
}
