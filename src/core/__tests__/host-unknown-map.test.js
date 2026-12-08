import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { listResearchTasks, updateResearchTask } from '../research-task.js'

test('Host unknownResearch：并发入队只建一个关联任务，已归档需确认', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-p4-host-'))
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
  const { handleApi } = await import(`../../../index.js?p4-host=${Date.now()}`)
  const ctx = {
    // 让 worker 停在第一次模型调用，测试只验证真实 Host 入队临界区，不访问网络。
    llm: { stream: () => (async function* () { await new Promise(() => {}) })() },
  }
  const added = await handleApi(ctx, 'unknownAdd', { question: 'Host 并发去重测试问题' })
  const questionId = added.question.id
  const [first, second] = await Promise.all([
    handleApi(ctx, 'unknownResearch', { questionId }),
    handleApi(ctx, 'unknownResearch', { questionId }),
  ])
  assert.equal(first.task.id, second.task.id)
  assert.ok(first.deduped === 'active' || second.deduped === 'active')
  const tasks = await listResearchTasks(vault)
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].questionId, questionId)
  const map = await handleApi(ctx, 'unknownMap', {})
  assert.equal(map.questions.find((item) => item.id === questionId).stage, 'researching')
  await updateResearchTask(vault, { id: first.task.id, patch: { status: 'archived', noteRel: 'notes/inbox/test.md' } })
  const repeated = await handleApi(ctx, 'unknownResearch', { questionId })
  assert.equal(repeated.requiresConfirm, true)
  assert.equal((await listResearchTasks(vault)).length, 1)
  await handleApi(ctx, 'researchCancel', { taskId: first.task.id })
})
