// wiki/ 页面渲染：把断言集渲染成 Markdown，带 claim 锚点。
// 锚点格式与回填规则见定稿 §4.5。

import fs from 'node:fs'
import path from 'node:path'
import { vaultPaths } from './store.js'
import { deriveVisibility, normalizeClaimTime, parseTime } from './time.js'

export function claimAnchorOpen(id) {
  return `<!-- claim:${id} -->`
}
export function claimAnchorClose(id) {
  return `<!-- /claim:${id} -->`
}

function shortTime(value) {
  return typeof value === 'string' ? value.slice(0, 10) : ''
}

/** 把单条断言渲染成 markdown 列表项（不含证据细节，证据放 frontmatter）。 */
export function renderClaimLine(claim, entities, { history = false } = {}) {
  const normalized = normalizeClaimTime(claim)
  const subj = entities[claim.s]?.canonical ?? claim.s
  let obj
  if (typeof claim.o === 'string' && claim.o.startsWith('ent_')) {
    obj = entities[claim.o]?.canonical ?? claim.o
  } else {
    obj = String(claim.o)
  }
  const timeParts = []
  const valid = formatTime(normalized.t)
  if (valid) timeParts.push(valid)
  if (history) {
    if (normalized.t.asserted_at) timeParts.push(`记录 ${shortTime(normalized.t.asserted_at)}`)
    if (normalized.t.retired_at) timeParts.push(`退休 ${shortTime(normalized.t.retired_at)}`)
    if (normalized.t.last_verified_at
      && normalized.t.last_verified_at !== normalized.t.asserted_at) {
      timeParts.push(`复验 ${shortTime(normalized.t.last_verified_at)}`)
    }
  }
  const status = claim.status !== 'asserted' ? ` · _${claim.status}_` : ''
  const derived = claim.derived ? ' · ⟁' : ''
  const classification = history
    ? ` · ${normalized.source_class} · ${normalized.modality}`
    : ''
  const timeStr = timeParts.length ? `（${timeParts.join('；')}）` : ''
  return `- ${subj} **${claim.p}** ${obj}${timeStr}${status}${derived}${classification}`
}

function formatTime(t) {
  if (!t) return ''
  const from = t.valid_from ?? t.effective_from
  const to = t.valid_to ?? t.effective_to
  if (from && to) return `生效 ${from.slice(0, 10)} 至 ${to.slice(0, 10)}`
  if (from) return `自 ${from.slice(0, 10)}`
  if (to) return `至 ${to.slice(0, 10)}`
  return ''
}

/** 知识变更时间只取断言自身字段，不能把本次渲染时间混进去。 */
function latestKnowledgeUpdate(claims) {
  let latest = null
  let latestMs = -Infinity
  for (const claim of claims) {
    const t = normalizeClaimTime(claim).t
    for (const value of [t.asserted_at, t.retired_at, t.last_verified_at]) {
      const ms = parseTime(value)
      if (ms !== null && ms > latestMs) {
        latest = value
        latestMs = ms
      }
    }
  }
  return latest
}

function renderAnchoredClaim(lines, claim, entities, options) {
  lines.push(claimAnchorOpen(claim.id))
  lines.push(renderClaimLine(claim, entities, options))
  lines.push(claimAnchorClose(claim.id))
  lines.push('')
}

/** 按主语实体聚合渲染一页（entities/<slug>.md）。 */
export function renderEntityPage(entity, claims, entities, options = {}) {
  const related = claims.filter((c) => c.s === entity.id || c.o === entity.id)
  const current = related.filter((c) => deriveVisibility(c) === 'current')
  const history = related.filter((c) => deriveVisibility(c) === 'history')
  // archived 默认不进入页面；调用方做专项回填时可显式 includeArchived。
  if (options.includeArchived) {
    history.push(...related.filter((c) => deriveVisibility(c) === 'archived'))
  }
  const outgoing = current.filter((c) => c.s === entity.id)
  const incoming = current.filter((c) => c.o === entity.id)

  const created = entity.created ?? entity.updated ?? ''
  const updated = latestKnowledgeUpdate(related) ?? entity.updated ?? created
  const now = options.now === undefined ? new Date() : new Date(options.now)
  const renderedAt = now.toISOString()
  const fm = [
    '---',
    `type: ${entity.type.toLowerCase()}`,
    `title: ${JSON.stringify(entity.canonical)}`,
    `tags: [${(entity.tags ?? []).join(', ')}]`,
    `related: [${(entity.aliases ?? []).map((a) => JSON.stringify(a)).join(', ')}]`,
    `created: ${created}`,
    `updated: ${shortTime(updated)}`,
    `rendered_at: ${renderedAt}`,
    '---',
  ].join('\n')

  const lines = [fm, '', `# ${entity.canonical}`, '']
  if (entity.archived === true) {
    lines.push('> 该实体已归档（无 active 断言且无活入链）；页面保留可重建，恢复请在压缩管理中处理。')
    lines.push('')
  }
  if (entity.disambig?.length) {
    lines.push(`> 消歧：本页专指 ${entity.canonical}（${entity.type}）。同名异义见：${entity.disambig.join('、')}。`)
    lines.push('')
  }
  if (Array.isArray(entity.senses) && entity.senses.length) {
    lines.push('## 义项（一词多义消歧）')
    for (const s of entity.senses) {
      const label = typeof s === 'string' ? s : (s.label ?? s.id ?? '')
      const gloss = typeof s === 'object' && s.gloss ? `：${s.gloss}` : ''
      lines.push(`- **${label}**${gloss}`)
    }
    lines.push('')
    lines.push('> 引用本实体时请带义项限定（如「' + entity.canonical + '（' + (typeof entity.senses[0] === 'string' ? entity.senses[0] : entity.senses[0]?.label ?? '') + '）」），避免词语混用。')
    lines.push('')
  }
  if (entity.summary) {
    lines.push(entity.summary)
    lines.push('')
  }

  if (outgoing.length) {
    lines.push('## 断言')
    lines.push('')
    for (const c of outgoing) renderAnchoredClaim(lines, c, entities)
  }
  if (incoming.length) {
    lines.push('## 被引用')
    lines.push('')
    for (const c of incoming) renderAnchoredClaim(lines, c, entities)
  }
  if (history.length) {
    lines.push('## 历史与变更')
    lines.push('')
    lines.push('<details>')
    lines.push(`<summary>展开历史与变更（${history.length} 条）</summary>`)
    lines.push('')
    for (const c of history) renderAnchoredClaim(lines, c, entities, { history: true })
    lines.push('</details>')
    lines.push('')
  }
  if (!related.length) {
    lines.push('_（暂无断言）_')
    lines.push('')
  }
  return lines.join('\n')
}

/** 把实体页写入 vault（路径由 type 决定）。 */
export function writeEntityPage(vaultRoot, entity, claims, entities, options = {}) {
  const P = vaultPaths(vaultRoot)
  const subdir = subdirFor(entity.type)
  const slug = slugify(entity.canonical)
  const file = path.join(P.wiki, subdir, `${slug}.md`)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const body = renderEntityPage(entity, claims, entities, options)
  fs.writeFileSync(file, body, 'utf8')
  return file
}

function subdirFor(type) {
  const t = (type || '').toLowerCase()
  if (t === 'concept' || t === 'theory') return 'concepts'
  return 'entities'
}

export function slugify(s) {
  return String(s)
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/[^\w一-鿿\-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
}

/** 重建 wiki/index.md。
 *  默认生成紧凑导航（约 60 行）：只给类别计数与每类代表页，避免整库目录塞进上下文。
 *  完整目录另写 wiki/index.full.md，供人手动展开，不参与 Agent 注入。
 */
export function writeIndex(vaultRoot, entities) {
  const P = vaultPaths(vaultRoot)
  const byType = new Map()
  for (const e of Object.values(entities)) {
    // P3 归档：archived 实体不进 index.md / index.full.md。
    if (e.archived === true) continue
    const t = (e.type || 'unknown').toLowerCase()
    if (!byType.has(t)) byType.set(t, [])
    byType.get(t).push(e)
  }
  const types = [...byType.keys()].sort()
  const compact = ['# Wiki Index', '', '> 紧凑索引：只列类别计数与代表页；完整目录见 [[index.full]]。', '']
  const full = ['# Wiki Full Index', '', '> 完整目录，供人工查阅；Agent 默认不读取此文件。', '']
  for (const t of types) {
    const list = byType.get(t).sort((a, b) => a.canonical.localeCompare(b.canonical))
    compact.push(`## ${t} (${list.length})`)
    compact.push('')
    const reps = [...list].sort((a, b) => (b.degree ?? 0) - (a.degree ?? 0)).slice(0, 6)
    for (const e of reps) {
      const dir = subdirFor(e.type)
      compact.push(`- [[${dir}/${slugify(e.canonical)}|${e.canonical}]]`)
    }
    if (list.length > reps.length) compact.push(`- … 其余 ${list.length - reps.length} 页`)
    compact.push('')
    full.push(`## ${t} (${list.length})`)
    full.push('')
    for (const e of list) {
      const dir = subdirFor(e.type)
      full.push(`- [[${dir}/${slugify(e.canonical)}|${e.canonical}]] — ${e.type}`)
    }
    full.push('')
  }
  fs.mkdirSync(P.wiki, { recursive: true })
  fs.writeFileSync(path.join(P.wiki, 'index.md'), compact.join('\n'), 'utf8')
  fs.writeFileSync(path.join(P.wiki, 'index.full.md'), full.join('\n'), 'utf8')
}
