// 维护脚本：把 vault 的 wiki/digests/*.md 里既有的 wikilink 做与摄入同口径的规范化。
// 用法：node scripts/normalize-digest-links.mjs <vaultRoot> [--dry-run]
import fs from 'node:fs'
import path from 'node:path'
import { readEntities } from '../src/core/store.js'
import { buildDigestLinkResolver, applyDigestLinkNormalization } from '../src/core/digest-links.js'

const vaultRoot = path.resolve(process.argv[2] ?? process.cwd())
const dryRun = process.argv.includes('--dry-run')
if (!fs.existsSync(vaultRoot)) {
  console.error('vault not found:', vaultRoot)
  process.exit(1)
}
const entities = readEntities(vaultRoot)
const resolver = buildDigestLinkResolver({ vaultRoot, entities })
const dir = path.join(vaultRoot, 'wiki', 'digests')
if (!fs.existsSync(dir)) {
  console.log(JSON.stringify({ vaultRoot, digests: 0, message: 'no wiki/digests dir' }))
  process.exit(0)
}
const files = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith('.md')).sort()
const stats = { total: 0, page: 0, entity: 0, note: 0, plain: 0, embedded: 0, unchanged: 0 }
let changedFiles = 0
for (const name of files) {
  const full = path.join(dir, name)
  const before = fs.readFileSync(full, 'utf8')
  const { text: after, stats: s } = applyDigestLinkNormalization(before, resolver)
  for (const key of Object.keys(stats)) stats[key] += s[key] ?? 0
  if (after !== before) {
    changedFiles++
    if (!dryRun) fs.writeFileSync(full, after, 'utf8')
  }
}
console.log(JSON.stringify({ vaultRoot, files: files.length, changedFiles, dryRun, stats }, null, 2))
