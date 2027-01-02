import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { parseYamlLite, stringifyYamlLite } from '../yaml-lite.js'
import { readOntology, writeOntology } from '../ontology.js'

test('yaml-lite 支持中文类名与关系名往返', () => {
  const doc = {
    version: 1,
    classes: { Thing: { parent: null }, '项目': { parent: 'Thing' }, '系统模块': { parent: 'Thing' } },
    properties: { '属于项目': { domain: ['系统模块'], range: ['项目'], conflict: 'coexist' } },
  }
  const text = stringifyYamlLite(doc)
  assert.deepEqual(parseYamlLite(text), doc)
})

test('yaml-lite 特殊键名与保留字标量保真', () => {
  const doc = {
    '带 空格': { '引用"文献': { parent: 'Thing' } },
    '关系:含冒号#及空格': { doc: '123', conflict: 'coexist' },
    classes: { Thing: { parent: null }, 'A/B（测试）': { parent: 'Thing' } },
  }
  assert.deepEqual(parseYamlLite(stringifyYamlLite(doc)), doc)
  const scalars = ['true', 'false', 'null', '123', '-4.5', '', '普通中文', '带 空格 # 和 "引号" \\ 反斜杠']
  for (const value of scalars) assert.deepEqual(parseYamlLite(stringifyYamlLite({ value })), { value })
})

test('yaml-lite 只识别引号外注释，键与值的引号可含冒号/#，行内对象同样支持', () => {
  const doc = parseYamlLite([
    '# 顶部注释',
    'properties:',
    '  "属于 项目": {"引用文献": {doc: "a # b # c"}} # 行尾注释',
    '  uses: {domain: [Artifact], range: [Artifact], conflict: supersede}',
    "  '单引号键': 'it''s ok'",
    '  url: https://example.com/a#anchor',
    '',
  ].join('\n'))
  assert.deepEqual(doc.properties['属于 项目'], { '引用文献': { doc: 'a # b # c' } })
  assert.equal(doc.properties.uses.conflict, 'supersede')
  assert.equal(doc.properties['单引号键'], "it's ok")
  assert.equal(doc.properties.url, 'https://example.com/a#anchor')
})

test('writeOntology 写入前校验并可原子回读', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-wiki-ontology-'))
  try {
    const ontology = {
      version: 1,
      classes: { Thing: { parent: null }, '项目': { parent: 'Thing' }, '系统 模块': { parent: 'Thing' }, '引用"文献': { parent: 'Thing' } },
      properties: { '属于项目': { domain: ['系统 模块', '引用"文献'], range: ['项目'], conflict: 'coexist' } },
      invariants: ['every_claim_has_evidence'],
    }
    writeOntology(root, ontology)
    assert.deepEqual(readOntology(root), ontology)
    const dir = path.join(root, '.wiki')
    assert.equal(fs.existsSync(path.join(dir, 'ontology.yaml')), true)
    assert.deepEqual(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp')), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

test('writeOntology 校验失败时不覆盖旧本体且不留临时文件', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'llm-wiki-ontology-bad-'))
  try {
    const good = {
      version: 1,
      classes: { Thing: { parent: null }, '项目': { parent: 'Thing' } },
      properties: {},
      invariants: ['every_claim_has_evidence'],
    }
    writeOntology(root, good)
    const bad = { ...good, classes: { ...good.classes, broken: new Date() } }
    assert.throws(() => writeOntology(root, bad), /回读校验失败/)
    assert.deepEqual(readOntology(root), good)
    assert.deepEqual(fs.readdirSync(path.join(root, '.wiki')).filter((name) => name.endsWith('.tmp')), [])
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
