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
    '@deepseek-ai/dsh-tool-workflow',
    '@deepseek-ai/dsh-tool-ask-user',
  ]) {
    assert.ok(yml.includes(marker), `预设缺少委托能力：${marker}`)
  }
})

test('系统提示词：引导 Agent 直接用 wiki_* 工具与子代理，不走网页接口或自写后台脚本', () => {
  const source = fs.readFileSync(path.join(root, 'index.js'), 'utf8')
  for (const marker of [
    '不要通过 terminal/curl 操作 Studio 网页接口',
    'wiki_ingest_batch',
    'wiki_jobs',
    'subagent / Agent Teams',
    '自动把可转换材料生成 temp 缓存',
  ]) {
    assert.ok(source.includes(marker), `系统提示词缺少工作流规则：${marker}`)
  }
})
