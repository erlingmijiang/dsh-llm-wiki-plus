import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { stewardBootDecision, stewardOpeningText } from '../../../index.js'
import { openVault } from '../lib.js'
import { defaultProfile, saveProfile } from '../profile.js'

function temp(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-steward-boot-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function boot(overrides = {}) {
  return stewardBootDecision({
    preset: 'llm-wiki-steward',
    delegationDepth: 0,
    alreadyBooted: false,
    turnStarted: false,
    ...overrides,
  })
}

test('管家开场白：工作区已有初始化 Profile 的 wiki 仓库时不触发开场白', (t) => {
  const root = temp(t)
  saveProfile(root, defaultProfile())
  const result = boot({ vault: root })
  assert.equal(result.trigger, false)
  assert.equal(result.markBooted, true)
  assert.equal(result.reason, 'wiki-initialized')
})

test('管家开场白：无 profile.json 的旧版已有仓库也视为已初始化，不触发', (t) => {
  const root = temp(t)
  const wiki = openVault(root, { autoInit: true })
  assert.ok(wiki)
  fs.writeFileSync(path.join(root, '.wiki', 'ingest-ledger.jsonl'), '', 'utf8')
  const result = boot({ vault: root })
  assert.equal(result.trigger, false)
  assert.equal(result.reason, 'wiki-initialized')
})

test('管家开场白：工作区还没有 wiki 仓库时触发，且重复触发会被已处理标记拦住', (t) => {
  const root = temp(t)
  const state = { booted: new Set(), turnStarted: new Set() }
  const first = boot({
    vault: root,
    alreadyBooted: state.booted.has('session-1'),
    turnStarted: state.turnStarted.has('session-1'),
  })
  assert.equal(first.trigger, true)
  assert.equal(first.reason, 'uninitialized-workspace')
  if (first.markBooted) state.booted.add('session-1')
  assert.match(stewardOpeningText(root), /未初始化/)

  const second = boot({
    vault: root,
    alreadyBooted: state.booted.has('session-1'),
    turnStarted: state.turnStarted.has('session-1'),
  })
  assert.equal(second.trigger, false)
  assert.equal(second.reason, 'already-booted')
})

test('管家开场白：已有仓库反复选择预设也不会再次触发', (t) => {
  const root = temp(t)
  saveProfile(root, defaultProfile())
  const state = { booted: new Set() }
  const first = boot({ vault: root, alreadyBooted: state.booted.has('session-2') })
  assert.equal(first.trigger, false)
  if (first.markBooted) state.booted.add('session-2')
  const second = boot({ vault: root, alreadyBooted: state.booted.has('session-2') })
  assert.equal(second.trigger, false)
  assert.equal(second.reason, 'already-booted')
})

test('管家开场白：只对主会话的管家预设触发，子代理/其他预设/已对话不触发', (t) => {
  const root = temp(t)
  assert.equal(boot({ vault: root, delegationDepth: 1 }).trigger, false)
  assert.equal(boot({ vault: root, preset: 'default' }).trigger, false)
  assert.equal(boot({ vault: root, turnStarted: true }).trigger, false)
})
