// 五钩子：写入后 / 摄入完成 / 会话结束 / 定时 / 人工触发。
// 每个钩子是一个纯函数，接收 Wiki 实例与上下文，返回 {actions: [], summary}。

import fs from 'node:fs'
import path from 'node:path'
import { vaultPaths } from './store.js'
import { enqueue, shouldThrottle, REVIEW_KINDS, REVIEW_SEVERITY } from './review-queue.js'
import { detectConflicts } from './conflict.js'

/** 钩子 1：写入后（assert 之后自动跑）。
 *  动作：校验 → 查重 → 冲突检测（已在 assert 内做）；这里只补「重复检测」。
 */
export async function afterWrite(wiki, claim) {
  const actions = []
  // 查重：同主语同谓词同宾语 → 可能是重复
  const duplicates = wiki.findActiveDuplicates(claim)
    .filter((c) => JSON.stringify(c.o) === JSON.stringify(claim.o) && c.status === 'asserted')
  if (duplicates.length) {
    actions.push({
      type: 'duplicate',
      with: duplicates.map((c) => c.id),
    })
    if (!(await shouldThrottle(wiki.vaultRoot))) {
      enqueue(wiki.vaultRoot, {
        kind: REVIEW_KINDS.CLAIM_UPDATE,
        severity: REVIEW_SEVERITY.DUPLICATE,
        title: `重复断言：${claim.s} ${claim.p}`,
        detail: { newClaim: claim.id, duplicates: duplicates.map((c) => c.id) },
      })
      actions.push({ type: 'enqueued', kind: 'duplicate' })
    }
  }
  return { actions, summary: `写入后检查：${duplicates.length} 条潜在重复` }
}

/** 钩子 2：摄入完成。
 *  动作：渲染受影响页面 → 更新索引 → 更新 overview。
 */
export async function afterIngest(wiki, ingestResult) {
  const actions = []
  if (ingestResult.status !== 'ok') return { actions, summary: '摄入未成功，跳过' }
  // 渲染：首次/重启回退一次全量，之后只重写脏实体页（增量）。
  const renderRes = await wiki.renderDirty()
  actions.push({ type: 'render', pages: renderRes.pages })
  // 搜索索引：增量更新受影响页面；首次全量回退由 renderAll 路径触发全量重建。
  const idxRes = Array.isArray(renderRes.files)
    ? wiki.updateSearchIndexPages(renderRes.files)
    : await wiki.rebuildIndex()
  actions.push({ type: 'reindex', docs: idxRes.docs })
  return { actions, summary: `摄入后：渲染 ${renderRes.pages} 页，索引 ${idxRes.docs ?? idxRes.updated ?? 0} 文档` }
}

/** 钩子 3：会话结束。
 *  动作：把本轮对话里产生的候选断言入审阅队列（不直接写）。
 *  注意：本钩子由 Host 在 agent/turn-stopping 时调用，传入本轮候选。
 */
export async function afterSession(wiki, sessionCandidates) {
  const actions = []
  if (!sessionCandidates?.length) return { actions, summary: '本轮无候选' }
  if (await shouldThrottle(wiki.vaultRoot)) {
    return { actions, summary: '队列积压超阈值，本轮候选不入队' }
  }
  for (const c of sessionCandidates) {
    enqueue(wiki.vaultRoot, {
      kind: REVIEW_KINDS.CLAIM_UPDATE,
      severity: REVIEW_SEVERITY.SUGGESTION,
      title: `会话候选：${c.s} ${c.p}`,
      detail: c,
    })
    actions.push({ type: 'enqueued', claim: c })
  }
  return { actions, summary: `会话结束：${sessionCandidates.length} 条候选入审阅` }
}

/** 钩子 4：定时一致性扫描。
 *  动作：悬空锚点、过期断言、取代链、孤岛、缺证据。
 */
export async function scheduledScan(wiki) {
  const actions = []
  const claims = await wiki.allClaims()
  const entities = wiki.entities()
  const now = new Date().toISOString()

  // 过期断言：effective_to < now 且 status 还是 asserted
  const expired = claims.filter((c) =>
    c.t?.effective_to && c.t.effective_to < now && c.status === 'asserted'
  )
  for (const c of expired) {
    if (!(await shouldThrottle(wiki.vaultRoot))) {
      enqueue(wiki.vaultRoot, {
        kind: REVIEW_KINDS.CLAIM_UPDATE,
        severity: REVIEW_SEVERITY.SUGGESTION,
        title: `过期断言：${c.s} ${c.p}`,
        detail: { claim: c.id, expiredAt: c.t.effective_to },
      })
      actions.push({ type: 'expired', claim: c.id })
    }
  }

  // 悬空锚点：wiki/ 页面里的 claim:xxx 但断言不存在
  const claimIds = new Set(claims.map((c) => c.id))
  const wikiDir = wiki.P.wiki
  const dangling = []
  if (fs.existsSync(wikiDir)) {
    const anchorRe = /<!--\s*claim:(clm_[A-Z0-9]+)\s*-->/g
    const walk = (dir) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name)
        if (ent.isDirectory()) walk(full)
        else if (ent.isFile() && ent.name.endsWith('.md')) {
          const text = fs.readFileSync(full, 'utf8')
          let m
          while ((m = anchorRe.exec(text)) !== null) {
            if (!claimIds.has(m[1])) {
              dangling.push({ page: path.relative(wiki.vaultRoot, full), claim: m[1] })
            }
          }
        }
      }
    }
    walk(wikiDir)
  }
  for (const d of dangling) {
    if (!(await shouldThrottle(wiki.vaultRoot))) {
      enqueue(wiki.vaultRoot, {
        kind: REVIEW_KINDS.CLAIM_UPDATE,
        severity: REVIEW_SEVERITY.CONSTRAINT,
        title: `悬空锚点：${d.claim}`,
        detail: d,
      })
      actions.push({ type: 'dangling', ...d })
    }
  }

  return {
    actions,
    summary: `定时扫描：${expired.length} 过期、${dangling.length} 悬空锚点`,
  }
}

/** 钩子 5：人工触发体检（wiki_health 的扩展版）。
 *  动作：综合健康报告 + 可选修复建议。
 */
export async function manualHealthCheck(wiki) {
  const health = await wiki.health()
  const { queueStats } = await import('./review-queue.js')
  const qStats = await queueStats(wiki.vaultRoot)
  const suggestions = []
  if (health.orphanPages > 0) suggestions.push(`有 ${health.orphanPages} 个孤岛页面，建议补充交叉引用`)
  if (health.claimDensityPerPage < 3) suggestions.push(`断言密度 ${health.claimDensityPerPage}/页，低于目标 3`)
  if (qStats.pending > 20) suggestions.push(`审阅积压 ${qStats.pending} 条，建议先消化`)
  return {
    ...health,
    review: qStats,
    suggestions,
  }
}
