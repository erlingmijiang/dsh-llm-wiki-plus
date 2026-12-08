// 库列表的纯函数部分：只操作配置里的列表项，绝不碰磁盘文件。
// 单独放出来是为了能脱离 Host 上下文做单元测试（index.js 里到处是 ctx）。

/**
 * 从列表里去掉一个库。
 * @param {{vaults?: Array<{path: string, name?: string}>, activeVault?: string|null}} config
 * @param {string} target 要移除的库路径
 * @returns {Array<{path: string, name?: string}>} 新的列表（原数组不被修改）
 */
export function removeVaultEntry(config, target) {
  const vaults = config?.vaults ?? []
  const activeVault = config?.activeVault ?? null
  if (!target) throw new Error('path 必填（本操作只移除列表项，不删除文件）')
  if (activeVault === target) throw new Error('当前正在使用的库不能从列表移除，请先切换到其他库')
  const next = vaults.filter((v) => v.path !== target)
  if (next.length === vaults.length) throw new Error('该库不在列表中')
  return next
}
