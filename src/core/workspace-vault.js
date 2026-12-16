// 库 = 工作区（workspace-as-vault）。
//
// 早期版本把「库目录」做成插件级全局单值（config.json 的 activeVault），与会话的 cwd 完全解耦：
// Agent 在 A 工作区说话，工具却读写 B 库。这里把选库规则集中成一个纯函数，供 Host 与测试共用：
// 人工固定 > 会话工作区 > 全局 activeVault > 环境变量。
import path from 'node:path'
import fs from 'node:fs'

/** 归一化库根路径：绝对化 + 去掉尾部分隔符。空值返回 null。 */
export function normalizeVaultPath(input) {
  const raw = typeof input === 'string' ? input.trim() : ''
  if (!raw) return null
  try {
    const abs = path.resolve(raw)
    return abs.length > 1 ? abs.replace(/[\\/]+$/, '') : abs
  } catch {
    return null
  }
}

/** 同一个库的宽松比较：Windows 下大小写与分隔符差异不算不同。 */
export function sameVaultPath(a, b) {
  const left = normalizeVaultPath(a)
  const right = normalizeVaultPath(b)
  if (!left || !right) return false
  if (process.platform !== 'win32') return left === right
  return left.toLowerCase() === right.toLowerCase()
}

/** 目录里是否已经有知识库结构（`.wiki/` 或 `notes/`）。 */
export function isWikiVaultDir(abs, fsImpl = fs) {
  const root = normalizeVaultPath(abs)
  if (!root) return false
  for (const marker of ['.wiki', 'notes']) {
    try {
      if (fsImpl.existsSync(path.join(root, marker))) return true
    } catch {
      // 无权限/坏路径一律按「未建库」处理，交给上层给出可读提示
    }
  }
  return false
}

/**
 * 选库。会话有 cwd 时一律以工作区为准；没会话上下文（Studio / HTTP）才回落到全局设置。
 * @param {{cwd?: string|null, fixedVault?: string|null, activeVault?: string|null, envVault?: string|null}} input
 * @returns {{vault: string|null, source: 'fixed'|'workspace'|'active'|'env'|'none'}}
 */
export function pickVault({ cwd, fixedVault, activeVault, envVault } = {}) {
  const fixed = normalizeVaultPath(fixedVault)
  if (fixed) return { vault: fixed, source: 'fixed' }
  const workspace = normalizeVaultPath(cwd)
  if (workspace) return { vault: workspace, source: 'workspace' }
  const active = normalizeVaultPath(activeVault)
  if (active) return { vault: active, source: 'active' }
  const env = normalizeVaultPath(envVault)
  if (env) return { vault: env, source: 'env' }
  return { vault: null, source: 'none' }
}
