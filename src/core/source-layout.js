// 证据目录兼容层：新库使用 sources/，旧库 raw/sources/ 原地保留。
// 本模块只读目录与解析路径，不搬迁、不删除任何源文件。
import fs from 'node:fs'
import path from 'node:path'
import { vaultPaths } from './store.js'
import { getNoteByPath } from './notes-index.js'

export function sourceDirs(vaultRoot, { existingOnly = false } = {}) {
  const P = vaultPaths(vaultRoot)
  const dirs = [P.sources, P.rawSources]
  return existingOnly ? dirs.filter((dir) => fs.existsSync(dir)) : dirs
}

export function activeSourcesDir(vaultRoot) {
  const P = vaultPaths(vaultRoot)
  return fs.existsSync(P.sources) || !fs.existsSync(P.rawSources) ? P.sources : P.rawSources
}

export function listSourceFiles(vaultRoot) {
  const out = []
  const seen = new Set()
  const walk = (dir) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) { walk(full); continue }
      if (!ent.isFile()) continue
      const key = process.platform === 'win32' ? full.toLowerCase() : full
      if (seen.has(key)) continue
      seen.add(key)
      let stat
      try { stat = fs.statSync(full) } catch { continue }
      out.push({
        path: path.relative(vaultRoot, full).replace(/\\/g, '/'),
        full,
        size: stat.size,
        legacy: full.startsWith(vaultPaths(vaultRoot).rawSources + path.sep),
      })
    }
  }
  for (const dir of sourceDirs(vaultRoot, { existingOnly: true })) walk(dir)
  return out.sort((a, b) => a.path.localeCompare(b.path))
}

function insideVault(vaultRoot, full) {
  const root = path.resolve(vaultRoot)
  const resolved = path.resolve(full)
  return resolved === root || resolved.startsWith(root + path.sep)
}

/** 证据路径容错：原路径、两个源目录、递归 basename 依次解析。 */
export function findEvidenceSource(vaultRoot, src) {
  if (typeof src !== 'string' || !src.trim()) return null
  const value = src.trim().replace(/^\.\//, '').replace(/\\/g, '/')
  const direct = path.resolve(vaultRoot, value)
  if (insideVault(vaultRoot, direct) && fs.existsSync(direct) && fs.statSync(direct).isFile()) {
    return path.relative(vaultRoot, direct).replace(/\\/g, '/')
  }
  for (const dir of sourceDirs(vaultRoot, { existingOnly: true })) {
    const candidate = path.resolve(dir, value)
    if (insideVault(vaultRoot, candidate) && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
      return path.relative(vaultRoot, candidate).replace(/\\/g, '/')
    }
  }
  // P2：notes 改名不改写旧断言；通过 notes-index 的 pathHistory 解析到当前路径。
  if (value.startsWith('notes/')) {
    const note = getNoteByPath(vaultRoot, value)
    if (note && note.status !== 'detached' && note.path && note.path !== value) {
      const current = path.resolve(vaultRoot, note.path)
      if (insideVault(vaultRoot, current) && fs.existsSync(current) && fs.statSync(current).isFile()) return note.path
    }
  }
  const basename = path.posix.basename(value).toLowerCase()
  const hit = listSourceFiles(vaultRoot).find((item) => path.posix.basename(item.path).toLowerCase() === basename)
  return hit?.path ?? null
}
