// P2-8：知识蒸馏为研究技能（skill-distiller）。
// 只读断言 / 实体 / 本体 / 缺口台账，把库内知识零 LLM、确定性蒸馏成独立技能包，
// 导出到 wiki/skills/<slug>/SKILL.md + wiki/skills/INDEX.md（派生物，可整体重建）。
//
// 硬边界：
//   - 绝不写回 .wiki/claims、ontology.yaml、entities.jsonl 等真相；本模块唯一写点是 wiki/skills/。
//   - 同输入同输出：builtAt 取包内断言的最新时间（不取构建时墙钟），所有列表显式排序。
//   - 未知项只列真实缺口（无证据断言、台账 missing/partial 覆盖、结构缺口），不虚构补全文本。
//   - 失效（claimsHash / ontologyVersion 不一致）只重建导出物，不改真相。
//
// 主题聚合口径：
//   - topics=null 自动模式：按主语实体的「直接类型」分区（每条断言恰属一个主题，不重叠）。
//   - 显式 topics：字符串先匹配本体类名（直接类型相等，不含子类），再匹配实体 id/canonical/别名。
//   - 断言数 < minClaims（默认 3）的主题不生成技能包，记入 skipped。

import fs from 'node:fs'
import path from 'node:path'
import { slugify } from './render.js'
import { pagePathForEntity } from './page-path.js'
import { claimsVersionHash } from './version-state.js'
import { contentHash } from './content-hash.js'
import { parseTime } from './time.js'
import { scanStructuralGaps } from './knowledge-health.js'
import { readLedger } from './question-ledger.js'
import { Wiki } from './lib.js'

/** 导出物格式版本（INDEX 清单与 SKILL.md frontmatter 共用）。 */
export const SKILL_SCHEMA_VERSION = 1
/** 生成器标识：INDEX 清单只认本模块产物，外来文件绝不清理。 */
export const GENERATOR = 'skill-distiller'
/** 默认生成阈值：主题至少要有这么多条 active 断言才值得蒸馏成技能。 */
export const MIN_TOPIC_CLAIMS = 3
/** active 口径与 knowledge-health 一致：asserted / contested。 */
const LIVE = new Set(['asserted', 'contested'])
/** slug 白名单：字母数字下划线中文开头，后接同类或连字符；拒绝点号/分隔符，防路径越界。 */
const SAFE_SLUG = /^[A-Za-z0-9_\u4e00-\u9fff][A-Za-z0-9_\u4e00-\u9fff-]*$/
/** 原子写临时文件序号（进程内唯一即可，内容才是确定性产物）。 */
let tmpSeq = 0

// ---------------------------------------------------------------------------
// 小工具（全部纯函数）
// ---------------------------------------------------------------------------

/** 归一化匹配键：NFKC + 小写 + 去空白（与实体解析口径一致）。 */
function normKey(s) {
  return String(s ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, '')
}

/** 证据定位：兼容新 locator 与旧 loc 契约；都没有则 null。 */
function evidenceLocator(e) {
  return e?.locator ?? e?.loc ?? null
}

/** 宾语展示：ent_ 前缀视为实体引用取 canonical，其余按字面量。与 render.js 同口径。 */
function objectLabel(claim, entities) {
  if (typeof claim.o === 'string' && claim.o.startsWith('ent_')) {
    return entities[claim.o]?.canonical ?? claim.o
  }
  return String(claim.o)
}

function subjectLabel(claim, entities) {
  return entities[claim.s]?.canonical ?? claim.s
}

/** 取一组 ISO 时间里最新的一个（保留原字符串）；无法判定返回 null。 */
function maxTime(values) {
  let best = null
  let bestMs = -Infinity
  for (const v of values ?? []) {
    const ms = parseTime(v)
    if (ms !== null && ms > bestMs) {
      best = v
      bestMs = ms
    }
  }
  return best
}

/** 包内断言的最新知识时间（asserted/last_verified/retired），作为确定性 builtAt。 */
function latestClaimTime(claims) {
  const values = []
  for (const c of claims ?? []) {
    values.push(c.t?.asserted_at, c.t?.last_verified_at, c.t?.retired_at)
  }
  return maxTime(values)
}

/** 源版本清单：按 (src, hash, version_hash) 去重后排序。 */
function sourceVersions(claims) {
  const map = new Map()
  for (const c of claims ?? []) {
    for (const e of c.ev ?? []) {
      if (!e?.src) continue
      const key = `${e.src}|${e.hash ?? ''}|${e.version_hash ?? ''}`
      if (!map.has(key)) map.set(key, { src: e.src, hash: e.hash ?? null, version_hash: e.version_hash ?? null })
    }
  }
  return [...map.values()].sort((a, b) =>
    a.src.localeCompare(b.src)
    || String(a.hash).localeCompare(String(b.hash))
    || String(a.version_hash).localeCompare(String(b.version_hash)))
}

/** 谓词使用计数（按谓词名排序），供研究步骤沿链阅读。 */
function predicateCounts(claims) {
  const map = new Map()
  for (const c of claims ?? []) map.set(c.p, (map.get(c.p) ?? 0) + 1)
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([p, count]) => ({ p, count }))
}

const byClaimId = (a, b) => String(a.id).localeCompare(String(b.id))

/** 主题描述子（可序列化进 INDEX，供 readSkillIndex 重算当前 claimsHash）。 */
function topicDescriptor(topic) {
  const d = { name: topic.name, kind: topic.kind === 'entity' ? 'entity' : 'class' }
  if (d.kind === 'class') d.className = topic.className ?? topic.name
  else d.entityId = topic.entityId ?? null
  return d
}

/** 按主题选断言（active 过滤 + 按 id 排序）。类主题=主语直接类型相等；实体主题=主/宾语命中。 */
export function claimsForTopic(topic, claims, entities) {
  const live = (claims ?? []).filter((c) => LIVE.has(c.status))
  if (topic?.kind === 'entity') {
    return live.filter((c) => c.s === topic.entityId || c.o === topic.entityId).sort(byClaimId)
  }
  const cls = topic?.className
  return live.filter((c) => entities?.[c.s]?.type === cls).sort(byClaimId)
}

/** 主题涉及的实体（排序去重）：类主题=该类全部未退休实体+断言宾语；实体主题=自身+邻居。 */
function topicScopeEntities(topic, claims, entities) {
  const ids = new Set()
  if (topic.kind === 'entity' && topic.entityId) {
    ids.add(topic.entityId)
    for (const c of claims) {
      if (c.s === topic.entityId && typeof c.o === 'string' && c.o.startsWith('ent_')) ids.add(c.o)
      if (c.o === topic.entityId) ids.add(c.s)
    }
  } else {
    for (const e of Object.values(entities)) {
      if (e.type === topic.className && !e.retired) ids.add(e.id)
    }
    for (const c of claims) {
      if (typeof c.o === 'string' && c.o.startsWith('ent_')) ids.add(c.o)
    }
  }
  return [...ids]
    .map((id) => entities[id])
    .filter(Boolean)
    .sort((a, b) => String(a.id).localeCompare(String(b.id)))
}

/** 显式主题名 → 主题描述子：先本体类（规范名），后实体（id/canonical/别名）；找不到 null。 */
function resolveTopic(name, entities, ontology) {
  const key = normKey(name)
  for (const cls of Object.keys(ontology.classes ?? {})) {
    if (normKey(cls) === key) return { kind: 'class', name: cls, className: cls }
  }
  for (const e of Object.values(entities)) {
    if (e.retired) continue
    if (e.id === name || normKey(e.canonical) === key || (e.aliases ?? []).some((a) => normKey(a) === key)) {
      return { kind: 'entity', name: e.canonical, entityId: e.id }
    }
  }
  return null
}

/** 台账里与主题相关的真实缺口问题：覆盖命中本主题断言，或未覆盖要求文本命中主题实体名。 */
function relevantQuestions(topicClaims, scopeEntities, entities, ledger) {
  const claimIds = new Set(topicClaims.map((c) => c.id))
  const names = []
  for (const e of scopeEntities) {
    names.push(e.canonical, ...(e.aliases ?? []))
  }
  const normNames = [...new Set(names.map(normKey).filter((n) => n.length >= 2))]
  return (ledger.questions ?? []).filter((q) => {
    const cov = q.coverage ?? []
    if (cov.some((c) => (c.claimIds ?? []).some((id) => claimIds.has(id)))) return true
    return cov.some((c) => c.status !== 'covered' && normNames.some((n) => normKey(c.text).includes(n)))
  })
}

/** 主题相关结构缺口：refs 命中本主题断言或范围实体。无证据断言在未知项单列，这里去重。 */
function relevantStructuralGaps(topicClaims, scopeEntities, structural) {
  const claimIds = new Set(topicClaims.map((c) => c.id))
  const entityIds = new Set(scopeEntities.map((e) => e.id))
  return (structural ?? []).filter((g) =>
    g.kind !== 'claim_without_evidence'
    && (g.refs ?? []).some((r) => claimIds.has(r) || entityIds.has(r)))
}

/** 问题的未覆盖要求（missing/partial），保持台账原顺序。 */
function nonCoveredRequirements(question) {
  return (question.coverage ?? []).filter((c) => c.status !== 'covered')
}

// ---------------------------------------------------------------------------
// 纯函数：构建单个技能包
// ---------------------------------------------------------------------------

/**
 * 把一个主题的断言蒸馏成技能包（纯函数：不读盘、不写盘、不取墙钟）。
 * @param topic    { name, kind: 'class'|'entity', className?, entityId? }
 * @param claims   该主题的断言数组（内部再过滤 active 并按 id 排序）
 * @param entities 实体表 { id: entity }
 * @param ontology 本体对象（读 version/classes，不校验）
 * @param gaps     { structural: 结构缺口[], questions: 台账问题[] }（真实缺口，缺省为空）
 * @param opts     { slug? } 可选 slug 覆盖（distillSkills 处理撞名时用）
 * @returns {{ slug: string, markdown: string, meta: object }}
 */
export function buildSkillPackage(topic, claims, entities, ontology, gaps = {}, opts = {}) {
  if (!topic || typeof topic.name !== 'string' || !topic.name) throw new Error('topic.name 必填')
  const ents = entities ?? {}
  const ont = ontology ?? { classes: {}, properties: {} }
  const live = (claims ?? []).filter((c) => LIVE.has(c.status)).sort(byClaimId)
  const scopeEntities = topicScopeEntities(topic, live, ents)
  const noEvidence = live.filter((c) => !(c.ev ?? []).length)
  const contested = live.filter((c) => c.status === 'contested')
  const beliefs = live.filter((c) => c.modality === 'belief')
  const sources = sourceVersions(live)
  const preds = predicateCounts(live)
  const structural = (gaps.structural ?? []).filter((g) => g.kind !== 'claim_without_evidence')
  const questions = gaps.questions ?? []
  const gapCount = noEvidence.length + structural.length
    + questions.reduce((n, q) => n + nonCoveredRequirements(q).length, 0)

  let slug = typeof opts.slug === 'string' && opts.slug ? opts.slug : slugify(topic.name)
  if (!slug) slug = `topic-${contentHash(topic.name).slice(0, 8)}`

  const meta = {
    generator: GENERATOR,
    schemaVersion: SKILL_SCHEMA_VERSION,
    slug,
    topic: topicDescriptor(topic),
    ontologyVersion: ont.version ?? null,
    claimsHash: claimsVersionHash(live),
    // 确定性 builtAt：包内断言最新时间，同输入必同输出。
    builtAt: latestClaimTime(live),
    claimCount: live.length,
    entityIds: scopeEntities.map((e) => e.id),
    sources,
    gapCount,
  }
  const markdown = renderSkillMarkdown({
    topic, ont, ents, live, scopeEntities, noEvidence, contested, beliefs, sources, preds, structural, questions, meta,
  })
  return { slug, markdown, meta }
}

/** 五要素 + 版本标注的确定性模板。所有插值都来自真实库内数据，不生成补全知识。 */
function renderSkillMarkdown(d) {
  const { topic, ont, ents, live, scopeEntities, noEvidence, contested, beliefs, sources, preds, structural, questions, meta } = d
  const classDef = topic.kind === 'class' ? ont.classes?.[topic.className] : null
  const description = `从 LLM Wiki 确定性蒸馏的「${topic.name}」研究技能：覆盖 ${live.length} 条 active 断言、${scopeEntities.length} 个实体；仅依据库内证据回答该主题问题。`
  const lines = []

  // frontmatter：机器可读的版本标注（与 render.js 页面风格一致）。
  lines.push('---')
  lines.push('type: research-skill')
  lines.push(`name: wiki-research-${meta.slug}`)
  lines.push(`description: ${JSON.stringify(description)}`)
  lines.push(`topic: ${JSON.stringify(topic.name)}`)
  lines.push(`kind: ${meta.topic.kind}`)
  lines.push(`slug: ${meta.slug}`)
  lines.push(`ontology_version: ${meta.ontologyVersion ?? 'null'}`)
  lines.push(`claims_hash: ${JSON.stringify(meta.claimsHash)}`)
  lines.push(`built_at: ${meta.builtAt ? JSON.stringify(meta.builtAt) : 'null'}`)
  lines.push(`claim_count: ${meta.claimCount}`)
  lines.push(`generator: ${GENERATOR}`)
  lines.push(`schema_version: ${SKILL_SCHEMA_VERSION}`)
  lines.push('---')
  lines.push('')
  lines.push(`# 研究技能：${topic.name}`)
  lines.push('')
  lines.push('> 派生导出物（wiki/ 层，可整体重建）：由 skill-distiller 零 LLM 确定性蒸馏。真相在 .wiki/claims/ 与 .wiki/ontology.yaml；本文件不是真相，失效时重建导出物，勿手工编辑。')
  lines.push('')

  // 要素一：适用范围
  lines.push('## 适用范围')
  lines.push('')
  lines.push(`- 主题：${topic.name}（${topic.kind === 'class' ? `本体类 ${meta.topic.className}` : `实体 ${meta.topic.entityId}`}）`)
  if (topic.kind === 'class') {
    const parent = classDef?.parent ?? '无'
    const disjoint = (classDef?.disjoint_with ?? []).join('、') || '无'
    lines.push(`- 类定义：parent=${parent}；disjoint_with=${disjoint}（来自本体 v${meta.ontologyVersion ?? '?'}）`)
  }
  lines.push(`- 覆盖断言：${live.length} 条 active（asserted/contested），其中 contested ${contested.length} 条、belief（个人感悟）${beliefs.length} 条。`)
  lines.push(`- 覆盖实体（${scopeEntities.length} 个）：`)
  for (const e of scopeEntities) {
    lines.push(`  - ${e.canonical}（${e.id}，${e.type}）`)
  }
  if (!scopeEntities.length) lines.push('  - （无）')
  lines.push('- 边界：只覆盖上述断言承载的库内知识；未入库材料与库外常识不在范围内；belief 断言是个人感悟，不得当作事实引用。')
  lines.push('')

  // 要素二：研究步骤（程序性模板，插值全部来自真实数据）
  lines.push('## 研究步骤')
  lines.push('')
  const pageList = scopeEntities.map((e) => `${e.canonical} → ${pagePathForEntity(e)}`).join('；')
  lines.push(`1. 定位实体页：${pageList || '（本主题暂无实体页）'}。缺页的实体见「未知项」，先重建渲染再阅读。`)
  const predList = preds.map((x) => `${x.p}（${x.count} 条）`).join('、')
  lines.push(`2. 沿谓词读断言：本包使用谓词 ${predList || '（无）'}；用快查按实体/谓词检索，再按 claim id 读页面锚点内的断言原文。`)
  lines.push('3. 核对证据：任何结论必须引用「证据约束」清单中的 claim id，并打开 ev.src 按 locator 核对原文；只引短句，不复制全文。')
  if (contested.length) {
    lines.push(`4. 处理争议：contested 断言 ${contested.map((c) => c.id).join('、')} 先提交人工审阅，不得自行裁决。`)
  } else {
    lines.push('4. 处理争议：当前没有 contested 断言；若检索中发现同主语同谓词不同宾语，先查冲突审阅队列再继续。')
  }
  lines.push('5. 补缺口：按「未知项」逐条登记研究问题（question-ledger）并摄入新材料；库内没有的内容一律声明未知，禁止凭空补全。')
  lines.push('')

  // 要素三：证据约束（引用 src+locator+hash，不复制源文全文）
  lines.push('## 证据约束')
  lines.push('')
  lines.push('- 引用格式：claim id + ev.src + locator；核对原文后只引短句，不复制源文件全文。')
  lines.push('- 无证据断言不得作为结论依据（见「未知项」）。')
  lines.push('- modality=belief 的断言引用时必须标注「个人感悟」。')
  lines.push('- 证据清单（断言 → src · locator · hash）：')
  for (const c of live) {
    const belief = c.modality === 'belief' ? '，个人感悟' : ''
    lines.push(`  - \`${c.id}\`：${subjectLabel(c, ents)} **${c.p}** ${objectLabel(c, ents)}（conf ${c.conf}，${c.status}${belief}）`)
    for (const e of c.ev ?? []) {
      lines.push(`    - ${e.src} · ${evidenceLocator(e) ?? '未标注定位'} · hash:${e.hash}`)
    }
    if (!(c.ev ?? []).length) lines.push('    - （无证据 —— 见未知项）')
  }
  if (!live.length) lines.push('  - （无断言）')
  lines.push('')

  // 要素四：退出条件
  lines.push('## 退出条件')
  lines.push('')
  lines.push('- 目标问题的原子要求全部 covered（question-ledger 判定）→ 可以给出结论。')
  lines.push('- 遇到 missing / partial 覆盖 → 停止外推，登记研究任务并摄入材料后再继续。')
  lines.push('- 本包 claimsHash 与库内当前值不一致（stale）→ 先重建导出物再使用；本文件可整体重建，不要手工修补。')
  lines.push('- contested 冲突未决 → 相关结论暂停，提交人工审阅。')
  lines.push('- 问题超出「适用范围」→ 换用其他技能包或明确声明未知，不猜测。')
  lines.push('')

  // 要素五：未知项（只列真实缺口）
  lines.push('## 未知项')
  lines.push('')
  lines.push('> 只列库内真实缺口（无证据断言 / 台账 missing、partial 覆盖 / 结构缺口），不虚构任何补全内容。')
  lines.push('')
  const totalGaps = noEvidence.length + structural.length + questions.reduce((n, q) => n + nonCoveredRequirements(q).length, 0)
  if (!totalGaps) {
    lines.push('当前未登记缺口。')
    lines.push('')
  }
  lines.push(`### 无证据断言（${noEvidence.length}）`)
  lines.push('')
  if (noEvidence.length) {
    for (const c of noEvidence) {
      lines.push(`- \`${c.id}\`：缺少 ev 证据链，不得作为结论依据`)
    }
  } else lines.push('- （无）')
  lines.push('')
  lines.push(`### 台账覆盖缺口（${questions.length} 个问题）`)
  lines.push('')
  if (questions.length) {
    for (const q of questions) {
      lines.push(`- 问题 \`${q.id}\`「${q.text}」：`)
      for (const cov of nonCoveredRequirements(q)) {
        const why = cov.status === 'missing' ? '库内无覆盖断言' : '弱相关或缺证据'
        lines.push(`  - 「${cov.text}」— ${cov.status}（${why}）`)
      }
    }
  } else lines.push('- （无）')
  lines.push('')
  lines.push(`### 结构缺口（${structural.length}）`)
  lines.push('')
  if (structural.length) {
    for (const g of structural) {
      lines.push(`- [${g.severity}] ${g.title} —— ${g.why}（refs: ${(g.refs ?? []).join('、') || '无'}）`)
    }
  } else lines.push('- （无）')
  lines.push('')

  // 版本标注（供失效判断与溯源）
  lines.push('## 版本标注')
  lines.push('')
  lines.push(`- ontologyVersion: ${meta.ontologyVersion ?? 'null'}`)
  lines.push(`- claimsHash: ${meta.claimsHash}`)
  lines.push(`- builtAt: ${meta.builtAt ?? 'null'}（取包内断言最新时间，确定性，不取构建时墙钟）`)
  lines.push(`- 源版本（${sources.length} 个 src/hash 组合）：`)
  for (const s of sources) {
    const vh = s.version_hash ? ` · version_hash:${s.version_hash}` : ''
    lines.push(`  - ${s.src} — hash:${s.hash ?? '无'}${vh}`)
  }
  if (!sources.length) lines.push('  - （无）')
  lines.push('')
  return lines.join('\n')
}

// ---------------------------------------------------------------------------
// 蒸馏入口
// ---------------------------------------------------------------------------

/**
 * 按主题/本体类聚合 active 断言，为断言充足的主题生成技能包（只读，不写盘）。
 * @param wiki Wiki 实例
 * @param opts { topics=null: 字符串数组（类名或实体名）；minClaims=3: 生成阈值 }
 * @returns {Promise<{ packages: Array<{slug,markdown,meta}>, skipped: Array<{topic,reason,claimCount?}>, ontologyVersion, claimsHash }>}
 *          claimsHash 为全库 active 断言的快照哈希（信息性）；包级 claimsHash 见各 meta。
 */
export async function distillSkills(wiki, { topics = null, minClaims = MIN_TOPIC_CLAIMS } = {}) {
  const ont = wiki.readOntology()
  if (!ont) throw new Error('库未初始化：缺少 ontology.yaml')
  if (!Number.isInteger(minClaims) || minClaims < 1) throw new Error('minClaims 必须是 ≥1 的整数')
  const active = (await wiki.allClaims()).filter((c) => LIVE.has(c.status))
  const entities = wiki.entities()
  const structural = (await scanStructuralGaps(wiki)).gaps
  const ledger = readLedger(wiki.vaultRoot)

  const skipped = []
  const resolved = []
  if (topics == null) {
    // 自动模式：按主语直接类型分区（不重叠），类型名排序保证确定性。
    const byType = new Map()
    for (const c of active) {
      const t = entities[c.s]?.type
      if (!t) continue
      if (!byType.has(t)) byType.set(t, [])
      byType.get(t).push(c)
    }
    for (const t of [...byType.keys()].sort()) {
      resolved.push({ kind: 'class', name: t, className: t })
    }
  } else {
    const list = Array.isArray(topics) ? topics : [topics]
    const seen = new Set()
    for (const raw of list) {
      if (typeof raw !== 'string' || !raw.trim()) {
        skipped.push({ topic: String(raw), reason: '主题必须是非空字符串' })
        continue
      }
      const t = resolveTopic(raw.trim(), entities, ont)
      if (!t) {
        skipped.push({ topic: raw, reason: '未找到匹配的本体类或实体' })
        continue
      }
      const key = t.kind === 'class' ? `class:${t.className}` : `entity:${t.entityId}`
      if (seen.has(key)) continue
      seen.add(key)
      resolved.push(t)
    }
  }

  const packages = []
  const usedSlugs = new Set()
  for (const topic of resolved) {
    const tc = claimsForTopic(topic, active, entities)
    if (tc.length < minClaims) {
      skipped.push({ topic: topic.name, reason: `断言不足（${tc.length} < ${minClaims}）`, claimCount: tc.length })
      continue
    }
    const scopeEntities = topicScopeEntities(topic, tc, entities)
    const gaps = {
      structural: relevantStructuralGaps(tc, scopeEntities, structural),
      questions: relevantQuestions(tc, scopeEntities, entities, ledger),
    }
    let pkg = buildSkillPackage(topic, tc, entities, ont, gaps)
    // slug 撞名：确定性追加 -2/-3 后缀（主题顺序已固定）。
    if (usedSlugs.has(pkg.slug)) {
      let n = 2
      while (usedSlugs.has(`${pkg.slug}-${n}`)) n++
      pkg = buildSkillPackage(topic, tc, entities, ont, gaps, { slug: `${pkg.slug}-${n}` })
    }
    usedSlugs.add(pkg.slug)
    packages.push(pkg)
  }
  packages.sort((a, b) => a.slug.localeCompare(b.slug))
  return { packages, skipped, ontologyVersion: ont.version ?? null, claimsHash: claimsVersionHash(active) }
}

// ---------------------------------------------------------------------------
// 导出落盘（唯一写点：wiki/skills/）
// ---------------------------------------------------------------------------

function skillsDir(vaultRoot) {
  return path.join(vaultRoot, 'wiki', 'skills')
}

function indexFile(vaultRoot) {
  return path.join(skillsDir(vaultRoot), 'INDEX.md')
}

/** 路径 containment 断言：目标必须落在 skills 目录内，防清单被篡改后越界删除。 */
function assertInside(dir, target) {
  const a = path.resolve(dir)
  const b = path.resolve(target)
  if (b !== a && !b.startsWith(a + path.sep)) throw new Error(`路径越界：${target}`)
}

/** 原子写：同目录临时文件 + rename，避免半截文件被当成有效导出。 */
function atomicWrite(file, text) {
  const tmp = `${file}.tmp-${process.pid}-${++tmpSeq}`
  try {
    fs.writeFileSync(tmp, text, 'utf8')
    fs.renameSync(tmp, file)
  } catch (err) {
    try { fs.unlinkSync(tmp) } catch { /* 临时文件可能尚未创建 */ }
    throw err
  }
}

/** 读 INDEX.md 内嵌 json 清单；非本模块产物（generator 不符/不可解析）一律视为无清单。 */
function readManifest(vaultRoot) {
  const p = indexFile(vaultRoot)
  if (!fs.existsSync(p)) return null
  try {
    const text = fs.readFileSync(p, 'utf8')
    const m = text.match(/```json\r?\n([\s\S]*?)\r?\n```/)
    if (!m) return null
    const j = JSON.parse(m[1])
    if (j?.generator !== GENERATOR || !Array.isArray(j?.packages)) return null
    return j
  } catch {
    return null
  }
}

/** INDEX.md：人类可读目录 + 机器可读 json 清单（readSkillIndex 解析后者）。 */
function renderIndex(manifest) {
  const lines = [
    '# 研究技能导出目录',
    '',
    '> 由 skill-distiller 生成的派生导出物清单（可整体重建）。重建时按本清单清理过期技能包；真相在 .wiki/，不在本目录。',
    '',
    `共 ${manifest.packages.length} 个技能包。`,
    '',
  ]
  if (manifest.packages.length) {
    lines.push('| 技能 | 主题 | 断言数 | ontologyVersion | claimsHash（短） | builtAt |')
    lines.push('| --- | --- | --- | --- | --- | --- |')
    for (const p of manifest.packages) {
      const hash = String(p.claimsHash ?? '')
      const shortHash = hash ? `${hash.slice(0, 23)}…` : ''
      const topicName = String(p.topic?.name ?? p.slug).replace(/\|/g, '\\|')
      lines.push(`| [${p.slug}](${p.slug}/SKILL.md) | ${topicName} | ${p.claimCount ?? ''} | ${p.ontologyVersion ?? ''} | ${shortHash} | ${p.builtAt ?? ''} |`)
    }
    lines.push('')
  }
  lines.push('```json')
  lines.push(JSON.stringify(manifest, null, 2))
  lines.push('```')
  lines.push('')
  return lines.join('\n')
}

/**
 * 原子写技能包导出：wiki/skills/<slug>/SKILL.md + wiki/skills/INDEX.md。
 * 重建时按「旧 INDEX 清单」清理过期导出：只删清单内 slug 目录中的 SKILL.md（及本模块
 * 原子写残留的 SKILL.md.tmp-*），目录空了才 rmdir；绝不碰 wiki/skills/ 之外的任何路径，
 * 也不删清单之外的文件。
 * @param vaultRoot 库根
 * @param packages  distillSkills 产出的技能包数组（可为空数组=清空本模块导出）
 * @returns {{ dir, index, written: string[], removed: string[] }}
 */
export function writeSkillExports(vaultRoot, packages) {
  if (!Array.isArray(packages)) throw new Error('packages 必须是数组')
  const dir = skillsDir(vaultRoot)
  const seen = new Set()
  for (const pkg of packages) {
    if (!pkg || typeof pkg.slug !== 'string' || !SAFE_SLUG.test(pkg.slug)) {
      throw new Error(`非法 slug（只允许字母数字下划线中文与连字符）：${pkg?.slug}`)
    }
    if (typeof pkg.markdown !== 'string' || !pkg.meta || typeof pkg.meta !== 'object') {
      throw new Error(`技能包必须含 markdown 与 meta：${pkg.slug}`)
    }
    if (seen.has(pkg.slug)) throw new Error(`slug 重复：${pkg.slug}`)
    seen.add(pkg.slug)
  }

  const old = readManifest(vaultRoot)
  fs.mkdirSync(dir, { recursive: true })

  // 先写新包，再写 INDEX（清单是所有权凭证），最后按旧清单清理过期产物。
  const written = []
  for (const pkg of [...packages].sort((a, b) => a.slug.localeCompare(b.slug))) {
    const sub = path.join(dir, pkg.slug)
    assertInside(dir, sub)
    fs.mkdirSync(sub, { recursive: true })
    atomicWrite(path.join(sub, 'SKILL.md'), pkg.markdown)
    written.push(`wiki/skills/${pkg.slug}/SKILL.md`)
  }
  const manifest = {
    generator: GENERATOR,
    schemaVersion: SKILL_SCHEMA_VERSION,
    builtAt: maxTime(packages.map((p) => p.meta.builtAt)),
    ontologyVersion: packages[0]?.meta.ontologyVersion ?? null,
    packages: packages.map((pkg) => ({
      slug: pkg.slug,
      topic: pkg.meta.topic ?? { name: pkg.slug, kind: 'class' },
      claimCount: pkg.meta.claimCount ?? null,
      ontologyVersion: pkg.meta.ontologyVersion ?? null,
      claimsHash: pkg.meta.claimsHash ?? null,
      builtAt: pkg.meta.builtAt ?? null,
      sources: pkg.meta.sources ?? [],
      path: `wiki/skills/${pkg.slug}/SKILL.md`,
    })).sort((a, b) => a.slug.localeCompare(b.slug)),
  }
  atomicWrite(indexFile(vaultRoot), renderIndex(manifest))

  const removed = []
  for (const entry of old?.packages ?? []) {
    const slug = entry?.slug
    if (typeof slug !== 'string' || !SAFE_SLUG.test(slug) || seen.has(slug)) continue
    const sub = path.join(dir, slug)
    assertInside(dir, sub)
    if (!fs.existsSync(sub)) continue
    const skillFile = path.join(sub, 'SKILL.md')
    if (fs.existsSync(skillFile)) fs.unlinkSync(skillFile)
    // 只清理本模块原子写命名模式的残留临时文件，不误删目录里的外来文件。
    for (const name of fs.readdirSync(sub)) {
      if (/^SKILL\.md\.tmp-/.test(name)) fs.unlinkSync(path.join(sub, name))
    }
    // 目录里还有外来文件时保留目录（只删本模块产物）。
    if (fs.readdirSync(sub).length === 0) fs.rmdirSync(sub)
    removed.push(slug)
  }
  return { dir, index: indexFile(vaultRoot), written, removed }
}

/**
 * 读 INDEX 清单并做失效判断（只读）。
 * 对每个包按清单里的主题描述子重算当前 claimsHash：与清单不一致 → stale；
 * ontologyVersion 不一致或导出文件缺失同样标 stale。stale 只意味着「重建导出物」。
 * @returns {Promise<{ exists, packages: Array<清单条目 & { stale, staleReasons, currentClaimsHash }>, current?: { claimsHash, ontologyVersion }, ... }>}
 */
export async function readSkillIndex(vaultRoot) {
  const manifest = readManifest(vaultRoot)
  if (!manifest) return { exists: false, packages: [] }
  const wiki = new Wiki(vaultRoot)
  const ont = wiki.readOntology()
  const active = (await wiki.allClaims()).filter((c) => LIVE.has(c.status))
  const entities = wiki.entities()
  const currentOntologyVersion = ont?.version ?? null
  const dir = skillsDir(vaultRoot)

  const packages = manifest.packages.map((entry) => {
    const tc = claimsForTopic(entry.topic ?? {}, active, entities)
    const currentClaimsHash = claimsVersionHash(tc)
    const staleReasons = []
    if ((entry.claimsHash ?? null) !== currentClaimsHash) staleReasons.push('claimsHash 不一致')
    if ((entry.ontologyVersion ?? null) !== currentOntologyVersion) staleReasons.push('ontologyVersion 不一致')
    // 清单路径只认 wiki/skills/ 内的相对路径，防越界读取。
    const rel = String(entry.path ?? `wiki/skills/${entry.slug}/SKILL.md`).replace(/\\/g, '/')
    let fileMissing = true
    if (rel.startsWith('wiki/skills/') && SAFE_SLUG.test(String(entry.slug ?? ''))) {
      const file = path.join(vaultRoot, rel)
      try {
        assertInside(dir, file)
        fileMissing = !fs.existsSync(file)
      } catch { /* 越界路径按缺失处理 */ }
    }
    if (fileMissing) staleReasons.push('导出文件缺失')
    return { ...entry, stale: staleReasons.length > 0, staleReasons, currentClaimsHash }
  })

  return {
    exists: true,
    generator: manifest.generator,
    schemaVersion: manifest.schemaVersion ?? null,
    builtAt: manifest.builtAt ?? null,
    ontologyVersion: manifest.ontologyVersion ?? null,
    packages,
    current: { claimsHash: claimsVersionHash(active), ontologyVersion: currentOntologyVersion },
  }
}
