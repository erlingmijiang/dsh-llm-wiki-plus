// 插件自带的极简工具调用 Agent（与 DSH 官方 subagents 无关）。
// 用途：在 Host 插件内部跑一个「模型选工具 → 插件执行 → 结果回灌 → 继续」的循环，
// 绕开 Host 拿不到 agents/subagents 的限制。只支持文本 + 工具调用，不建会话、不碰 DSH 代理。
import { randomUUID } from 'node:crypto'

function parseArgs(text) {
  try { return JSON.parse(text || '{}') } catch { return {} }
}

/**
 * 一次模型调用：返回文本、工具调用与结束原因。
 * @param {object} ctx Host 上下文（需 ctx.llm）
 */
export async function streamOnce(ctx, { provider, model, system, messages, tools, maxTokens = 8000, reasoningEffort, signal, purpose = 'wiki-mini-agent' }) {
  const request = { provider, model, messages, maxTokens, purpose }
  if (system) request.system = system
  if (Array.isArray(tools) && tools.length) request.tools = tools
  if (reasoningEffort) request.reasoningEffort = reasoningEffort
  if (signal) request.signal = signal
  let text = ''
  let finishReason = null
  let usage = null
  const calls = new Map()
  const order = []
  for await (const chunk of ctx.llm.stream(request)) {
    if (chunk.type === 'text-delta') text += chunk.text
    else if (chunk.type === 'usage') usage = chunk.usage ?? null
    else if (chunk.type === 'tool-call-delta') {
      const id = String(chunk.id ?? randomUUID())
      if (!calls.has(id)) { calls.set(id, { id, name: chunk.name ?? '', arguments: '' }); order.push(id) }
      const rec = calls.get(id)
      if (chunk.name) rec.name = chunk.name
      if (chunk.argumentsDelta) rec.arguments += chunk.argumentsDelta
    } else if (chunk.type === 'block-end') {
      const block = chunk.block
      if (block?.type === 'tool-call') {
        const id = String(block.id ?? randomUUID())
        if (!calls.has(id)) { calls.set(id, { id, name: block.name ?? '', arguments: block.arguments ?? '' }); order.push(id) }
        else {
          const rec = calls.get(id)
          if (block.name) rec.name = block.name
          if (block.arguments) rec.arguments = block.arguments
        }
      }
    } else if (chunk.type === 'finish') {
      finishReason = chunk.reason?.kind ?? 'unknown'
      if (chunk.reason?.kind === 'error') throw new Error(`模型调用失败：${chunk.reason.failure?.message ?? 'unknown'}`)
      if (chunk.reason?.kind === 'aborted') throw new Error(`模型调用被取消：${chunk.reason.failure?.message ?? 'aborted'}`)
    }
  }
  return { text, toolCalls: order.map((id) => calls.get(id)).filter((c) => c.name), finishReason, usage }
}

/**
 * 跑一个工具调用循环。
 * @param {object} opts
 *   ctx, provider, model, system, messages, tools, handlers, maxSteps, maxTokens,
 *   reasoningEffort, signal, purpose, onEvent
 * @returns {Promise<{text:string, steps:number, toolCalls:Array}>}
 */
export async function runToolAgent(ctx, opts = {}) {
  const {
    provider, model, system, messages = [], tools = [], handlers = {},
    maxSteps = 20, maxTokens = 8000, reasoningEffort, signal, purpose = 'wiki-mini-agent', onEvent = null,
  } = opts
  const history = messages.map((m) => ({ ...m }))
  const executed = []
  if (!Array.isArray(tools) || !tools.length) throw new Error('子智能体需要至少一个工具')
  for (let step = 1; step <= maxSteps; step++) {
    if (signal?.aborted) throw new Error('子智能体已取消')
    const result = await streamOnce(ctx, { provider, model, system, messages: history, tools, maxTokens, reasoningEffort, signal, purpose })
    onEvent?.({ type: 'assistant', step, text: result.text, toolCalls: result.toolCalls.map((c) => ({ name: c.name, arguments: c.arguments })) })
    if (!result.toolCalls.length) {
      return { text: result.text, steps: step, toolCalls: executed }
    }
    history.push({
      role: 'assistant',
      content: [
        ...(result.text ? [{ type: 'text', text: result.text }] : []),
        ...result.toolCalls.map((call) => ({ type: 'tool-call', id: call.id, name: call.name, arguments: call.arguments })),
      ],
      source: { kind: 'model', provider, model },
    })
    for (const call of result.toolCalls) {
      const handler = handlers[call.name]
      let output = ''
      let isError = false
      const args = parseArgs(call.arguments)
      try {
        if (typeof handler !== 'function') throw new Error(`未知工具：${call.name}`)
        output = await handler(args)
        if (output === undefined || output === null) output = ''
        if (typeof output !== 'string') output = JSON.stringify(output)
      } catch (error) {
        isError = true
        output = `工具执行失败：${error.message}`
      }
      executed.push({ step, name: call.name, arguments: args, isError })
      onEvent?.({ type: 'tool', step, name: call.name, isError })
      history.push({
        role: 'tool',
        source: { kind: 'tool', callId: call.id },
        toolCallId: call.id,
        isError,
        content: [{ type: 'text', text: String(output).slice(0, 20000) }],
      })
    }
  }
  throw new Error(`子智能体超过最大步数 ${maxSteps}`)
}
