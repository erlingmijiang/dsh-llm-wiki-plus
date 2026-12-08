import test from 'node:test'
import assert from 'node:assert/strict'

import { removeVaultEntry } from '../vault-list.js'
import { renderGraphPage } from '../../host/graph-page.js'

test('removeVaultEntry：移除非活动库，返回新数组且不改原数组', () => {
  const vaults = [
    { path: 'D:/a', name: 'a' },
    { path: 'D:/b', name: 'b' },
  ]
  const next = removeVaultEntry({ vaults, activeVault: 'D:/a' }, 'D:/b')
  assert.deepEqual(next, [{ path: 'D:/a', name: 'a' }])
  assert.equal(vaults.length, 2, '原列表不应被原地修改')
})

test('removeVaultEntry：拒绝移除当前活动库', () => {
  assert.throws(
    () => removeVaultEntry({ vaults: [{ path: 'D:/a' }], activeVault: 'D:/a' }, 'D:/a'),
    /当前正在使用的库/,
  )
})

test('removeVaultEntry：拒绝不在列表里的路径，且不静默成功', () => {
  assert.throws(() => removeVaultEntry({ vaults: [{ path: 'D:/a' }], activeVault: 'D:/a' }, 'D:/nope'), /不在列表中/)
})

test('removeVaultEntry：缺少 path 时报错', () => {
  assert.throws(() => removeVaultEntry({ vaults: [], activeVault: null }, ''), /path 必填/)
})

test('图谱页：输出完整 HTML，含缩放/平移宿主与数据接口', () => {
  const html = renderGraphPage()
  assert.ok(html.startsWith('<!doctype html>'), '应以 doctype 开头')
  assert.ok(html.includes('id="canvas"'), '应有 SVG 画布')
  assert.ok(html.includes('__dsh-llm-wiki/graph-data'), '应请求图谱数据接口')
  assert.ok(html.includes("addEventListener('wheel'"), '应监听滚轮')
  assert.ok(html.includes("addEventListener('pointerdown'"), '应监听按下用于拖拽')
  assert.ok(html.includes('applyEdgeLabelMode'), '应有谓语标签的密度控制逻辑')
  assert.ok(!html.includes('${'), '服务端模板不应残留未替换的插值标记')
})
