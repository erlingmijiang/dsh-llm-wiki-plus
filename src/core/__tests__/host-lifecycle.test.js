import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../lib.js'

// 独立测试文件由 node:test 在独立进程中运行；这里的 DSH_HOME 只指向临时目录。
test('Host watcher：停止后的旧引用不能阻止重载重建', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-host-lifecycle-'))
  const dshHome = path.join(root, 'dsh-home')
  const vault = path.join(root, 'vault')
  openVault(vault, { autoInit: true })
  fs.mkdirSync(path.join(vault, 'notes', '【Agent】测试'), { recursive: true })
  fs.writeFileSync(path.join(vault, 'notes', '【Agent】测试', 'a.md'), '# A\n正文\n')
  process.env.DSH_HOME = dshHome
  process.env.DSH_LLM_WIKI_VAULT = vault
  const { ensureNotesWatcher } = await import('../../../index.js')
  const lifecycle = { disposers: [] }
  t.after(async () => {
    for (const dispose of lifecycle.disposers.splice(0)) await dispose()
    fs.rmSync(root, { recursive: true, force: true })
  })

  await ensureNotesWatcher({}, lifecycle)
  const first = lifecycle.notesWatcher
  assert.equal(first.status.started, true)
  await first.stop() // 模拟 HMR 只清 disposer，却没清掉旧引用的情况
  assert.equal(first.status.started, false)

  await ensureNotesWatcher({}, lifecycle)
  const second = lifecycle.notesWatcher
  assert.notEqual(second, first)
  assert.equal(second.status.started, true)
  assert.equal(second.status.scans >= 1, true)
  const { listChangesets } = await import('../changesets.js')
  assert.ok(listChangesets(vault).length >= 1, 'watcher 观察到的初始变化必须真正进入事件时钟')
})
