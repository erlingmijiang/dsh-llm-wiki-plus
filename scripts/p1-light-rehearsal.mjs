// P1 轻量 Obsidian 副本演练：源库只读，只复制代表性文件到全新测试库。
// 用法：node scripts/p1-light-rehearsal.mjs <源Obsidian目录> <全新测试库目录>
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import assert from 'node:assert/strict'
import { openVault } from '../src/core/lib.js'
import { loadNotesPolicy, classifyNotesTree } from '../src/core/notes-policy.js'
import { reconcileNotesIndex } from '../src/core/notes-index.js'

const [sourceRoot, rehearsalRoot] = process.argv.slice(2)
if (!sourceRoot || !rehearsalRoot) throw new Error('必须提供源 Obsidian 目录和全新测试库目录')
const source = path.resolve(sourceRoot)
const target = path.resolve(rehearsalRoot)
if (source === target) throw new Error('测试库不能与源库相同')
if (fs.existsSync(target)) throw new Error('测试库必须不存在，避免覆盖已有文件：' + target)
if (!fs.statSync(source).isDirectory()) throw new Error('源库不存在')

const wiki = openVault(target, { autoInit: true })
const notesTarget = wiki.P.notes
const originals = new Map()
let copiedBytes = 0
let copiedFiles = 0

function sha(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex') }
function copyOne(abs, relative) {
  const dest = path.join(notesTarget, relative)
  fs.mkdirSync(path.dirname(dest), { recursive: true })
  fs.copyFileSync(abs, dest)
  originals.set(relative, sha(abs))
  copiedBytes += fs.statSync(abs).size
  copiedFiles++
}
function markdownFiles(root, limit) {
  const out = []
  const walk = (dir) => {
    if (out.length >= limit || !fs.existsSync(dir)) return
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) out.push(full)
      if (out.length >= limit) break
    }
  }
  walk(root)
  return out.sort().slice(0, limit)
}
function copyMarkdown(relative, limit) {
  for (const abs of markdownFiles(path.join(source, relative), limit)) {
    copyOne(abs, path.relative(source, abs))
  }
}

// 代表性目录：主笔记、专题、感悟、排除目录。
copyMarkdown('(碎碎念)日记、感悟与心得', 5)
copyMarkdown('= 专题笔记 = agentscope', 12)
copyMarkdown('【Agent】智能体', 3)
copyMarkdown('@【排除文件】', 2)
copyMarkdown('@管挖不管埋（知识缺口）', 3)
copyMarkdown('。相关书籍资料扩展阅读/github项目收藏', 1)

// 文献 PDF 只取最小的两个，避免大库复制。
const paperRoot = path.join(source, '。相关书籍资料扩展阅读', '研究论文')
const papers = []
if (fs.existsSync(paperRoot)) {
  const walk = (dir) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile() && ent.name.toLowerCase().endsWith('.pdf')) papers.push(full)
    }
  }
  walk(paperRoot)
}
papers.sort((a, b) => fs.statSync(a).size - fs.statSync(b).size)
for (const abs of papers.slice(0, 2)) copyOne(abs, path.relative(source, abs))

for (const name of ['AI能力发展模型-圆形与锯齿.md', 'README.md', '待研究的问题.md', '未命名.md']) {
  const abs = path.join(source, name)
  if (fs.existsSync(abs)) copyOne(abs, name)
}

// 未匹配目录与块协议样例只存在于副本。
fs.mkdirSync(path.join(notesTarget, 'Foo'), { recursive: true })
fs.writeFileSync(path.join(notesTarget, 'Foo', 'draft.md'), '# 未分类目录\n', 'utf8')
const blockNote = path.join(notesTarget, '【Agent】智能体', 'p1-block.md')
fs.writeFileSync(blockNote, [
  '# 块协议演练', '', '人类正文', '',
  '<!-- wiki:block:start id="blk_p1" owner="agent:researcher" kind="summary" -->',
  'Agent 摘要', '<!-- wiki:block:end -->', '',
].join('\n'), 'utf8')

const policy = loadNotesPolicy(target)
const classification = classifyNotesTree(notesTarget, policy)
const reconciled = reconcileNotesIndex(target, classification)
const byClass = Object.fromEntries(classification.entries.map((entry) => [entry.path, entry.class]))
assert.equal(byClass['【Agent】智能体'], 'note')
assert.equal(byClass['= 专题笔记 = agentscope'], 'note')
assert.equal(byClass['(碎碎念)日记、感悟与心得'], 'reflection')
assert.equal(byClass['。相关书籍资料扩展阅读'], 'literature')
assert.equal(byClass['@【排除文件】'], 'excluded')
assert.equal(byClass['@管挖不管埋（知识缺口）'], 'excluded')
assert.equal(byClass.Foo, 'excluded')
assert.ok(classification.unmatched.includes('Foo'))
assert.equal(classification.rootFiles.length, 4)
assert.ok(!classification.entries.some((entry) => entry.path === 'Clippings'))
assert.ok(!classification.warnings.some((warning) => warning.code === 'READ_ERROR' && String(warning.path).includes('Clippings')))
assert.ok(reconciled.notes.length > 0)
assert.ok(reconciled.notes.every((note) => note.noteId.startsWith('nte_')))
assert.ok(reconciled.notes.every((note) => note.status === 'dirty'))
assert.ok(reconciled.notes.every((note) => !note.path.includes('@【排除文件】') && !note.path.includes('@管挖不管埋')))
assert.ok(!fs.existsSync(wiki.P.rawAssets))

// 对所有实际复制的源文件重新取哈希，证明演练没有修改原件。
for (const [relative, before] of originals) assert.equal(sha(path.join(source, relative)), before, relative)

const report = {
  ok: true,
  sourceRoot: source,
  rehearsalRoot: target,
  copiedFiles,
  copiedBytes,
  copiedMiB: Number((copiedBytes / 1024 / 1024).toFixed(2)),
  originalHashesVerified: originals.size,
  counts: classification.counts,
  fileCounts: classification.fileCounts,
  unmatched: classification.unmatched,
  rootFiles: classification.rootFiles.map((file) => file.path),
  indexedNotes: reconciled.counts,
  clippingsMissingTolerated: true,
  rawAssetsCreated: false,
}
fs.writeFileSync(path.join(wiki.P.dot, 'p1-rehearsal-report.json'), JSON.stringify(report, null, 2) + '\n', 'utf8')
console.log(JSON.stringify(report, null, 2))
