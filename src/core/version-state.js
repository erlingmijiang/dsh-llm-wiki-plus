// P2 版本状态的确定性哈希：只计算输入，不写文件。

import fs from 'node:fs'
import path from 'node:path'
import { contentHash } from './content-hash.js'
import { stableStringify } from './extraction-cache.js'

export function claimsVersionHash(claims) {
  const rows = [...(claims ?? [])]
    .filter((claim) => claim?.id)
    .map((claim) => ({
      id: claim.id,
      status: claim.status,
      asserted_at: claim.t?.asserted_at ?? null,
      last_verified_at: claim.t?.last_verified_at ?? null,
      supersedes: claim.supersedes ?? [],
      evidence: (claim.ev ?? []).map((e) => ({ src: e.src, hash: e.hash, version_hash: e.version_hash ?? null, quote_hash: e.quote_hash ?? null })),
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return `sha256:${contentHash(stableStringify(rows))}`
}

export function notesVersionHash(notes) {
  const rows = [...(notes ?? [])]
    .filter((note) => note?.noteId)
    .map((note) => ({
      noteId: note.noteId,
      path: note.path,
      bodyHash: note.bodyHash ?? null,
      managedHash: note.managedHash ?? null,
      status: note.status,
      lastSeq: note.lastSeq ?? null,
    }))
    .sort((a, b) => a.noteId.localeCompare(b.noteId))
  return `sha256:${contentHash(stableStringify(rows))}`
}

/** 渲染文件本身的指纹；renderClaimsHash 才用于判断 render-stale。 */
export function renderVersionHash(vaultRoot) {
  const root = path.join(vaultRoot, 'wiki')
  const rows = []
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.md')) {
        const rel = path.relative(vaultRoot, full).replace(/\\/g, '/')
        rows.push([rel, contentHash(fs.readFileSync(full, 'utf8'))])
      }
    }
  }
  walk(root)
  rows.sort((a, b) => a[0].localeCompare(b[0]))
  return `sha256:${contentHash(stableStringify(rows))}`
}
