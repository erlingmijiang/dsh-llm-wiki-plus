import assert from 'node:assert/strict'
import test from 'node:test'
import path from 'node:path'
import { isWikiVaultDir, normalizeVaultPath, pickVault, sameVaultPath } from '../workspace-vault.js'

const fakeFs = (entries) => ({ existsSync: (p) => entries.includes(p) })
const root = path.resolve(process.platform === 'win32' ? 'D:/wiki/demo' : '/wiki/demo')

test('normalizeVaultPath：绝对化并去掉尾分隔符', () => {
  assert.equal(normalizeVaultPath(`${root}${path.sep}`), root)
  assert.equal(normalizeVaultPath(''), null)
  assert.equal(normalizeVaultPath('   '), null)
  assert.equal(normalizeVaultPath(null), null)
})

test('sameVaultPath：分隔符差异算同一个库', () => {
  const alt = process.platform === 'win32' ? root.replace(/\\/g, '/') : `${root}/`
  assert.equal(sameVaultPath(root, alt), true)
  assert.equal(sameVaultPath(root, path.join(root, 'notes')), false)
})

test('isWikiVaultDir：看 .wiki/ 与 notes/ 两个标记', () => {
  assert.equal(isWikiVaultDir(root, fakeFs([path.join(root, '.wiki')])), true)
  assert.equal(isWikiVaultDir(root, fakeFs([path.join(root, 'notes')])), true)
  assert.equal(isWikiVaultDir(root, fakeFs([])), false)
})

test('pickVault：固定库压过工作区', () => {
  const fixed = path.resolve('/wiki/fixed')
  assert.deepEqual(pickVault({ cwd: root, fixedVault: fixed, activeVault: '/wiki/active' }), { vault: fixed, source: 'fixed' })
})

test('pickVault：有会话工作区时以工作区为准，不看 activeVault', () => {
  const active = path.resolve('/wiki/active')
  assert.deepEqual(pickVault({ cwd: root, activeVault: active }), { vault: root, source: 'workspace' })
})

test('pickVault：没有会话上下文才回落到全局设置', () => {
  const active = path.resolve('/wiki/active')
  assert.deepEqual(pickVault({ cwd: null, activeVault: active }), { vault: active, source: 'active' })
  assert.deepEqual(pickVault({ cwd: null, envVault: active }), { vault: active, source: 'env' })
  assert.deepEqual(pickVault({}), { vault: null, source: 'none' })
})
