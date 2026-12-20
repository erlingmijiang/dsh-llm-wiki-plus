// 瞬时错误自动重试回归（2026-12-20 真实故障）：
// aliyun/qwen4-max 通道 ECONNRESET 每 5-15 分钟一次、偶发 429 TPM 窗口限流，
// 此前一次抖动就把整条摄入判失败（失败率 ~70%）。覆盖：
// ①ECONNRESET 后自动重试成功；②永久错误（余额不足）不重试；③错误分类器。
import test from 'node:test'
import assert from 'node:assert/strict'

import { makeIngestLlm, transientLlmErrorKind } from '../../host/llm-adapter.js'

const SOURCE = { rel: 'notes/【大模型】/过拟合.md', hash: 'sha256:test' }
const CHUNK = { index: 0, start: 0, end: 20, text: '过拟合指模型在训练集上表现过好。' }
const JSONL = '{"s":"过拟合","p":"related_to","o":"泛化能力","conf":0.9,"ev":[{"src":"notes/x.md","loc":"chunk:0","quote":"过拟合指模型在训练集上表现过好。"}]}'

function textAnswer(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function errorFinish(message) {
  return [{ type: 'finish', reason: { kind: 'error', failure: { message } } }]
}

function scriptedCtx(steps) {
  const calls = []
  const queue = [...steps]
  const llm = {
    listProviders: async () => [{ id: 'p', name: 'P' }],
    listModels: async () => [{ id: 'm', name: 'M' }],
    resolveModelInfo: async () => ({ provider: 'p', model: 'm', name: 'M', reasoning: { efforts: [{ id: 'low' }] } }),
    stream(request) {
      calls.push(request)
      const chunks = queue.length ? queue.shift() : []
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  return { ctx: { llm }, calls }
}

test('ECONNRESET 瞬时网络错误：自动重试一次后成功（真实错误文案）', async () => {
  const { ctx, calls } = scriptedCtx([
    errorFinish('Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET)'),
    textAnswer(JSONL),
  ])
  const llm = makeIngestLlm(ctx)
  const result = await llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] })
  assert.equal(result.claims.length, 1)
  assert.equal(calls.length, 2, '首次 ECONNRESET 后应自动重试一次')
})

test('永久错误（Insufficient Balance）：不重试，直接失败', async () => {
  const { ctx, calls } = scriptedCtx([
    errorFinish('Insufficient Balance'),
    textAnswer(JSONL),
  ])
  const llm = makeIngestLlm(ctx)
  await assert.rejects(
    llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] }),
    /Insufficient Balance/,
  )
  assert.equal(calls.length, 1, '余额不足不应重试')
})

test('瞬时错误分类器：网络/配额/永久/取消', () => {
  assert.equal(transientLlmErrorKind(Object.assign(new Error('x'), { code: 'ECONNRESET' })), 'net')
  assert.equal(transientLlmErrorKind(new Error('LLM 调用失败：Connection error.: Client network socket disconnected before secure TLS connection was established (ECONNRESET)')), 'net')
  assert.equal(transientLlmErrorKind(new Error('LLM 调用失败：429: {"message":"Allocated quota exceeded","type":"insufficient_quota","code":"insufficient_quota"}')), 'quota')
  assert.equal(transientLlmErrorKind(new Error('LLM 调用失败：503: The service is temporarily unavailable')), 'quota')
  assert.equal(transientLlmErrorKind(new Error('LLM 调用失败：Insufficient Balance')), null)
  assert.equal(transientLlmErrorKind(new Error('LLM 调用失败：401 Unauthorized')), null)
  assert.equal(transientLlmErrorKind(Object.assign(new Error('同步已停止'), { code: 'SYNC_CANCELLED' })), null)
  assert.equal(transientLlmErrorKind(null), null)
})
