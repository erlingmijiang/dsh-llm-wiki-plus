// P3 迁移工具：旧布局（raw/sources、缺四层骨架）→ 新四层布局。
// 铁律：先备份后迁移；复制不移动（原件保留）；不硬删；任一步失败即停；
// 幂等（重复执行跳过已完成）；每步 recordChangeset 留审计；回退靠备份恢复。
// 本模块不做真实库演练——演练走 scripts/p3-migration-rehearsal.mjs（临时副本）。
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { vaultPaths } from './store.js'
import { contentHash } from './content-hash.js'
import { recordChangeset } from './changesets.js'

const LAYERS = ['notes', 'sources', 'wiki', '.wiki']
const TEXT_EXT = new Set(['.md', '.txt', '.markdown'])

function walkFiles(dir, out = []) {
  let entries = []
  try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return out }
  for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    const full = path.join(dir, ent.name)
    if (ent.isDirectory()) walkFiles(full, out)
    else if (ent.isFile()) out.push(full)
  }
  return out
}

function relPath(vaultRoot, full) {
  return path.relative(vaultRoot, full).replace(/\\/g, '/')
}

/** 源文件身份哈希：文本走规范化 contentHash，二进制走原始字节 sha256。 */
function fileHash(full) {
  const buf = fs.readFileSync(full)
  if (TEXT_EXT.has(path.extname(full).toLowerCase())) {
    return { hash: contentHash(buf.toString('utf8')), binary: false }
  }
  return { hash: crypto.createHash('sha256').update(buf).digest('hex'), binary: true }
}

function copyDir(src, dest) {
  fs.mkdirSync(dest, { recursive: true })
  for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, ent.name)
    const to = path.join(dest, ent.name)
    if (ent.isDirectory()) copyDir(from, to)
    else if (ent.isFile()) fs.copyFileSync(from, to)
  }
}

/** 只读扫描旧库结构，产出迁移计划；绝不写盘。 */
export function planMigration(vaultRoot) {
  const P = vaultPaths(vaultRoot)
  const steps = []
  const warnings = []
  for (const layer of LAYERS) {
    if (!fs.existsSync(path.join(vaultRoot, layer))) {
      steps.push({ op: 'mkdir', target: layer, reason: `缺四层目录 ${layer}/` })
    }
  }
  if (fs.existsSync(P.rawSources)) {
    for (const full of walkFiles(P.rawSources)) {
      const { hash } = fileHash(full)
      const target = `sources/${hash.slice(0, 16)}/${path.basename(full)}`
      const targetFull = path.join(vaultRoot, target)
      if (fs.existsSync(targetFull)) {
        // 幂等：目标已存在且内容一致则跳过；不一致才告警（不覆盖）。
        try {
          if (fileHash(targetFull).hash === hash) continue
          warnings.push(`目标已存在但内容不同，跳过不覆盖：${target}`)
          continue
        } catch { /* 目标不可读按缺失处理 */ }
      }
      steps.push({ op: 'copy_source', from: relPath(vaultRoot, full), to: target, hash, reason: '旧 raw/sources 复制进内容寻址目录（原件保留）' })
    }
  }
  if (fs.existsSync(P.rawAssets)) {
    warnings.push('raw/assets 按 DR-14 忽略：新库不再创建，也不迁移')
  }
  // 根目录散文件只报告，不移动（用户自己归档）。
  for (const ent of fs.readdirSync(vaultRoot, { withFileTypes: true })) {
    if (ent.isFile() && ent.name.endsWith('.md') && !['purpose.md', 'schema.md'].includes(ent.name)) {
      warnings.push(`根目录散文件不入库：${ent.name}（请移入 notes/ 分类目录）`)
    }
  }
  return { steps, warnings, backupRequired: true, legacySourceCount: steps.filter((s) => s.op === 'copy_source').length }
}

/**
 * 执行迁移：先备份机器区（.wiki/wiki/sources/raw + purpose/schema），再按计划逐步执行。
 * notes/ 是人类原件，本工具只读不动，因此不在备份范围（也不会被修改）。
 * @returns {{ status, completed, failed?, error?, backupDir?, dryRun? }}
 */
export function applyMigration(vaultRoot, plan, { backupDir, dryRun = false, actor = 'agent:migration' } = {}) {
  if (!plan || !Array.isArray(plan.steps)) throw new Error('plan 无效：需要 planMigration 的输出')
  if (dryRun) return { status: 'dry-run', completed: [], dryRun: true, steps: plan.steps.length }
  if (!backupDir) throw new Error('backupDir 必填：先备份后迁移')
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const backupRoot = path.join(backupDir, `migration-backup-${stamp}`)
  fs.mkdirSync(backupRoot, { recursive: true })
  for (const layer of ['.wiki', 'wiki', 'sources', 'raw']) {
    const src = path.join(vaultRoot, layer)
    if (fs.existsSync(src)) copyDir(src, path.join(backupRoot, layer))
  }
  for (const file of ['purpose.md', 'schema.md']) {
    const src = path.join(vaultRoot, file)
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backupRoot, file))
  }
  const completed = []
  for (const step of plan.steps) {
    try {
      if (step.op === 'mkdir') {
        fs.mkdirSync(path.join(vaultRoot, step.target), { recursive: true })
      } else if (step.op === 'copy_source') {
        const from = path.join(vaultRoot, step.from)
        const to = path.join(vaultRoot, step.to)
        if (!to.startsWith(path.join(vaultRoot, 'sources') + path.sep)) throw new Error(`目标越界：${step.to}`)
        if (fs.existsSync(to)) {
          if (fileHash(to).hash !== fileHash(from).hash) throw new Error(`目标内容不一致，拒绝覆盖：${step.to}`)
        } else {
          fs.mkdirSync(path.dirname(to), { recursive: true })
          fs.copyFileSync(from, to)
        }
        // 迁移清单：旧路径 → 新路径，供审计与回退核对。
        const manifest = path.join(vaultRoot, '.wiki', 'migration-manifest.jsonl')
        fs.mkdirSync(path.dirname(manifest), { recursive: true })
        fs.appendFileSync(manifest, JSON.stringify({ from: step.from, to: step.to, hash: step.hash, at: new Date().toISOString() }) + '\n', 'utf8')
      } else {
        throw new Error(`未知迁移步骤：${step.op}`)
      }
      recordChangeset(vaultRoot, {
        actor,
        intent: `迁移：${step.op} ${step.from ?? step.target ?? ''}${step.to ? ' → ' + step.to : ''}`,
        status: 'applied',
        noteOps: [{ op: 'observe', path: step.to ?? step.target }],
        result: { step: step.op, from: step.from ?? null, to: step.to ?? step.target ?? null, backupDir: backupRoot },
      })
      completed.push(step)
    } catch (error) {
      // 失败即停：已完成步骤保留，备份可整体恢复；不硬删任何文件。
      return { status: 'failed', completed, failed: step, error: error.message, backupDir: backupRoot }
    }
  }
  return { status: 'applied', completed, backupDir: backupRoot }
}

/** 核对迁移后结构：四层齐全、旧源都有内容一致的新副本、原件仍在。 */
export function verifyMigration(vaultRoot) {
  const P = vaultPaths(vaultRoot)
  const problems = []
  for (const layer of LAYERS) {
    if (!fs.existsSync(path.join(vaultRoot, layer))) problems.push(`缺目录：${layer}/`)
  }
  if (fs.existsSync(P.rawSources)) {
    for (const full of walkFiles(P.rawSources)) {
      const { hash } = fileHash(full)
      const target = path.join(vaultRoot, 'sources', hash.slice(0, 16), path.basename(full))
      if (!fs.existsSync(target)) problems.push(`旧源未迁移：${relPath(vaultRoot, full)}`)
      else if (fileHash(target).hash !== hash) problems.push(`新副本内容不一致：${relPath(vaultRoot, target)}`)
    }
  }
  return { ok: problems.length === 0, problems }
}