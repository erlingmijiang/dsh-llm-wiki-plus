// 轻量副本演练：主题导航「重建后刷新仍提示重建」修复的端到端验证。
// 真实库只读：复制 .wiki 后所有写入都落在临时副本。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'

import { openVault } from '../src/core/lib.js'
import { rebuildNavigation, readNavigationIndex, navigationClaimsHash } from '../src/core/navigation-index.js'
import { appendJsonl, claimShardPath } from '../src/core/store.js'

const REAL = process.env.WIKI_REAL_VAULT ?? 'D:/桌面/test111'
let passed = 0
const failures = []
async function check(label, fn) {
  try {
    const detail = await fn()
    passed++
    console.log(`✔ ${label}${detail ? ` — ${detail}` : ''}`)
  } catch (error) {
    failures.push({ label, error })
    console.log(`✘ ${label} — ${error.message}`)
  }
}

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-nav-stale-'))
process.on('exit', () => { try { fs.rmSync(root, { recursive: true, force: true }) } catch { /* 清理失败不影响结论 */ } })
fs.cpSync(path.join(REAL, '.wiki'), path.join(root, '.wiki'), { recursive: true })

const wiki = openVault(root, { autoInit: true })

await check('重建导航后，读侧哈希与构建侧一致（stale=false）', async () => {
  const { index } = await rebuildNavigation(wiki)
  const stored = readNavigationIndex(root)
  const current = navigationClaimsHash(await wiki.allClaims())
  assert.equal(stored.claimsHash, index.claimsHash)
  assert.equal(current, index.claimsHash)
  assert.equal(stored.claimsHash === current, true)
  return `claimsHash ${current.slice(0, 20)}…`
})

await check('追加历史/归档断言后，导航仍不失效', async () => {
  const before = navigationClaimsHash(await wiki.allClaims())
  const retired = {
    id: 'claim_rehearsal_retired_1',
    s: 'ent_x', p: 'related_to', o: 'ent_y',
    status: 'retired',
    conf: 0.5,
    ev: [{ src: 'notes/x.md', hash: 'h', version_hash: 'v' }],
    t: { asserted_at: '2026-01-01T00:00:00.000Z', retired_at: '2026-02-01T00:00:00.000Z' },
  }
  appendJsonl(claimShardPath(root, retired.id), retired)
  const after = navigationClaimsHash(await wiki.allClaims())
  assert.equal(after, before, '历史断言不应改变导航失效口径')
  const stored = readNavigationIndex(root)
  assert.equal(stored.claimsHash === after, true)
  return 'retired 断言被忽略'
})

await check('活跃断言变化后，导航正确判为过期', async () => {
  const before = navigationClaimsHash(await wiki.allClaims())
  const live = {
    id: 'claim_rehearsal_live_1',
    s: 'ent_x', p: 'uses', o: 'ent_y',
    status: 'asserted',
    conf: 0.9,
    ev: [{ src: 'notes/x.md', hash: 'h', version_hash: 'v' }],
    t: { asserted_at: '2026-03-01T00:00:00.000Z' },
  }
  appendJsonl(claimShardPath(root, live.id), live)
  const after = navigationClaimsHash(await wiki.allClaims())
  assert.notEqual(after, before)
  const stored = readNavigationIndex(root)
  assert.notEqual(stored.claimsHash, after)
  return '新增 active 断言 → stale=true'
})

console.log(`\n演练结果：${passed} 项通过，${failures.length} 项失败`)
if (failures.length) {
  for (const failure of failures) console.error(failure.error?.stack ?? failure.error)
  process.exitCode = 1
}
