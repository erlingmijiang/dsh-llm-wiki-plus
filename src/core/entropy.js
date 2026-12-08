// P3「熵指标」核心模块（架构 §6.8）：stale 比例、重复实体率、孤儿页率、周变更量。
// 供 Studio 首页熵趋势展示；本模块只做机制，不做工具注册（index.js 由主控集成）。
// 契约：零 LLM、确定性（同一 vault + 同一 now → 同一输出）、只读（绝不写任何文件）。
//
// 判定口径全部复用现有模块，不重造算法：
//   stale    freshness.listStaleClaims：active（asserted/contested）且 deriveFreshness=stale，
//            即已落盘 verify_after < now；无到期策略的 unverified 不算 stale。
//   重复     entity-cleanup.diagnoseEntities：非 retired 实体按 normalizeEntityKey(canonical)
//            归一化分组，组内 ≥2 个即「疑似同物多名」（与清理合并提案同口径）。
//            分子 = 各组涉及实体数之和；分母 = 全部实体数（含 retired，与 health().entities
//            同口径）；retired 实体不参与分组判定。
//   孤儿     lib.Wiki.health()：孤岛粗算——实体 slug 没有任何入链 [[wikilink]]；
//            分母 = wiki/ 下全部 .md 页面数（含 index）。分子是「无入链实体数」，
//            极端情况（大量实体未渲染页面）可能大于页面数，与 health() 保持一致，不截断。
//   变更量   changesets.listChangesets：按 created_at 落在窗口内计数，不区分 status
//            （proposed/applied/failed/observed/reverted 都算一次变更）；
//            created_at 缺失或非法的记录不计入。
//
// 历史熵不可重建：entities.json 与 wiki/ 页面是覆盖式存储，changeset 只记录操作不是全量快照，
// 因此 entropyTrend 只给「周变更量趋势 + 当前熵快照」，绝不虚构历史 stale/重复/孤儿比例。

import { listStaleClaims } from './freshness.js'
import { diagnoseEntities } from './entity-cleanup.js'
import { listChangesets } from './changesets.js'
import { parseTime } from './time.js'
import { openVault } from './lib.js'

const DAY_MS = 24 * 60 * 60 * 1000
const WEEK_MS = 7 * DAY_MS
const ACTIVE_STATUS = new Set(['asserted', 'contested'])

/** 比例统一保留 4 位小数；分母为 0 时由调用方直接给 0。 */
function round4(value) {
  return Math.round(value * 10000) / 10000
}

/** 统计闭区间 [fromMs, toMs] 内的 changeset 数及其 claimOps/noteOps 总数。 */
function countChangesInRange(vaultRoot, fromMs, toMs) {
  let changesets = 0
  let claimOps = 0
  let noteOps = 0
  for (const rec of listChangesets(vaultRoot)) {
    const ms = parseTime(rec?.created_at)
    if (ms === null || ms < fromMs || ms > toMs) continue
    changesets += 1
    claimOps += Array.isArray(rec.claimOps) ? rec.claimOps.length : 0
    noteOps += Array.isArray(rec.noteOps) ? rec.noteOps.length : 0
  }
  return { changesets, claimOps, noteOps }
}

/**
 * 计算当前熵快照（只读、零 LLM、确定性）。
 * @param wiki 已打开的 Wiki 实例（openVault 返回值）
 * @param options.now 当前时间（Date/毫秒/ISO 字符串），缺省 new Date()
 * @param options.windowDays 变更量窗口天数，缺省 7；必须是正有限数
 * @returns Promise<{
 *   staleRatio: number,          // stale active 断言 / active 断言（4 位小数，分母 0 → 0）
 *   duplicateEntityRate: number, // 疑似同物多名组涉及实体数 / 全部实体数（4 位小数）
 *   orphanPageRate: number,      // health().orphanPages / health().pages（4 位小数）
 *   weeklyChanges: number,       // 窗口 [now-windowDays 天, now] 内 changeset 数
 *   counts: { activeClaims, staleClaims, entities, duplicateEntities, duplicateGroups,
 *             pages, orphanPages, changesets, claimOps, noteOps },
 *   window: { from: ISO字符串, to: ISO字符串 }
 * }>
 */
export async function computeEntropy(wiki, { now, windowDays = 7 } = {}) {
  if (!wiki || typeof wiki.vaultRoot !== 'string') throw new TypeError('wiki 必须是已打开的 vault 实例')
  const nowMs = parseTime(now ?? new Date())
  if (nowMs === null) throw new TypeError('now 必须是合法时间')
  if (typeof windowDays !== 'number' || !Number.isFinite(windowDays) || windowDays <= 0) {
    throw new TypeError('windowDays 必须是正有限数')
  }
  const fromMs = nowMs - windowDays * DAY_MS

  // stale 比例：分母只数 active（asserted/contested），与 listStaleClaims 的过滤口径一致。
  const claims = await wiki.allClaims()
  const activeClaims = claims.filter((c) => c && ACTIVE_STATUS.has(c.status))
  const staleClaims = listStaleClaims(claims, { now: nowMs })
  const staleRatio = activeClaims.length ? round4(staleClaims.length / activeClaims.length) : 0

  // 重复实体率：分组判定复用 diagnoseEntities（排除 retired），分母为全部实体数。
  const entityTotal = Object.keys(wiki.entities()).length
  const duplicateGroups = diagnoseEntities(wiki).duplicates.suspects
  const duplicateEntities = duplicateGroups.reduce((n, g) => n + g.ids.length, 0)
  const duplicateEntityRate = entityTotal ? round4(duplicateEntities / entityTotal) : 0

  // 孤儿页率：直接复用 Wiki.health() 的孤岛粗算口径（入链 wikilink / 全部页面）。
  const health = await wiki.health()
  const orphanPageRate = health.pages ? round4(health.orphanPages / health.pages) : 0

  // 周变更量：闭区间 [from, to]，附窗口内 claimOps/noteOps 计数。
  const changes = countChangesInRange(wiki.vaultRoot, fromMs, nowMs)

  return {
    staleRatio,
    duplicateEntityRate,
    orphanPageRate,
    weeklyChanges: changes.changesets,
    counts: {
      activeClaims: activeClaims.length,
      staleClaims: staleClaims.length,
      entities: entityTotal,
      duplicateEntities,
      duplicateGroups: duplicateGroups.length,
      pages: health.pages,
      orphanPages: health.orphanPages,
      changesets: changes.changesets,
      claimOps: changes.claimOps,
      noteOps: changes.noteOps,
    },
    window: { from: new Date(fromMs).toISOString(), to: new Date(nowMs).toISOString() },
  }
}

/**
 * 熵趋势：按周桶聚合历史 changeset 数量 + 当前熵快照（只读、零 LLM）。
 * 周桶为左开右闭 (from, to]，最新桶含 now；桶按时间升序（最旧在前）。
 * 历史 stale/重复/孤儿比例不可重建（实体与页面是覆盖式存储，changeset 非全量快照），
 * 因此周桶只含变更量，绝不虚构历史熵比例；current 字段才是当前快照。
 * @param vaultRoot vault 根目录（只读打开，不 autoInit）
 * @param options.weeks 周桶数量，缺省 8；必须是正整数
 * @param options.now 当前时间（Date/毫秒/ISO 字符串），缺省 new Date()
 * @returns Promise<{
 *   now: ISO字符串,
 *   weeks: [{ from: ISO, to: ISO, changesets: number, claimOps: number, noteOps: number }],
 *   current: computeEntropy 的完整输出（windowDays 固定 7）,
 *   note: string  // 给 Studio 的口径说明
 * }>
 */
export async function entropyTrend(vaultRoot, { weeks = 8, now } = {}) {
  if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) throw new TypeError('vaultRoot 必须是非空路径字符串')
  if (!Number.isSafeInteger(weeks) || weeks <= 0) throw new TypeError('weeks 必须是正整数')
  const nowMs = parseTime(now ?? new Date())
  if (nowMs === null) throw new TypeError('now 必须是合法时间')

  const wiki = openVault(vaultRoot)
  const current = await computeEntropy(wiki, { now: nowMs })

  // 预建 weeks 个空桶：buckets[i] 覆盖 (now-(weeks-i)*7天, now-(weeks-i-1)*7天]。
  const buckets = Array.from({ length: weeks }, (_, i) => {
    const toMs = nowMs - (weeks - 1 - i) * WEEK_MS
    return {
      from: new Date(toMs - WEEK_MS).toISOString(),
      to: new Date(toMs).toISOString(),
      changesets: 0,
      claimOps: 0,
      noteOps: 0,
    }
  })
  for (const rec of listChangesets(vaultRoot)) {
    const ms = parseTime(rec?.created_at)
    if (ms === null || ms > nowMs) continue // 未来记录不计入
    // idx=0 落在最新桶；恰好整周边界的记录归入较旧一侧（左开右闭）。
    const idx = Math.floor((nowMs - ms) / WEEK_MS)
    if (idx < 0 || idx >= weeks) continue // 超出趋势范围的历史不计入
    const bucket = buckets[weeks - 1 - idx]
    bucket.changesets += 1
    bucket.claimOps += Array.isArray(rec.claimOps) ? rec.claimOps.length : 0
    bucket.noteOps += Array.isArray(rec.noteOps) ? rec.noteOps.length : 0
  }

  return {
    now: new Date(nowMs).toISOString(),
    weeks: buckets,
    current,
    note: '历史 stale/重复/孤儿比例不可重建（实体与页面为覆盖式存储），周桶只提供变更量趋势；current 为当前熵快照。',
  }
}