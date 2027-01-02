import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = path.join(import.meta.dirname, '..', '..', '..')

test('LLM Wiki 管家预设：具备 subagent / Agent Teams 委托工具', () => {
  const yml = fs.readFileSync(path.join(root, 'cordis.patch.yml'), 'utf8')
  for (const marker of [
    '@deepseek-ai/dsh-tool-subagent-control',
    'toolName: subagent',
    'toolName: subagent_fork',
    '@deepseek-ai/dsh-tool-ask-user',
    '@deepseek-ai/dsh-progress-updates',
    'leader',
    'worker',
  ]) {
    assert.ok(yml.includes(marker), `预设缺少委托能力：${marker}`)
  }
  for (const removed of ['@deepseek-ai/dsh-workflow-ptc', '@deepseek-ai/dsh-tool-workflow', 'workflowEngine']) {
    assert.ok(!yml.includes(removed), `DSH 0.4 已移除的能力不得残留：${removed}`)
  }
})

test('系统提示词：引导 Agent 直接用 wiki_* 工具与子代理，不走网页接口或自写后台脚本', () => {
  const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  for (const marker of [
    '不要通过 terminal/curl 操作 Studio 网页接口',
    'wiki_ingest_batch',
    'wiki_jobs',
    'subagent / Agent Teams',
    '你是 leader',
    '禁止再使用本地自动转码',
    'workerTasks',
    '不允许创建只负责监控队列的 worker',
    'PDF 与 .scroll.html 直接入队',
    '不强制转 Markdown',
    'p.N',
    'notes/ 正式笔记',
    'notes 目录规则已递归生效',
  ]) {
    assert.ok(source.includes(marker), `系统提示词缺少工作流规则：${marker}`)
  }
})

test('Studio 目录读取规则：支持递归通配忽略与自定义类别输入', () => {
  const html = fs.readFileSync(path.join(root, 'src', 'host', 'studio-page.html'), 'utf8')
  for (const marker of [
    'notes-rule-class-options',
    '类别（可自定义）',
    'notes-rules-default',
    '**/*.json',
    '*.py',
    '后写规则优先',
  ]) {
    assert.ok(html.includes(marker), `目录规则 UI 缺少：${marker}`)
  }
  const index = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  for (const marker of ['任意目录下同名文件', '可自定义任意类别名']) {
    assert.ok(index.includes(marker), `目录规则 Agent 草案提示缺少：${marker}`)
  }
})

test('本地自动转码入口已移除（后端工具与 Studio 摄入页）', () => {
  const index = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  const studio = fs.readFileSync(path.join(root, 'src', 'host', 'studio-page.html'), 'utf8')
  for (const banned of ['convertDocument', 'convertStatus', 'materialMode', 'runDocumentConversion', 'convertMaterialToCache']) {
    assert.ok(!index.includes(banned), `index.js 不得残留本地转码入口：${banned}`)
  }
  for (const banned of ['needs-convert-all', 'convertDocument', 'convertStatus', '自动转换']) {
    assert.ok(!studio.includes(banned), `Studio 摄入页不得残留本地转码入口：${banned}`)
  }
})

test('缓存 Markdown 机制已从底层移除（无 material-cache / save_markdown / temp 回写）', () => {
  const index = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  for (const removed of ['wiki_material', 'save_markdown', 'render_pages', 'material-cache', 'material-converter', 'prepare-material-cache']) {
    assert.ok(!index.includes(removed), `index.js 不得残留缓存链路：${removed}`)
  }
  for (const removed of ['material-cache.js', 'material-converter.js']) {
    assert.equal(fs.existsSync(path.join(root, 'src', 'core', removed)) || fs.existsSync(path.join(root, 'src', 'host', removed)), false)
  }
  assert.equal(fs.existsSync(path.join(root, 'scripts', 'prepare-material-cache.py')), false)
  assert.ok(fs.existsSync(path.join(root, 'scripts', 'read-pdf-source.py')), '应使用新的 PDF 直读脚本')
  assert.ok(fs.existsSync(path.join(root, 'scripts', 'read-scroll-source.py')), '应使用新的 Scrollcase 直读脚本')
  assert.ok(fs.existsSync(path.join(root, 'src', 'core', 'page-source.js')))
  assert.ok(fs.existsSync(path.join(root, 'src', 'host', 'scroll-source.js')))
})
