import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { PROFILE_EDIT_CONFIRM_PHRASE } from '../profile.js'

function fakeLlm() {
  return {
    listProviders: async () => [{ id: 'fake', name: 'Fake' }],
    listModels: async () => [{ id: 'fake-model', name: 'Fake Model' }],
    resolveModelInfo: async () => ({}),
    stream: (request) => (async function* () {
      const system = request?.messages?.find((message) => message.role === 'system')?.content?.[0]?.text || ''
      const text = system.includes('目录分类助手')
        ? '{"default":"note","rules":[{"match":"项目-*","class":"note","authority":0.6,"freshnessDays":365}],"explanation":"按项目目录归档"}'
        : '{"s":"手冲","p":"uses","o":"V60","conf":0.9,"s_class":"BrewMethod","ev":[{"src":"profile-sample","loc":"sample","quote":"V60 是手冲器具。"}]}\n{"s":"V60","p":"requires","o":"滤纸","conf":0.9,"ev":[{"src":"profile-sample","loc":"sample","quote":"V60 需要滤纸。"}]}'
      yield { type: 'text-delta', text }
      yield { type: 'usage', usage: { inputTokens: 10, outputTokens: 10 } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })(),
  }
}

test('Host Profile API：首次保存、强确认、目录规则与 Agent 草案', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-profile-host-'))
  const home = path.join(root, 'dsh-home')
  const vault = path.join(root, 'vault')
  fs.mkdirSync(home, { recursive: true })
  fs.mkdirSync(path.join(vault, 'notes', '项目-Alpha'), { recursive: true })
  fs.writeFileSync(path.join(vault, 'notes', '项目-Alpha', '方案.md'), '# 方案\n', 'utf8')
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
  assert.equal(initial.confirmPhraseRequired, false)
  assert.ok(initial.presets.some((preset) => preset.id === 'coffee'))
  const preset = await handleApi(ctx, 'profilePreset', { id: 'coffee' })
  const saved = await handleApi(ctx, 'saveProfile', {
    profile: { ...preset.profile, onboarding: { completed: true } },
    ontology: preset.ontology,
  })
  assert.equal(saved.profile.domain, '咖啡冲煮')
  assert.ok(fs.existsSync(path.join(vault, '.wiki', 'profile.json')))

  await assert.rejects(
    handleApi(ctx, 'saveProfile', { profile: saved.profile, ontology: saved.ontology }),
    /三步/,
  )
  const edited = await handleApi(ctx, 'saveProfile', {
    profile: saved.profile,
    ontology: saved.ontology,
    confirmPhrase: PROFILE_EDIT_CONFIRM_PHRASE,
  })
  assert.equal(edited.exists, true)

  const preview = await handleApi(ctx, 'notesRulesPreview', {
    policy: {
      default: 'note',
      rules: [{ match: '项目-*', class: 'note', authority: 0.6, freshnessDays: 365 }],
    },
  })
  const project = preview.classification.entries.find((entry) => entry.path === '项目-Alpha')
  assert.equal(project.authority, 0.6)
  assert.equal(project.freshnessDays, 365)

  const draft = await handleApi(ctx, 'notesRulesDraft', {})
  assert.equal(draft.policy.rules[0].match, '项目-*')
  assert.equal(draft.policy.rules[0].authority, 0.6)
  const before = fs.readFileSync(path.join(vault, '.wiki', 'notes-policy.yaml'), 'utf8')
  const draftAgain = await handleApi(ctx, 'notesRulesDraft', {})
  assert.equal(fs.readFileSync(path.join(vault, '.wiki', 'notes-policy.yaml'), 'utf8'), before)
  assert.equal(draftAgain.policy.rules[0].freshnessDays, 365)

  const savedRules = await handleApi(ctx, 'saveNotesRules', { policy: draft.policy })
  assert.equal(savedRules.saved, true)
  assert.equal(savedRules.notesPolicy.rules[0].authority, 0.6)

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
