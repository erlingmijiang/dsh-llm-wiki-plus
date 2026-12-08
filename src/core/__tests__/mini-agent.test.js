// 插件内子智能体：工具调用循环 + 文档转换工具。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { runToolAgent } from '../../host/mini-agent.js'
import { buildConversionTools, isConvertibleDocument, findPython, extractDocumentText } from '../../host/doc-converter.js'

function tempDir(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-mini-agent-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

function fakeCtx(sequence) {
  let call = 0
  return {
    llm: {
      async *stream() {
        const steps = sequence[Math.min(call, sequence.length - 1)]
        call++
        for (const chunk of steps) yield chunk
      },
    },
  }
}

test('mini-agent：工具调用 → 工具结果回灌 → 文本收尾', async () => {
  const ctx = fakeCtx([
    [
      { type: 'tool-call-delta', id: 'c1', name: 'doc_outline', argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    [
      { type: 'text-delta', text: '转换完成' },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
  ])
  const seen = []
  const result = await runToolAgent(ctx, {
    provider: 'p', model: 'm', system: 'sys',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'go' }] }],
    tools: [{ name: 'doc_outline', description: 'x', parameters: { type: 'object', properties: {} } }],
    handlers: { doc_outline: () => { seen.push('called'); return { ok: 1 } } },
    maxSteps: 4,
  })
  assert.equal(result.text, '转换完成')
  assert.equal(result.steps, 2)
  assert.deepEqual(seen, ['called'])
  assert.equal(result.toolCalls[0].name, 'doc_outline')
})

test('mini-agent：工具抛错会回灌 isError，循环继续', async () => {
  const ctx = fakeCtx([
    [
      { type: 'tool-call-delta', id: 'c1', name: 'boom', argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    [{ type: 'text-delta', text: '已处理错误' }, { type: 'finish', reason: { kind: 'stop' } }],
  ])
  const result = await runToolAgent(ctx, {
    provider: 'p', model: 'm',
    messages: [],
    tools: [{ name: 'boom', description: 'x', parameters: { type: 'object', properties: {} } }],
    handlers: { boom: () => { throw new Error('炸了') } },
  })
  assert.equal(result.text, '已处理错误')
  assert.equal(result.toolCalls[0].isError, true)
})

test('文档转换工具：outline / 分段 read / write_markdown 落 sources', (t) => {
  const vault = tempDir(t)
  const extraction = { type: 'pdf', hash: 'abc123', units: ['第一页', '第二页', '第三页'] }
  const { tools, handlers, state } = buildConversionTools({ vaultRoot: vault, inputRel: 'notes/x.pdf', extraction })
  assert.deepEqual(tools.map((x) => x.name), ['doc_outline', 'doc_read', 'write_markdown'])
  assert.equal(handlers.doc_outline().unitCount, 3)
  const read = handlers.doc_read({ start: 2, end: 3 })
  assert.match(read.text, /第二页/)
  assert.match(read.text, /第三页/)
  assert.equal(read.end, 3)
  const saved = handlers.write_markdown({ markdown: '# 标题\n\n正文' })
  assert.equal(saved.relativePath, 'sources/abc123/x.md')
  assert.ok(fs.existsSync(saved.absolutePath))
  const text = fs.readFileSync(saved.absolutePath, 'utf8')
  assert.match(text, /untrusted: true/)
  assert.match(text, /converted_from: notes\/x.pdf/)
  assert.equal(state.output.relativePath, saved.relativePath)
  handlers.write_markdown({ markdown: '追加一段', mode: 'append' })
  const appended = fs.readFileSync(saved.absolutePath, 'utf8')
  assert.match(appended, /追加一段/)
  assert.match(appended, /# 标题/, '追加不应丢原内容')
})

test('文档类型判定', () => {
  for (const ext of ['pdf', 'pptx', 'docx', 'epub']) assert.equal(isConvertibleDocument(`a.${ext}`), true)
  assert.equal(isConvertibleDocument('a.png'), false)
})

test('Python 抽取 docx 正文（无 Python 时跳过）', async (t) => {
  const python = await findPython()
  if (!python) { t.skip('没有可用 Python'); return }
  const vault = tempDir(t)
  const docxPath = path.join(vault, 'sample.docx')
  const script = [
    'from docx import Document',
    'd = Document()',
    'd.add_heading("测试标题", level=1)',
    'd.add_paragraph("这是第一段正文。")',
    'd.save(r"' + docxPath.replace(/\\/g, '\\\\') + '")',
  ].join('\n')
  const created = spawnSync(python, ['-c', script], { encoding: 'utf8' })
  if (created.status !== 0) { t.skip('无法创建 docx：' + (created.stderr || '')); return }
  const extraction = await extractDocumentText({ vaultRoot: vault, inputAbs: docxPath })
  assert.equal(extraction.type, 'docx')
  assert.ok(extraction.units.some((u) => u.includes('测试标题')))
  assert.ok(extraction.units.some((u) => u.includes('这是第一段正文')))
})
