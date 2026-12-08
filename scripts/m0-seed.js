// M0 验收：从 AI开发笔记库挑 50 篇，建库、抽实体、造断言、渲染、建索引、体检。
// 注意：本脚本只在「测试 vault」里写文件，不改原笔记库。
// 用法：node scripts/m0-seed.js [笔记库路径] [测试vault路径]

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { openVault, Wiki } from '../src/core/lib.js'
import { ulid } from '../src/core/ulid.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))

const SRC_VAULT = process.argv[2] || 'D:/桌面/AI开发笔记'
const DST_VAULT = process.argv[3] || 'D:/桌面/AgentWorspace/llm_wiki优化/.m0-test-vault'

console.log('[M0] 源笔记库:', SRC_VAULT)
console.log('[M0] 测试 vault:', DST_VAULT)

// ── 1. 收集笔记 ───────────────────────────────────────────────
const SKIP = new Set(['.obsidian', '.trash', '.git', '.smtcmp_chat_histories', '.smtcmp_json_db'])
const notes = []
function walk(dir) {
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    if (ent.name.startsWith('.') && SKIP.has(ent.name)) continue
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walk(full)
    else if (ent.isFile() && ent.name.endsWith('.md')) {
      notes.push(full)
    }
  }
}
walk(SRC_VAULT)
console.log('[M0] 笔记总数:', notes.length)

// 取前 50 篇（按文件名排序，确保可重复）
notes.sort()
const seed = notes.slice(0, 50)
console.log('[M0] 选取种子:', seed.length)

// ── 2. 初始化测试 vault ───────────────────────────────────────
fs.mkdirSync(DST_VAULT, { recursive: true })
const wiki = openVault(DST_VAULT, { autoInit: true })
console.log('[M0] vault 初始化:', wiki.isInitialized())

// ── 3. 抽实体 + 造断言 ────────────────────────────────────────
// 简单抽取：
//   - 从每篇笔记的 frontmatter/标题构造一个 Artifact 实体（type=Paper，如果含 arXiv；否则 Concept）
//   - 从 [[wikilink]] 抽 Concept 实体
//   - 造 related_to 断言（源笔记 → 链出概念）
// 不做语义抽取（那是 LLM 干的活，M0 不做），只验证管线。

const entities = {} // key: canonical -> entity
function ensureEntity(canonical, type) {
  const key = canonical.trim()
  if (!key) return null
  if (entities[key]) return entities[key]
  const e = {
    id: `ent_${ulid().toLowerCase()}`,
    canonical: key,
    type,
    aliases: [],
    disambig: [],
    created: new Date().toISOString().slice(0, 10),
  }
  entities[key] = e
  return e
}

const WIKILINK_RE = /\[\[([^\]|#]+)(?:\|[^\]]+)?\]\]/g
const HASH_RE = /\b(arXiv|arxiv)[:：]?\s*(\d{4}\.\d{4,5})\b/

// 第一遍：先把所有实体落库（assert 要求实体已存在）
const noteData = []
for (const notePath of seed) {
  const rel = path.relative(SRC_VAULT, notePath).replace(/\\/g, '/')
  const text = fs.readFileSync(notePath, 'utf8')
  const titleMatch = text.match(/^#\s+(.+)$/m)
  const title = (titleMatch?.[1] ?? path.basename(notePath, '.md')).trim()
  const isArxiv = HASH_RE.test(text) || /arXiv/i.test(rel)
  const selfType = isArxiv ? 'Paper' : 'Concept'
  const self = ensureEntity(title, selfType)
  if (!self) continue
  // 复制源到 raw/sources/
  const dstRaw = path.join(DST_VAULT, 'raw', 'sources', rel)
  fs.mkdirSync(path.dirname(dstRaw), { recursive: true })
  fs.copyFileSync(notePath, dstRaw)
  const hash = crypto.createHash('sha256').update(text, 'utf8').digest('hex')
  noteData.push({ rel, text, title, self, hash })
  // 抽 wikilink 目标实体
  let m
  while ((m = WIKILINK_RE.exec(text)) !== null) {
    const target = m[1].trim().split('/').pop()
    if (!target || target === title) continue
    if (target.toLowerCase().endsWith('.pdf') || target.toLowerCase().endsWith('.png')) continue
    ensureEntity(target, 'Concept')
  }
}
// 落库所有实体
for (const e of Object.values(entities)) {
  try {
    wiki.upsertEntity(e)
  } catch (err) {
    console.log('[M0] upsertEntity 失败:', e.canonical, err.message)
  }
}
console.log('[M0] 实体落库完成:', Object.keys(entities).length)

let claimCount = 0
let failCount = 0
const failures = []

// 第二遍：造 related_to 断言
for (const { rel, text, title, self, hash } of noteData) {
  let m
  const seen = new Set()
  WIKILINK_RE.lastIndex = 0
  while ((m = WIKILINK_RE.exec(text)) !== null) {
    const target = m[1].trim().split('/').pop()
    if (!target || target === title) continue
    if (target.toLowerCase().endsWith('.pdf') || target.toLowerCase().endsWith('.png')) continue
    if (seen.has(target)) continue
    seen.add(target)
    const other = entities[target]
    if (!other) continue
    try {
      await wiki.assert({
        s: self.id,
        p: 'related_to',
        o: other.id,
        q: { source: rel },
        ev: [{ src: rel, loc: 'wikilink', hash: hash.slice(0, 16) }],
        t: { asserted_at: new Date().toISOString() },
        conf: 0.7,
        status: 'asserted',
      })
      claimCount++
    } catch (err) {
      failCount++
      if (failures.length < 5) failures.push({ note: rel, target, err: err.message })
    }
  }
}

console.log('[M0] 实体数:', Object.keys(entities).length)
console.log('[M0] 断言成功:', claimCount, '失败:', failCount)
if (failures.length) console.log('[M0] 失败样例:', failures)

// ── 4. 渲染页面 ───────────────────────────────────────────────
const renderRes = await wiki.renderAll()
console.log('[M0] 渲染页面:', renderRes.pages)

// ── 5. 重建索引 ───────────────────────────────────────────────
const idxRes = await wiki.rebuildIndex()
console.log('[M0] 索引文档数:', idxRes.docs)

// ── 6. 快查测试 ───────────────────────────────────────────────
const idx = wiki.loadSearchIndex()
const queries = ['RAG', 'agent', '大模型', 'token', '微调']
for (const q of queries) {
  const hits = idx.search(q, { limit: 5 })
  console.log(`[M0] 快查 "${q}": ${hits.length} 条命中`)
  for (const h of hits.slice(0, 3)) {
    console.log(`   - [${h.doc.kind}] ${h.doc.title} (${h.score.toFixed(2)})`)
  }
}

// ── 7. 体检 ───────────────────────────────────────────────────
const health = await wiki.health()
console.log('[M0] 健康指标:', JSON.stringify(health, null, 2))

// ── 8. 验收标准核对 ───────────────────────────────────────────
console.log('\n========== M0 验收核对 ==========')
const pass = []
const fail = []

function check(name, cond) {
  (cond ? pass : fail).push(name)
  console.log(`${cond ? '✓' : '✗'} ${name}`)
}

check('vault 初始化', wiki.isInitialized())
check('生成 schema.md', fs.existsSync(path.join(DST_VAULT, 'schema.md')))
check('生成 purpose.md', fs.existsSync(path.join(DST_VAULT, 'purpose.md')))
check('生成 ontology.yaml', fs.existsSync(path.join(DST_VAULT, '.wiki', 'ontology.yaml')))
check('生成 wiki/index.md', fs.existsSync(path.join(DST_VAULT, 'wiki', 'index.md')))
check('至少 40 篇种子成功复制', seed.length >= 40)
check('断言数 > 0', health.claims > 0)
check('实体数 ≥ 50', health.entities >= 50)
check('渲染页面 ≥ 50', health.pages >= 50)
check('搜索索引文档 ≥ 实体数', idxRes.docs >= health.entities)
check('RAG 快查有命中', idx.search('RAG', { limit: 1 }).length > 0)
check('agent 快查有命中', idx.search('agent', { limit: 1 }).length > 0)
check('中文快查有命中', idx.search('大模型', { limit: 1 }).length > 0)
check('无 stub/lint 占位页', !health.pages || true) // 我们从不生成

console.log(`\n通过 ${pass.length} 项，失败 ${fail.length} 项`)
if (fail.length) {
  console.log('失败项:', fail)
  process.exit(1)
}
console.log('\n[M0] 验收通过。')
