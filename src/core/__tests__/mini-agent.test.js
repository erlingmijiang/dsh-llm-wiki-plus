// 插件内子智能体：工具调用循环。
import test from 'node:test'
import assert from 'node:assert/strict'
import { runToolAgent } from '../../host/mini-agent.js'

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
