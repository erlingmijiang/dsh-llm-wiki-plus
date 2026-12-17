import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { ensureVault, vaultPaths } from '../store.js'
import { planIntake, applyIntake } from '../source-intake.js'
import { findEvidenceSource, listSourceFiles } from '../source-layout.js'
import { renderStudioPage } from '../../host/studio-page.js'

function tmp(tag) { return fs.mkdtempSync(path.join(os.tmpdir(), `wiki-${tag}-`)) }

test('四层目录：新库创建 notes/sources/wiki/.wiki，不创建 raw/assets', () => {
  const vault = tmp('layout')
  const P = ensureVault(vault)
  for (const dir of [P.notes, P.sources, P.wiki, P.dot]) assert.ok(fs.existsSync(dir), dir)
  assert.equal(fs.existsSync(P.rawAssets), false)
  assert.equal(fs.existsSync(P.rawSources), false)
})

test('sources 摄入：内容寻址、原件不动、notes 不复制成第二份', () => {
  const vault = tmp('intake-v2')
  ensureVault(vault)
  const outside = tmp('outside-v2')
  const source = path.join(outside, 'a.md')
  fs.writeFileSync(source, '# A\n唯一内容\n')
  const plan = planIntake(vault, [source])
  assert.equal(plan.items.length, 1)
  assert.match(plan.items[0].source, /^sources\/[0-9a-f]{16}\/a\.md$/)
  applyIntake(plan)
  assert.ok(fs.existsSync(source))
  assert.equal(planIntake(vault, [source]).duplicates.length, 1)
  fs.mkdirSync(path.join(vault, 'notes', '【Agent】智能体'), { recursive: true })
  fs.writeFileSync(path.join(vault, 'notes', '【Agent】智能体', 'n.md'), '# 笔记')
  const notesPlan = planIntake(vault, [path.join(vault, 'notes')])
  assert.equal(notesPlan.items.length, 0)
  assert.match(notesPlan.rejected[0].reason, /避免双份存储/)
})

test('raw/sources 旧库：未建 sources 时继续原地使用，证据 basename 可跨目录解析', () => {
  const vault = tmp('legacy-source')
  const P = vaultPaths(vault)
  fs.mkdirSync(P.rawSources, { recursive: true })
  fs.writeFileSync(path.join(P.rawSources, 'old.md'), '# 旧证据')
  const outside = tmp('legacy-out')
  const input = path.join(outside, 'new.md')
  fs.writeFileSync(input, '# 新证据')
  const plan = planIntake(vault, [input])
  assert.match(plan.items[0].source, /^raw\/sources\//)
  assert.equal(findEvidenceSource(vault, 'old.md'), 'raw/sources/old.md')
  assert.equal(listSourceFiles(vault).length, 1)
})

test('sources 嵌套证据：basename 能找到内容寻址副本', () => {
  const vault = tmp('evidence-v2')
  const dir = path.join(vault, 'sources', 'abcdef0123456789')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'paper.md'), '# paper')
  assert.equal(findEvidenceSource(vault, 'paper.md'), 'sources/abcdef0123456789/paper.md')
})

test('Studio 页面：轻入口、分类、健康、引导和图谱路由标记齐全', () => {
  const html = renderStudioPage()
  for (const marker of ['LLM Wiki', '笔记与分类', '同步健康', '新手引导', '人工审阅', 'review-list', 'onto-proposals', 'vault-card', 'studio-data', 'studio-settings', 'studio-ingest', 'candidate-list', '开始批量摄入', 'sync-model', 'review-ai-toggle', 'review-ai-model', 'sync-dirty', 'sync-stop', 'cancelNoteSync', 'changes-list', 'set-watch-notes', 'set-auto-ingest-save', '/__dsh-llm-wiki/graph', 'Obsidian 只挂载 notes/', '知识库设定（高级）', 'settings-profile', 'profile-edit-banner', 'profile-preset', 'profile-name', 'profile-classes', 'profile-relations', 'profile-generate', 'profile-model', 'profile-test', 'profile-save', 'getProfile', 'profileDraft', 'profileTestExtract', 'notes-rules-rows', 'notes-rules-agent', 'notes-rules-save', 'notesRulesDraft', 'saveNotesRules', 'notesRulesPreview', '我已知且确认修改本体规则所可能导致的潜在影响和风险', 'vault-card', 'settings-bar', 'bindSettingsAutoSave', 'settingsPayload', 'renderedEmpty', 'guide-hero', 'guide-ontology', 'guide-faq', 'guide-glossary', '.btn.primary:disabled', '知识空缺', '深入研究', 'unknownMap', 'unknownRefresh', 'unknownScan', 'unknownResearch', 'unknown-questions', 'unknown-structural', 'unknown-semantic', '扩展知识边界', 'unknown-expand-mode', 'unknown-expand-max', 'unknown-expand-depth', 'unknownExpansion', 'unknownExpand', 'unknownExpansionConfig', 'questionId: task.questionId', 'gapIds: task.gapIds']) {
    assert.ok(html.includes(marker), marker)
  }
  const nav = html.match(/<nav class="nav" id="nav">([\s\S]*?)<\/nav>/)?.[1]
  assert.ok(nav, '左侧导航必须存在')
  const navLabels = Array.from(nav.matchAll(/<button data-view="[^"]+"[^>]*>([^<]+)<\/button>/g), (match) => match[1])
  assert.deepEqual(navLabels, ['首页', '＋ 开始摄入', '知识空缺', '深入研究', '人工审阅', '同步健康', '笔记与分类', '主题导航', '新手引导', '⚙ 设置'])
  const vaultIndex = html.indexOf('id="vault-card"')
  const credentialsIndex = html.indexOf('id="cred-card"')
  const settingsIndex = html.indexOf('id="settings-panel"')
  assert.ok(vaultIndex >= 0 && vaultIndex < credentialsIndex && credentialsIndex < settingsIndex, '设置页顺序必须是知识库、Key、其余设置')
  for (const label of ['最大轮数', '最多来源', '检索工具', 'U深研模型', '最大深度', 'Token 预算', '输出长度（字）', '计划审批']) {
    assert.ok(html.includes(label), `高级设置字段缺少名称：${label}`)
  }
  assert.ok(html.includes('[hidden]{display:none!important}'), 'hidden 必须能覆盖 toolbar 的 display:flex')
  assert.ok(html.includes("$('rt-agent-options').hidden = unifuncs") && html.includes("$('rt-unifuncs-options').hidden = !unifuncs"), '两种研究后端的高级设置必须整体互斥')
  assert.ok(html.includes('清除所有（保留进行中）'), '清空所有必须明确保留进行中任务')
  assert.ok(!html.includes('http://127.0.0.1:60649'), '不能写死 DSH 端口')
  const script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  assert.doesNotThrow(() => new Function(script), 'Studio 内联脚本必须通过语法检查')
  assert.ok(html.includes('reviewAccept') && html.includes('approveOntologyProposal'), '人工审批必须保留在工作台')
  assert.ok(!html.includes('从笔记到证据，不必再维护两套仓库'), '旧首页宣传栏必须移除')
  assert.ok(!html.includes('id="settings-save"'), '设置保存按钮应移除，改为自动保存')
  assert.equal((html.match(/id="vault-card"/g) || []).length, 1, '当前知识库只能出现一次')
  assert.ok(html.indexOf('id="vault-card"') < html.indexOf('id="stats"'), '当前知识库必须在首页顶部')
  assert.ok(html.includes('empty && !rl.querySelector'), '空审阅队列必须防重复插入')
  assert.ok(!html.includes('默认摄入模型') && !html.includes('set-model'), '必须移除插件级默认模型设置')
  assert.ok(html.includes('current.textContent === msg'), '相同 toast 必须去重')
  assert.ok(html.includes('设置已自动保存'), '自动保存必须有浮窗提醒')
  assert.ok(!html.includes('settings-intro'), '设置页顶部自动保存说明栏必须移除')
  assert.equal((html.match(/<details open><summary>/g) || []).length, 10, '常见问题默认展开')
  assert.ok(html.includes('向下兼容') && html.includes('共生又互补'), 'Obsidian 关系必须强调兼容与互补')
  assert.ok(html.includes('summary::before'), '常见问题标题前要有小符号')
  assert.ok(html.includes('#view-home .grid{margin-top:26px}'), '首页知识库与统计卡要拉开间距')
  assert.ok(html.includes('grid-template-columns:190px minmax(0,1fr)'), '新手引导必须恢复左侧浮动目录')
  assert.ok(html.includes('.guide-toc{position:sticky;top:24px'), '左侧目录必须跟随滚动')
  assert.ok(html.includes('max-width:1680px') && html.includes('max-width:1380px'), '主内容应有居中留白，不铺满')
  const client = fs.readFileSync(new URL('../../../client.js', import.meta.url), 'utf8')
  assert.ok(client.includes("id: 'llm-wiki-plus:search'"), '顶部快速检索必须保留')
  assert.ok(client.includes("key: 'open-studio'") && client.includes('打开工作台'), '主面板含打开工作台入口')
  assert.ok(!client.includes("key: 'start-ingest'"), '与工作台重复的摄入按钮应移除')
  assert.ok(client.includes('新建') && client.includes('切换库 ('), '库管理（新建/打开/切换）应恢复')
  assert.ok(client.includes('快速检索在顶部工具栏'), '主面板提示快速检索位置')
  assert.ok(client.includes("name: 'conversation.composer.dock', id: 'llm-wiki-ingest'"), '摄入 dock 必须保留')
})
