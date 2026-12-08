// schema.md 由 ontology.yaml 生成。
// 生成内容是给 LLM 与人读的规则文档；它会被覆盖，手改无效（见定稿 §5.2）。

import fs from 'node:fs'
import { vaultPaths } from './store.js'

export function generateSchema(ontology) {
  const lines = []
  lines.push(`# Wiki Schema — 由 ontology.yaml 自动生成（version ${ontology.version}）`)
  lines.push('')
  lines.push('> 本文件由程序生成，请勿手改。修改请改 .wiki/ontology.yaml，并重新生成。')
  lines.push('')

  lines.push('## Page Types')
  lines.push('')
  lines.push('| Type | Directory | Purpose |')
  lines.push('|------|-----------|---------|')
  const classes = Object.entries(ontology.classes ?? {})
  for (const [name, def] of classes) {
    const dir = dirForType(name)
    const purpose = def.doc ?? parentDesc(def, ontology)
    lines.push(`| ${name.toLowerCase()} | ${dir} | ${purpose} |`)
  }
  lines.push('| source | wiki/sources/ | 资料摘要页 |')
  lines.push('| query | wiki/queries/ | 开放问题 |')
  lines.push('| comparison | wiki/comparisons/ | 并列对比 |')
  lines.push('| synthesis | wiki/synthesis/ | 跨资料综合 |')
  lines.push('| overview | wiki/ | 高层概要 |')
  lines.push('')

  lines.push('## Naming Conventions')
  lines.push('')
  lines.push('- 文件：`kebab-case.md`')
  lines.push('- 实体：官方名称优先；同名异义进消歧页，禁止自动合并')
  lines.push('- 概念：描述性名词短语')
  lines.push('')

  lines.push('## Frontmatter')
  lines.push('')
  lines.push('所有页面必须带 YAML frontmatter：')
  lines.push('')
  lines.push('```yaml')
  lines.push('---')
  lines.push(`type: ${classes.map(([n]) => n.toLowerCase()).join(' | ')} | source | query | comparison | synthesis | overview`)
  lines.push('title: 人类可读标题')
  lines.push('tags: []')
  lines.push('related: []')
  lines.push('created: YYYY-MM-DD')
  lines.push('updated: YYYY-MM-DD')
  lines.push('---')
  lines.push('```')
  lines.push('')

  lines.push('## 关系与冲突策略')
  lines.push('')
  lines.push('| 谓词 | domain → range | 冲突策略 | 说明 |')
  lines.push('|------|----------------|----------|------|')
  for (const [p, def] of Object.entries(ontology.properties ?? {})) {
    const dom = (def.domain ?? []).join('|')
    const rng = (def.range ?? []).join('|')
    const conflict = def.conflict ?? 'supersede'
    const note = [
      def.transitive ? '传递' : '',
      def.symmetric ? '对称' : '',
      def.inverse ? `逆=${def.inverse}` : '',
    ].filter(Boolean).join('、')
    lines.push(`| ${p} | ${dom} → ${rng} | ${conflict} | ${note} |`)
  }
  lines.push('')

  lines.push('## 索引格式')
  lines.push('')
  lines.push('`wiki/index.md` 由程序生成，按类型分节。每条：`- [[page-slug]] — 一行描述`。')
  lines.push('')

  lines.push('## 矛盾处理')
  lines.push('')
  lines.push('- 谓词带 `conflict: supersede`：互斥宾语进裁决队列，记 `superseded`，保留旧版本。')
  lines.push('- 谓词带 `conflict: coexist`：合法终态 `contested`，永久并存，不产生未解决告警。')
  lines.push('')

  lines.push('## 不变式（代码锁死）')
  lines.push('')
  for (const inv of ontology.invariants ?? []) {
    lines.push(`- ${inv}`)
  }
  lines.push('')
  return lines.join('\n')
}

function dirForType(name) {
  const lower = name.toLowerCase()
  if (lower === 'concept' || lower === 'theory') return 'wiki/concepts/'
  return 'wiki/entities/'
}

function parentDesc(def, ontology) {
  if (!def.parent) return '顶层类'
  return `继承自 ${def.parent}`
}

/** 把生成的 schema 写入 vault 根。 */
export function writeSchema(vaultRoot, ontology) {
  const P = vaultPaths(vaultRoot)
  const text = generateSchema(ontology)
  fs.writeFileSync(P.schema, text, 'utf8')
  return text
}
