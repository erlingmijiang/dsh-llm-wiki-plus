// 摄入抽取适配器回归（2026-12-03 真实故障）：
// 推理模型把 maxTokens 全烧在 reasoning-delta 上，一个 text-delta 都没有，
// 于是流水线拿到空文本、0 条断言，却报「未解析出任何断言」。
// 这里覆盖：推理预算耗尽自动加预算、只推理无答案抛可操作错误、
// 散文/坏 JSON 带上下文修复重试、代码块容忍、模型显式声明空。
import test from 'node:test'
import assert from 'node:assert/strict'

import { makeIngestLlm, detectClaimsOutput, pickLowestEffort } from '../../host/llm-adapter.js'

const SOURCE = { rel: 'notes/【大模型】/过拟合.md', hash: 'sha256:test' }
const CHUNK = { index: 0, start: 0, end: 20, text: '过拟合指模型在训练集上表现过好。' }

function reasoningOnly(chars = 200) {
  return [
    { type: 'block-start', index: 0, blockType: 'reasoning' },
    { type: 'reasoning-delta', index: 0, text: 'x'.repeat(chars) },
    { type: 'block-end', index: 0, block: { type: 'reasoning', text: 'x'.repeat(chars) } },
    { type: 'finish', reason: { kind: 'max-tokens' } },
  ]
}

function textAnswer(text) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function textWithFinish(text, kind) {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 100, outputTokens: 20 } },
    { type: 'finish', reason: { kind } },
  ]
}

const JSONL = '{"s":"过拟合","p":"related_to","o":"泛化能力","conf":0.9,"ev":[{"src":"notes/x.md","loc":"chunk:0","quote":"过拟合指模型在训练集上表现过好。"}]}'

function scriptedCtx(steps, { withModelInfo = true } = {}) {
  const calls = []
  const queue = [...steps]
  const llm = {
    listProviders: async () => [{ id: 'p', name: 'P' }],
    listModels: async () => [{ id: 'm', name: 'M' }],
    stream(request) {
      calls.push(request)
      const chunks = queue.length ? queue.shift() : []
      return (async function* () { for (const chunk of chunks) yield chunk })()
    },
  }
  if (withModelInfo) {
    llm.resolveModelInfo = async () => ({
      provider: 'p',
      model: 'm',
      name: 'M',
      reasoning: { efforts: [{ id: 'high' }, { id: 'low' }] },
    })
  }
  return { ctx: { llm }, calls }
}

test('推理预算耗尽：自动加大预算重试，拿到 JSONL 后正常返回断言', async () => {
  const { ctx, calls } = scriptedCtx([reasoningOnly(3000), textAnswer(JSONL)])
  const llm = makeIngestLlm(ctx)
  const result = await llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] })

  assert.equal(result.claims.length, 1)
  assert.equal(result.claims[0].s, '过拟合')
  assert.equal(result.diagnostics.attempts, 2)
  assert.equal(result.diagnostics.outputKind, 'jsonl')
  assert.equal(calls.length, 2)
  assert.ok(calls[1].maxTokens > calls[0].maxTokens, '重试必须提高 token 预算')
  assert.equal(calls[0].reasoningEffort, 'low', '应自动选最低推理档，避免把预算烧在思考上')
  assert.equal(calls[0].promptTokens ?? 0, 0)
})

test('只有推理没有答案：抛可操作错误（LLM_NO_ANSWER），不再静默记 0 条', async () => {
  const { ctx, calls } = scriptedCtx([reasoningOnly(4000), reasoningOnly(4000)])
  const llm = makeIngestLlm(ctx)
  await assert.rejects(
    () => llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] }),
    (error) => {
      assert.equal(error.code, 'LLM_NO_ANSWER')
      assert.match(error.message, /只输出推理内容/)
      assert.match(error.message, /预算/)
      return true
    },
  )
  assert.equal(calls.length, 2)
})

test('散文输出：带「原文 + 上一次输出」修复重试一次，成功后返回断言', async () => {
  const prose = '过拟合通常意味着模型记住了训练集，泛化能力下降。'
  const { ctx, calls } = scriptedCtx([textAnswer(prose), textAnswer(JSONL)])
  const llm = makeIngestLlm(ctx)
  const result = await llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] })

  assert.equal(result.claims.length, 1)
  assert.equal(result.diagnostics.attempts, 2)
  assert.equal(result.diagnostics.outputKind, 'jsonl')
  assert.equal(calls.length, 2)
  const repairText = calls[1].messages.map((m) => m.content[0].text).join('\n')
  assert.match(repairText, /JSONL 修复器/)
  assert.match(repairText, /上一次输出/)
  assert.match(repairText, /过拟合通常意味着模型记住了训练集/, '修复请求必须带上上一次的输出')
  assert.match(repairText, /过拟合指模型在训练集上表现过好/, '修复请求必须仍带原文块')
})

test('散文两次都失败：返回 0 条 + 诊断（不抛错，交由流水线给准确文案）', async () => {
  const { ctx, calls } = scriptedCtx([textAnswer('只有一段散文。'), textAnswer('还是一段散文。')])
  const llm = makeIngestLlm(ctx)
  const result = await llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] })
  assert.equal(result.claims.length, 0)
  assert.equal(result.diagnostics.outputKind, 'prose')
  assert.equal(result.diagnostics.attempts, 2)
  assert.equal(calls.length, 2)
})

test('代码块包裹的 JSON 一次解析成功，不触发修复重试', async () => {
  const fenced = '```json\n' + JSONL + '\n```'
  const { ctx, calls } = scriptedCtx([textAnswer(fenced)])
  const llm = makeIngestLlm(ctx)
  const result = await llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] })
  assert.equal(result.claims.length, 1)
  assert.equal(result.diagnostics.attempts, 1)
  assert.equal(calls.length, 1)
})

test('模型显式声明空块：{"claims":[]} 视为合法空，不做修复重试', async () => {
  const { ctx, calls } = scriptedCtx([textAnswer('{"claims":[]}')])
  const llm = makeIngestLlm(ctx)
  const result = await llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] })
  assert.equal(result.claims.length, 0)
  assert.equal(result.diagnostics.declaredEmpty, true)
  assert.equal(result.diagnostics.outputKind, 'declared-empty')
  assert.equal(calls.length, 1)
})

test('抽取提示词包含 JSONL 小样本与「本块无断言」约定', async () => {
  const { ctx, calls } = scriptedCtx([textAnswer(JSONL)])
  const llm = makeIngestLlm(ctx)
  await llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] })
  const system = calls[0].messages[0].content[0].text
  assert.match(system, /正确示例/)
  assert.match(system, /"claims":\[\]/)
  assert.match(system, /禁止输出 markdown 代码块/)
})

test('模型没有推理能力声明时不传 reasoningEffort；有声明时挑最低档', async () => {
  const { ctx, calls } = scriptedCtx([textAnswer(JSONL)], { withModelInfo: false })
  await makeIngestLlm(ctx)({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] })
  assert.equal('reasoningEffort' in calls[0], false)

  assert.equal(pickLowestEffort([{ id: 'high' }, { id: 'medium' }]), 'medium')
  assert.equal(pickLowestEffort([{ id: 'minimal' }, { id: 'low' }]), 'minimal')
  assert.equal(pickLowestEffort([]), undefined)
})

test('detectClaimsOutput：区分 JSONL / 声明空 / 坏 JSON / 散文', () => {
  assert.equal(detectClaimsOutput(JSONL, SOURCE).kind, 'jsonl')
  assert.equal(detectClaimsOutput('{"claims":[]}', SOURCE).declaredEmpty, true)
  assert.equal(detectClaimsOutput('{"s": 坏掉的 json', SOURCE).kind, 'json-like-unparsable')
  assert.equal(detectClaimsOutput('这是一段散文。', SOURCE).kind, 'prose')
  const mixed = '说明：\n' + JSONL + '\n以上。'
  assert.equal(detectClaimsOutput(mixed, SOURCE).claims.length, 1, '散文包裹的 JSON 行也应能解析')
})

test('多模态：extract 请求里带 image block（图片随笔记一起发送）', async () => {
  const { ctx, calls } = scriptedCtx([textAnswer(JSONL)])
  const llm = makeIngestLlm(ctx)
  const ref = { attachmentId: 'att_img_1', mediaType: 'image/png', bytes: 12, width: 4, height: 4 }
  const result = await llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [], images: [{ ref, index: 0 }] })
  assert.equal(result.claims.length, 1)
  const content = calls[0].messages[1].content
  const imageBlocks = content.filter((b) => b.type === 'image')
  assert.equal(imageBlocks.length, 1)
  assert.equal(imageBlocks[0].attachment.attachmentId, 'att_img_1')
})

test('取消 signal：预取消直接拒绝，流中取消抛 SYNC_CANCELLED 且释放迭代器', async () => {
  const { ctx, calls } = scriptedCtx([textAnswer(JSONL)])
  const pre = new AbortController()
  pre.abort()
  await assert.rejects(
    () => makeIngestLlm(ctx, { signal: pre.signal })({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] }),
    (error) => error.code === 'SYNC_CANCELLED',
  )
  assert.equal(calls.length, 0, '已取消时不应发起模型请求')

  const controller = new AbortController()
  let iteratorClosed = false
  const ctx2 = {
    llm: {
      listProviders: async () => [{ id: 'p', name: 'P' }],
      listModels: async () => [{ id: 'm', name: 'M' }],
      stream(request) {
        assert.equal(request.signal, controller.signal, 'signal 必须传给 DSH LLM 流')
        return (async function* () {
          try {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            controller.abort()
            yield { type: 'finish', reason: { kind: 'aborted' } }
          } finally {
            iteratorClosed = true
          }
        })()
      },
    },
  }
  await assert.rejects(
    () => makeIngestLlm(ctx2, { signal: controller.signal })({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] }),
    (error) => error.code === 'SYNC_CANCELLED',
  )
  assert.equal(iteratorClosed, true, '取消时必须释放底层流迭代器')
})

test('输出截断（max-tokens）：抽取拒绝不完整输出并标记失败，不重试', async () => {
  const truncated = JSONL + '\n{"s":"不完整断言","p":"related_to","o":'
  const { ctx, calls } = scriptedCtx([textWithFinish(truncated, 'max-tokens')])
  const llm = makeIngestLlm(ctx)
  await assert.rejects(
    () => llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] }),
    (error) => {
      assert.equal(error.code, 'LLM_OUTPUT_TRUNCATED')
      assert.match(error.message, /输出被截断/)
      assert.match(error.message, /max-tokens/)
      assert.match(error.message, /阶段 extract/)
      return true
    },
  )
  assert.equal(calls.length, 1, '截断后不得自动重试')
})

test('输出截断：大纲与压缩阶段同样拒绝且不重试', async () => {
  const outline = scriptedCtx([textWithFinish('半截大纲', 'max-tokens')])
  await assert.rejects(
    () => makeIngestLlm(outline.ctx)({ phase: 'outline', source: SOURCE }),
    (error) => {
      assert.equal(error.code, 'LLM_OUTPUT_TRUNCATED')
      assert.match(error.message, /阶段 outline/)
      return true
    },
  )
  assert.equal(outline.calls.length, 1)

  const consolidate = scriptedCtx([textWithFinish('{"claims":[{"s":"A","p":"related_to","o":"B"},{"s":"A","p":', 'length')])
  await assert.rejects(
    () => makeIngestLlm(consolidate.ctx)({ phase: 'consolidate', source: SOURCE, priorClaims: [] }),
    (error) => {
      assert.equal(error.code, 'LLM_OUTPUT_TRUNCATED')
      assert.match(error.message, /阶段 consolidate/)
      return true
    },
  )
  assert.equal(consolidate.calls.length, 1)
})

test('抽取阶段：模型声明支持 off 时优先关闭长思考，其他阶段仍选最低档', async () => {
  const { ctx, calls } = scriptedCtx([textAnswer(JSONL), textAnswer('大纲')])
  ctx.llm.resolveModelInfo = async () => ({
    provider: 'p',
    model: 'm',
    name: 'M',
    reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] },
  })
  const llm = makeIngestLlm(ctx)
  await llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] })
  assert.equal(calls[0].reasoningEffort, 'off')
  await llm({ phase: 'outline', source: SOURCE })
  assert.equal(calls[1].reasoningEffort, 'low')
})

test('请求预算：默认采用模型声明的 defaultMaxTokens（抽取/压缩）', async () => {
  const { ctx, calls } = scriptedCtx([
    textAnswer(JSONL),
    textAnswer('{"claims":[],"digest":"摘要"}'),
  ])
  ctx.llm.resolveModelInfo = async () => ({
    provider: 'p',
    model: 'm',
    name: 'M',
    defaultMaxTokens: 128000,
    reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }] },
  })
  const llm = makeIngestLlm(ctx)
  await llm({ phase: 'extract', source: SOURCE, chunk: CHUNK, outline: '', classes: [] })
  await llm({ phase: 'consolidate', source: SOURCE, priorClaims: [] })
  assert.equal(calls[0].maxTokens, 128000)
  assert.equal(calls[1].maxTokens, 128000)
  assert.equal(calls[0].reasoningEffort, 'off')
})
