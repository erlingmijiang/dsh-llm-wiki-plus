import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'

function fakeLlm() {
  return {
    listProviders: async () => [{ id: 'fake', name: 'Fake' }],
    listModels: async () => [{ id: 'fake-model', name: 'Fake Model' }],
    resolveModelInfo: async () => ({}),
    stream: () => (async function* () {
      const text = '{"s":"手冲","p":"uses","o":"V60","conf":0.9,"s_class":"BrewMethod","ev":[{"src":"profile-sample","loc":"sample","quote":"V60 是手冲器具。"}]}\n{"s":"V60","p":"requires","o":"滤纸","conf":0.9,"ev":[{"src":"profile-sample","loc":"sample","quote":"V60 需要滤纸。"}]}'
      yield { type: 'text-delta', text }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
}

test('Host Profile API：读取预设、保存咖啡 Profile、试抽取不写断言', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-profile-host-'))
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
  const { handleApi } = await import(`../../../index.js?profile-host=${Date.now()}`)
  const ctx = { llm: fakeLlm() }
  const initial = await handleApi(ctx, 'getProfile', {})
  assert.equal(initial.exists, false)
  assert.ok(initial.presets.some((preset) => preset.id === 'coffee'))
  const preset = await handleApi(ctx, 'profilePreset', { id: 'coffee' })
  const saved = await handleApi(ctx, 'saveProfile', {
    profile: { ...preset.profile, onboarding: { completed: true } },
    ontology: preset.ontology,
  })
  assert.equal(saved.profile.domain, '咖啡冲煮')
  assert.ok(fs.existsSync(path.join(vault, '.wiki', 'profile.json')))
  const testResult = await handleApi(ctx, 'profileTestExtract', {
    profile: saved.profile,
    ontology: saved.ontology,
    sampleText: 'V60 是手冲器具。V60 需要滤纸。',
  })
  assert.equal(testResult.claims.length, 2)
  assert.equal(testResult.claims[0].s, '手冲')
  const health = await handleApi(ctx, 'health', {})
  assert.equal(health.claims, 0, '试抽取不得写断言')
})
