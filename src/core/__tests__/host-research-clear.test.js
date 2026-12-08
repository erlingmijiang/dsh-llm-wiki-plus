import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { createResearchTask, getResearchTask, updateResearchTask } from '../research-task.js'

test('Host researchClear：清除所有也保留进行中任务，只删除终态记录', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-clear-host-'))
  const home = path.join(root, 'dsh-home')
  const vault = path.join(root, 'vault')
  fs.mkdirSync(home, { recursive: true })
  openVault(vault, { autoInit: true })
  const oldHome = process.env.DSH_HOME
  const oldVault = process.env.DSH_LLM_WIKI_VAULT
  process.env.DSH_HOME = home
  process.env.DSH_LLM_WIKI_VAULT = vault
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = oldHome
    if (oldVault === undefined) delete process.env.DSH_LLM_WIKI_VAULT
    else process.env.DSH_LLM_WIKI_VAULT = oldVault
    fs.rmSync(root, { recursive: true, force: true })
  })
  const { handleApi } = await import(`../../../index.js?clear-host=${Date.now()}`)
  const ctx = {}

  async function task(question, status) {
    const created = await createResearchTask(vault, { question })
    if (status !== 'open') await updateResearchTask(vault, { id: created.id, patch: { status } })
    return created
  }

  const archived = await task('已归档任务', 'archived')
  const completed = await task('已完成任务', 'completed')
  const cancelled = await task('已取消任务', 'cancelled')
  const failed = await task('失败任务', 'failed')
  const open = await task('排队任务', 'open')
  const researching = await task('进行中任务', 'researching')
  const pending = await task('U深研进行中任务', 'pending')

  const all = await handleApi(ctx, 'researchClear', { mode: 'all' })
  assert.equal(all.ok, true)
  assert.equal(all.deleted, 4)
  assert.equal(all.kept, 3)
  assert.equal(all.keptActive, 3)
  for (const removed of [archived, completed, cancelled, failed]) {
    assert.equal(await getResearchTask(vault, removed.id), null, removed.id)
  }
  const activeIds = [open.id, researching.id, pending.id]
  const activeStatuses = new Map([
    [open.id, 'open'],
    [researching.id, 'researching'],
    [pending.id, 'pending'],
  ])
  for (const id of activeIds) {
    const current = await getResearchTask(vault, id)
    assert.ok(current, `${id} 必须保留`)
    assert.equal(current.status, activeStatuses.get(id), `${id} 状态不能被改成 cancelled`)
  }

  const done = await handleApi(ctx, 'researchClear', { mode: 'done' })
  assert.equal(done.deleted, 0)
  assert.equal(done.kept, 3)
  assert.equal(done.keptActive, 3)

  const lateTerminal = await task('之后新增的失败任务', 'failed')
  const doneAgain = await handleApi(ctx, 'researchClear', { mode: 'done' })
  assert.equal(doneAgain.deleted, 1)
  assert.equal(doneAgain.kept, 3)
  assert.equal(doneAgain.keptActive, 3)
  assert.equal(await getResearchTask(vault, lateTerminal.id), null)
  for (const id of activeIds) assert.ok(await getResearchTask(vault, id), `${id} 仍然保留`)
})
