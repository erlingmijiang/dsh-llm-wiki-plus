// 多机同步：verysync 场景下的冲突检测与合并。
// 策略：内容哈希 + 设备 ID + 冲突标记文件。

import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { vaultPaths } from './store.js'
import { contentHash } from './content-hash.js'
import { ulid } from './ulid.js'

/** 设备身份：从 .wiki/device.json 读或生成。 */
export function deviceIdentity(vaultRoot) {
  const p = path.join(vaultPaths(vaultRoot).dot, 'device.json')
  if (fs.existsSync(p)) {
    return JSON.parse(fs.readFileSync(p, 'utf8'))
  }
  const id = {
    deviceId: `dev_${ulid().toLowerCase()}`,
    hostname: process.env.COMPUTERNAME ?? process.env.HOSTNAME ?? 'unknown',
    createdAt: new Date().toISOString(),
  }
  fs.mkdirSync(path.dirname(p), { recursive: true })
  fs.writeFileSync(p, JSON.stringify(id, null, 2), 'utf8')
  return id
}

/** 检测同步冲突：同一文件在不同设备上被修改。
 *  判据：.wiki/sync-state.json 里记录的上次同步哈希 ≠ 当前文件哈希，
 *        且当前文件的 mtime > 上次同步时间（说明是外部改动）。
 */
export function detectSyncConflict(vaultRoot, fileRel) {
  const statePath = path.join(vaultPaths(vaultRoot).dot, 'sync-state.json')
  if (!fs.existsSync(statePath)) return null
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'))
  const full = path.join(vaultRoot, fileRel)
  if (!fs.existsSync(full)) return null
  const text = fs.readFileSync(full, 'utf8')
  const currentHash = contentHash(text)
  const lastSync = state[fileRel]
  if (!lastSync) return null
  if (lastSync.hash === currentHash) return null // 无变化
  // 有变化：检查 mtime 是否晚于上次同步
  const stat = fs.statSync(full)
  if (stat.mtimeMs > lastSync.syncedAt) {
    return {
      file: fileRel,
      lastSyncHash: lastSync.hash,
      currentHash,
      lastSyncedAt: lastSync.syncedAt,
      modifiedAt: stat.mtime.toISOString(),
      lastDevice: lastSync.deviceId ?? 'unknown',
      currentDevice: deviceIdentity(vaultRoot).deviceId,
    }
  }
  return null
}

/** 标记文件已同步（更新 sync-state.json）。 */
export function markSynced(vaultRoot, fileRel, deviceId = null) {
  const statePath = path.join(vaultPaths(vaultRoot).dot, 'sync-state.json')
  const state = fs.existsSync(statePath) ? JSON.parse(fs.readFileSync(statePath, 'utf8')) : {}
  const full = path.join(vaultRoot, fileRel)
  if (!fs.existsSync(full)) return
  const text = fs.readFileSync(full, 'utf8')
  state[fileRel] = {
    hash: contentHash(text),
    syncedAt: Date.now(),
    deviceId: deviceId ?? deviceIdentity(vaultRoot).deviceId,
  }
  fs.mkdirSync(path.dirname(statePath), { recursive: true })
  fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8')
}

/** 扫描整个 vault 的同步冲突。 */
export function scanSyncConflicts(vaultRoot) {
  const conflicts = []
  const walk = (dir, base) => {
    if (!fs.existsSync(dir)) return
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) {
        // 跳过 node_modules / .git
        if (ent.name === 'node_modules' || ent.name === '.git') continue
        walk(full, base)
      } else if (ent.isFile() && (ent.name.endsWith('.md') || ent.name.endsWith('.jsonl') || ent.name.endsWith('.yaml'))) {
        const rel = path.relative(vaultRoot, full).replace(/\\/g, '/')
        const c = detectSyncConflict(vaultRoot, rel)
        if (c) conflicts.push(c)
      }
    }
  }
  walk(vaultRoot, vaultRoot)
  return conflicts
}

/** 生成冲突报告（给审阅队列）。 */
export function syncConflictReport(conflicts) {
  if (!conflicts.length) return { hasConflict: false, summary: '无同步冲突' }
  return {
    hasConflict: true,
    count: conflicts.length,
    files: conflicts.map((c) => ({
      file: c.file,
      lastDevice: c.lastDevice,
      currentDevice: c.currentDevice,
      modifiedAt: c.modifiedAt,
    })),
    summary: `检测到 ${conflicts.length} 个文件存在多机修改冲突`,
  }
}

/** 合并策略：verysync 场景下，同内容不同设备修改的合并建议。
 *  M4 简化：只给建议，不自动合并。
 */
export function suggestMerge(conflict) {
  return {
    file: conflict.file,
    suggestion: 'manual_review',
    reason: `文件在 ${conflict.lastDevice} 与 ${conflict.currentDevice} 上均有修改，建议人工比对后合并`,
    actions: [
      '保留当前版本（本机）',
      '保留上次同步版本（远端）',
      '手动合并（打开两个版本对比）',
    ],
  }
}
