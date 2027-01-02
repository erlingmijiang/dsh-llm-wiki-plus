// DSH LLM 适配器：把 ctx.llm 包装成摄入流水线能用的 llm 函数。
// 复用 DSH 的模型配置（provider + model + 凭据），不自己管 API Key。
//
// 2026-12-03 修复（v0.11.2）：此前在推理模型上，抽取阶段把 maxTokens 全烧在
// reasoning-delta 上、一个 text-delta 都没有，导致「0 条断言」被当成成功并报
// 「未解析出任何断言」。现在：①抽取/压缩降低推理强度并给足预算；②只有推理
// 没有答案时自动加预算重试，仍失败则抛出可操作的错误（而不是记成 0 条成功）；
// ③输出类型检测 + 带上下文的一次修复重试；④模型显式声明「本块无断言」。
//
// 2026-12-20 修复（v0.1.24）：LLM 调用层此前对瞬时网络错误（ECONNRESET 等）与
// 429/配额窗口限流没有任何重试，一次抖动就把整条摄入判失败（实测失败率 ~70%）。
// 现在 streamOnce 对瞬时错误自动重试最多 3 次：网络类退避 5/15/30s，
// 限流/配额/5xx 类 4 倍退避；余额不足/认证/取消等永久错误不重试。

// 2026-12-23：本地模型生成慢，180s 会在正常长块上误超时；默认放宽到 10 分钟。
// 可用 opts.streamTimeoutMs 或环境变量 WIKI_INGEST_STREAM_TIMEOUT_MS 覆盖。
const DEFAULT_STREAM_TIMEOUT_MS = 600000
const DEFAULT_EXTRACT_MAX_TOKENS = 8192
const MAX_RETRY_MAX_TOKENS = 16384
const MAX_REQUEST_MAX_TOKENS = 1048576
const REPAIR_INPUT_LIMIT = 2000
// 输出中断检测：DSH 流结束原因里表示「输出被截断」的取值（不同 provider 命名不同）。
const TRUNCATED_FINISH_REASONS = new Set(['max-tokens', 'max_tokens', 'max-output-tokens', 'length'])

/** finish_reason 是否说明模型输出被截断（未完整生成）。 */
export function isTruncatedFinishReason(reason) {
  return TRUNCATED_FINISH_REASONS.has(String(reason ?? '').toLowerCase())
}

function truncationError(phase, result, attempts = 1) {
  const finish = result?.finishReason ?? result?.diagnostics?.finishReason ?? 'unknown'
  const maxTokens = result?.diagnostics?.maxTokens ?? null
  const error = new Error(
    `LLM 输出被截断（finish=${finish}${maxTokens ? `，maxTokens=${maxTokens}` : ''}，阶段 ${phase}）：`
    + '不完整输出已拒绝，未写入知识库。请换用输出预算更大的模型或减小分块后重试',
  )
  error.code = 'LLM_OUTPUT_TRUNCATED'
  error.diagnostics = { ...(result?.diagnostics ?? {}), finishReason: finish, attempts }
  return error
}

/** 低推理强度优先级：抽取是格式化任务，不需要长推理，避免把预算烧在思考上。 */
const EFFORT_PREFERENCE = ['minimal', 'none', 'low', 'medium', 'high']

function normalizeStreamTimeoutMs(value, fallback = DEFAULT_STREAM_TIMEOUT_MS) {
  const n = Number(value)
  return Number.isFinite(n) && n >= 1000 ? Math.round(n) : fallback
}

/**
 * 创建一个摄入用 llm 函数。
 * @param ctx   Host cordis 上下文（inject: ['llm']）
 * @param opts.model   {provider, model}，不给则用 DSH 默认
 * @param opts.reasoningEffort 强制推理强度（默认按模型能力自动选最低档）
 * @param opts.maxTokens 抽取/压缩阶段预算覆盖（默认取模型声明的 defaultMaxTokens，无声明时 8192）
 * @param opts.streamTimeoutMs 单次 LLM 调用的超时（默认 10 分钟；也可用环境变量 WIKI_INGEST_STREAM_TIMEOUT_MS）
 * @param opts.purpose 调用目的（日志用）
 */
export function makeIngestLlm(ctx, opts = {}) {
  if (!ctx.llm) {
    throw new Error('ctx.llm 不可用：请在 inject 里声明 llm')
  }
  const purpose = opts.purpose ?? 'wiki-ingest'
  const explicitBudget = opts.maxTokens === undefined || opts.maxTokens === null
    ? null
    : normalizeBudget(opts.maxTokens, DEFAULT_EXTRACT_MAX_TOKENS)
  const envTimeoutMs = normalizeStreamTimeoutMs(process.env.WIKI_INGEST_STREAM_TIMEOUT_MS)
  const streamTimeoutMs = normalizeStreamTimeoutMs(opts.streamTimeoutMs, envTimeoutMs)
  const profile = opts.profile ?? null
  const signal = opts.signal ?? null
  const modelInfoCache = new Map()

  async function modelInfoFor(provider, model) {
    const key = `${provider}::${model}`
    if (modelInfoCache.has(key)) return modelInfoCache.get(key)
    let info = null
    try {
      info = await ctx.llm.resolveModelInfo?.(provider, model) ?? null
    } catch {
      info = null
    }
    modelInfoCache.set(key, info)
    return info
  }

  async function budgetFor(provider, model) {
    if (explicitBudget !== null) return explicitBudget
    const info = await modelInfoFor(provider, model)
    const cap = Number(info?.defaultMaxTokens)
    if (Number.isFinite(cap) && cap >= 1024) return normalizeBudget(cap, DEFAULT_EXTRACT_MAX_TOKENS)
    return DEFAULT_EXTRACT_MAX_TOKENS
  }

  async function effortFor(provider, model, phase) {
    if (opts.reasoningEffort) return opts.reasoningEffort
    const info = await modelInfoFor(provider, model)
    const efforts = Array.isArray(info?.reasoning?.efforts) ? info.reasoning.efforts : []
    // 抽取是格式化任务：模型声明支持 off 时必须明确关闭长思考，避免思考把输出预算烧光。
    if (phase === 'extract' && efforts.some((e) => String(e?.id ?? '').toLowerCase() === 'off')) return 'off'
    // 拿不到能力信息就不传 effort，交给 provider 默认值，避免请求被拒。
    return pickLowestEffort(efforts)
  }

  return async function llm({ phase, source, chunk, outline, priorClaims, classes, images }) {
    throwIfAborted(signal)
    const provider = opts.model?.provider ?? await defaultProvider(ctx)
    const model = opts.model?.model ?? await defaultModel(ctx, provider)
    const effort = await effortFor(provider, model, phase)
    const requestBudget = await budgetFor(provider, model)
    const media = normalizeImages(images)
    const stream = (messages, maxTokens, reasoningEffort) => streamOnce(ctx, {
      provider, model, messages, maxTokens, reasoningEffort, purpose, signal, timeoutMs: streamTimeoutMs,
    })

    if (phase === 'outline') {
      const result = await stream(buildMessages({ phase, source, profile }), 4096, effort)
      if (isTruncatedFinishReason(result.finishReason)) throw truncationError('outline', result)
      return {
        outline: result.text.trim(),
        promptTokens: result.promptTokens,
        completionTokens: result.completionTokens,
        seenTypes: result.seenTypes,
        diagnostics: result.diagnostics,
      }
    }

    if (phase === 'consolidate') {
      const first = await stream(buildMessages({ phase, source, priorClaims, outline, profile }), requestBudget, effort)
      if (isTruncatedFinishReason(first.finishReason)) throw truncationError('consolidate', first)
      const parsed = firstParsedConsolidate(first.text)
      return {
        claims: parsed?.claims ?? [],
        digest: String(parsed?.digest ?? ''),
        raw: first.text,
        promptTokens: first.promptTokens,
        completionTokens: first.completionTokens,
        seenTypes: first.seenTypes,
        diagnostics: { ...first.diagnostics, attempts: 1 },
      }
    }

    // extract 阶段：解析 JSONL 断言；对「只有推理没有答案」和「输出不是 JSONL」分别兜底。
    let attempts = 0
    let totalPromptTokens = 0
    let totalCompletionTokens = 0
    const tally = (result) => {
      totalPromptTokens += result.promptTokens ?? 0
      totalCompletionTokens += result.completionTokens ?? 0
      return result
    }
    let last = tally(await stream(buildMessages({ phase, source, chunk, outline, priorClaims, classes, images: media, profile }), requestBudget, effort))
    throwIfAborted(signal)
    attempts++
    // 只推理没有文本答案时走既有「加大预算重试」路径；一旦有文本回答却被截断，立即判失败不重试。
    if (isTruncatedFinishReason(last.finishReason) && (last.text.trim() || !(last.reasoningChars > 0))) {
      throw truncationError('extract', last, attempts)
    }
    let detection = detectClaimsOutput(last.text, source)

    if (!last.text.trim() && last.reasoningChars > 0) {
      // 预算被推理吃光：加大预算再试一次（推理强度已是最低档，这里只加钱）。
      const retryBudget = requestBudget >= MAX_RETRY_MAX_TOKENS
        ? requestBudget
        : Math.min(MAX_RETRY_MAX_TOKENS, Math.max(requestBudget * 2, requestBudget + 4096))
      const retry = tally(await stream(buildMessages({ phase, source, chunk, outline, priorClaims, classes, images: media, profile }), retryBudget, effort))
      throwIfAborted(signal)
      attempts++
      last = retry
      if (isTruncatedFinishReason(last.finishReason) && (last.text.trim() || !(last.reasoningChars > 0))) {
        throw truncationError('extract', last, attempts)
      }
      detection = detectClaimsOutput(last.text, source)
      if (!last.text.trim()) {
        const error = new Error(
          `模型只输出推理内容、没有给出答案（推理 ${last.reasoningChars} 字，finish=${last.finishReason}，`
          + `预算 ${requestBudget}→${retryBudget} tokens）。已自动加大预算重试 1 次仍失败：`
          + '请换用非推理模型，或在模型设置里降低推理强度后重试。'
        )
        error.code = 'LLM_NO_ANSWER'
        error.diagnostics = { ...last.diagnostics, attempts }
        throw error
      }
    }

    if (detection.claims.length === 0 && !detection.declaredEmpty && last.text.trim()) {
      // 有文字但没有可解析断言（散文/表格/坏 JSON）：带着「原文 + 上一次输出」再修一次。
      const repair = tally(await stream(buildRepairMessages({ source, chunk, previous: last.text, images: media, profile }), requestBudget, effort))
      throwIfAborted(signal)
      attempts++
      if (isTruncatedFinishReason(repair.finishReason) && (repair.text.trim() || !(repair.reasoningChars > 0))) {
        throw truncationError('extract', repair, attempts)
      }
      const repaired = detectClaimsOutput(repair.text, source)
      if (repaired.claims.length > 0 || repaired.declaredEmpty) {
        last = repair
        detection = repaired
      }
    }

    return {
      claims: detection.claims,
      raw: last.text,
      promptTokens: totalPromptTokens,
      completionTokens: totalCompletionTokens,
      seenTypes: last.seenTypes,
      diagnostics: {
        ...last.diagnostics,
        attempts,
        outputKind: detection.kind,
        declaredEmpty: detection.declaredEmpty,
      },
    }
  }
}

function cancelledError() {
  const error = new Error('同步已停止（当前模型请求已取消）')
  error.code = 'SYNC_CANCELLED'
  return error
}

function throwIfAborted(signal) {
  if (signal?.aborted) throw cancelledError()
}

/** 瞬时错误分类：net=网络中断，quota=限流/配额窗口/5xx；永久错误（余额/认证/取消）返回 null。 */
const TRANSIENT_NET_CODES = new Set(['ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'])
const TRANSIENT_NET_RE = /ECONNRESET|ETIMEDOUT|ECONNREFUSED|EAI_AGAIN|EPIPE|ENOTFOUND|Connection error|socket disconnected|socket hang up|fetch failed|network error/i
const TRANSIENT_QUOTA_RE = /\b429\b|quota exceeded|insufficient_quota|rate limit|too many requests|\b50[0234]\b|overloaded/i
const TRANSIENT_RETRY_DELAYS_MS = [5000, 15000, 30000]

export function transientLlmErrorKind(err) {
  if (!err || err.code === 'SYNC_CANCELLED') return null
  const msg = String(err.message ?? '')
  if (/Insufficient Balance|余额不足/i.test(msg)) return null
  if (TRANSIENT_NET_CODES.has(err.code) || TRANSIENT_NET_RE.test(msg)) return 'net'
  if (TRANSIENT_QUOTA_RE.test(msg)) return 'quota'
  return null
}

/** 瞬时错误自动重试包装：网络类退避 5/15/30s，限流/配额类 4 倍退避；永久错误直接抛出。 */
async function streamOnce(ctx, args) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await streamOnceRaw(ctx, args)
    } catch (err) {
      const kind = transientLlmErrorKind(err)
      if (args?.signal?.aborted || err?.code === 'SYNC_CANCELLED' || !kind || attempt >= TRANSIENT_RETRY_DELAYS_MS.length) throw err
      const delay = TRANSIENT_RETRY_DELAYS_MS[attempt] * (kind === 'quota' ? 4 : 1)
      await new Promise((resolve) => setTimeout(resolve, delay))
      throwIfAborted(args?.signal)
    }
  }
}

/** 固定格式的一次流式调用，收集文本、推理量、结束原因与诊断。 */
async function streamOnceRaw(ctx, { provider, model, messages, maxTokens, reasoningEffort, purpose, signal, timeoutMs }) {
  const request = { provider, model, messages, purpose }
  if (Number.isFinite(maxTokens) && maxTokens > 0) request.maxTokens = maxTokens
  if (reasoningEffort) request.reasoningEffort = reasoningEffort
  if (signal) request.signal = signal
  throwIfAborted(signal)
  let text = ''
  let reasoningChars = 0
  let finishReason = null
  let promptTokens = 0
  let completionTokens = 0
  const seenTypes = {}
  const iterator = ctx.llm.stream(request)[Symbol.asyncIterator]()
  let timer = null
  let abortListener = null
  let abortReject = null
  let abortPromise = null
  const effectiveTimeoutMs = normalizeStreamTimeoutMs(timeoutMs)
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`LLM 调用超时（${effectiveTimeoutMs / 1000}s）；已释放摄入队列，请检查模型 provider 或稍后重试`)), effectiveTimeoutMs)
  })
  if (signal) {
    abortPromise = new Promise((_, reject) => { abortReject = reject })
    abortListener = () => {
      if (abortReject) {
        const reject = abortReject
        abortReject = null
        reject(cancelledError())
      }
    }
    if (signal.aborted) abortListener()
    else signal.addEventListener('abort', abortListener, { once: true })
  }
  try {
    while (true) {
      throwIfAborted(signal)
      const next = await Promise.race(abortPromise ? [iterator.next(), timeout, abortPromise] : [iterator.next(), timeout])
      if (next.done) break
      const chunk = next.value
      seenTypes[chunk.type] = (seenTypes[chunk.type] ?? 0) + 1
      if (chunk.type === 'text-delta') {
        text += chunk.text
      } else if (chunk.type === 'reasoning-delta') {
        reasoningChars += (chunk.text ?? '').length
      } else if (chunk.type === 'usage') {
        promptTokens = chunk.usage?.inputTokens ?? 0
        completionTokens = chunk.usage?.outputTokens ?? 0
      } else if (chunk.type === 'finish') {
        finishReason = chunk.reason?.kind ?? 'unknown'
        if (chunk.reason?.kind === 'error') {
          throw new Error(`LLM 调用失败：${chunk.reason.failure?.message ?? 'unknown'}`)
        }
        if (chunk.reason?.kind === 'aborted') {
          if (signal?.aborted) throw cancelledError()
          throw new Error(`LLM 调用被取消：${chunk.reason.failure?.message ?? 'aborted'}`)
        }
      }
    }
  } catch (error) {
    try { await iterator.return?.() } catch { /* 释放底层流 */ }
    if (signal?.aborted || error?.code === 'SYNC_CANCELLED') throw cancelledError()
    throw error
  } finally {
    clearTimeout(timer)
    if (abortListener) signal?.removeEventListener('abort', abortListener)
  }
  return {
    text,
    reasoningChars,
    finishReason,
    promptTokens,
    completionTokens,
    seenTypes,
    diagnostics: {
      finishReason,
      maxTokens: Number.isFinite(maxTokens) ? maxTokens : null,
      textChars: text.length,
      reasoningChars,
      reasoningEffort: reasoningEffort ?? null,
    },
  }
}

function normalizeBudget(value, fallback) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.min(MAX_REQUEST_MAX_TOKENS, Math.max(1024, Math.round(n)))
}

/** 从模型声明的推理档位里挑最低的一档；模型没声明就不传。 */
export function pickLowestEffort(efforts) {
  const list = Array.isArray(efforts) ? efforts : []
  if (!list.length) return undefined
  for (const preferred of EFFORT_PREFERENCE) {
    const hit = list.find((item) => String(item?.id ?? '').toLowerCase() === preferred)
    if (hit) return hit.id
  }
  return list[0]?.id
}

function normalizeImages(images) {
  const out = []
  for (const img of images ?? []) {
    if (!img) continue
    if (img.type === 'image' && img.attachment) { out.push(img); continue }
    const ref = img.ref ?? img.attachment ?? null
    if (ref && ref.attachmentId) out.push({ type: 'image', attachment: ref })
  }
  return out.slice(0, 4)
}

const FALLBACK_PREDICATES = ['related_to', 'part_of', 'has_part', 'uses', 'depends_on', 'used_by', 'proposes', 'argues_for', 'contradicts', 'measured_on']
const FALLBACK_CLASSES = ['Thing', 'Concept', 'Person', 'Organization', 'Work', 'Event', 'Place']

function profilePrompt(profile) {
  if (!profile) return { domain: '', purpose: '', instructions: '', predicates: FALLBACK_PREDICATES, classes: FALLBACK_CLASSES, hints: [] }
  const predicates = Array.isArray(profile.predicates) && profile.predicates.length ? profile.predicates : FALLBACK_PREDICATES
  const classes = Array.isArray(profile.classes) && profile.classes.length ? profile.classes : FALLBACK_CLASSES
  return {
    domain: String(profile.domain ?? ''),
    purpose: String(profile.purpose ?? ''),
    instructions: String(profile.instructions ?? ''),
    predicates,
    classes,
    hints: Array.isArray(profile.entityHints) ? profile.entityHints : [],
    maxClaimsPerChunk: Number(profile.maxClaimsPerChunk) || 12,
  }
}

export function buildMessages({ phase, source, chunk, outline, priorClaims, classes, images, profile }) {
  const context = profilePrompt(profile)
  const domainBlock = context.domain
    ? `【领域】${context.domain}${context.purpose ? `\n【库目的】${context.purpose}` : ''}`
    : ''
  const instructionBlock = context.instructions ? `【领域抽取规则】${context.instructions}` : ''
  const predicateText = context.predicates.join(', ')
  const classList = (Array.isArray(classes) && classes.length ? classes : context.classes).join('、')
  const hintBlock = context.hints.length ? `【领域实体提示】${context.hints.join('、')}` : ''
  if (phase === 'outline') {
    return [
      {
        role: 'system',
        content: [{ type: 'text', text: `你是知识库摄入助手。任务：读一份源文档，产出大纲。

${domainBlock}
${hintBlock}

要求：
- 列出文档涉及的核心知识对象
- 列出文档的主要论点与结论
- 列出文档与其他已知知识的关联（如果有）
- 输出格式：简洁的 markdown，不超过 500 字` }],
      },
      {
        role: 'user',
        content: [{ type: 'text', text: `源文件：${source.rel}\n长度：${source.length} 字符\n\n全文标题地图：\n${(source.sections ?? []).join('\n') || '（无标题）'}\n\n请读取以下文档开头并产出大纲：\n\n${source.text?.slice(0, 8000) ?? '(内容未提供)'}` }],
      },
    ]
  }

  if (phase === 'consolidate') {
    const merged = (priorClaims ?? []).map((c) => ({ s: c.s, p: c.p, o: c.o, conf: c.conf ?? 0.7 }))
    return [
      {
        role: 'system',
        content: [{ type: 'text', text: `你是知识库摄入助手。任务：把同一篇长文逐块抽出的断言做「提炼与压缩」。

${domainBlock}
${instructionBlock}

输入是已跨块合并去重的断言列表。要求：
- 合并语义重复/互相蕴含的断言，保留信息量最大的一条
- 删除琐碎、无知识价值的断言（如纯格式/目录类陈述）
- 保留每条断言的主语/谓词/宾语原值（s/p/o 不要改写），谓词仍限：${predicateText}
- 置信度取合并前的较高值；不要新增输入里没有的断言
- 另写一段中文摘要 digest（markdown，≤400 字）：这篇源文档的核心论点、方法、结论与局限

只输出一个 JSON 对象，不要代码块、不要解释：
{"claims":[{"s":"...","p":"...","o":"...","conf":0.9}],"digest":"markdown 摘要"}` }],
      },
      {
        role: 'user',
        content: [{ type: 'text', text: `源文件：${source.rel}\n\n文档大纲：\n${outline}\n\n待压缩断言（${merged.length} 条）：\n${JSON.stringify(merged)}` }],
      },
    ]
  }

  // extract 阶段
  const prior = priorClaims?.length
    ? `\n\n已抽取的断言（避免重复）：\n${priorClaims.slice(0, 10).map((c) => `- ${c.s} ${c.p} ${c.o}`).join('\n')}`
    : ''
  const locExample = Number.isFinite(chunk?.page) ? `p.${chunk.page}` : 'chunk:N'
  const pageRule = Number.isFinite(chunk?.page)
    ? `\n- 当前块来自 PDF 第 ${chunk.page} 页：ev.loc 使用 p.${chunk.page}，ev.quote 从该页文本或页面图中可读文字复制`
    : ''
  const pageHint = Number.isFinite(chunk?.page) ? `\nPDF 页码：第 ${chunk.page} 页` : ''

  return [
    {
      role: 'system',
      content: [{ type: 'text', text: `你是知识库摄入助手。任务：从文档块中抽取结构化断言。

${domainBlock}
${instructionBlock}
${hintBlock}

【输出格式：严格 JSONL，每行一个 JSON 对象，不要任何其它文字】
{"s":"主语实体ID或名称","p":"谓词","o":"宾语实体ID/名称/字面量","conf":0.9,"ev":[{"src":"${source.rel}","loc":"${locExample}","quote":"支持该断言的原文逐字片段"}]}

【正确示例（两行，就是全部输出，没有任何标题或解释）】
{"s":"示例知识对象甲","p":"${context.predicates[0] ?? 'related_to'}","o":"示例知识对象乙","conf":0.9,"ev":[{"src":"${source.rel}","loc":"${locExample}","quote":"原文中明确陈述两者关系的一句话。"}]}
{"s":"示例知识对象甲","p":"${context.predicates.includes('uses') ? 'uses' : context.predicates[0] ?? 'related_to'}","o":"示例知识对象乙","conf":0.9,"ev":[{"src":"${source.rel}","loc":"${locExample}","quote":"原文中明确支持该关系的另一句话。"}]}

谓词必须从以下列表选择：${predicateText}
实体 ID 格式：ent_xxx（若实体不存在，直接用 canonical 名，系统会自动创建）
新建实体可选附加类型提示："s_class"/"o_class"，取值限：${classList}；不确定就省略

要求：
- 只抽取文档明确陈述的内容，不要推测
- 实体必须是有独立知识含义的对象；不要把纯数字、年份、日期、数量/度量短语当实体，应作为宾语字面量或忽略
- 每条断言必须有证据（ev）；ev.quote 必须从当前输入块逐字复制一段最短且足够支持断言的原文，不要改写
- 若当前块来自 PDF 页面，证据以 PDF 页码定位（p.页码），quote 从该页原文或图像中可读文字复制${pageRule}
- 置信度：明确陈述=0.9，推断=0.6，不确定=0.3
- 单块最多 ${profile?.maxClaimsPerChunk ?? 12} 条断言
- **如果本块确实没有任何可抽取的知识断言，只输出一行：{"claims":[]}**
- 禁止输出 markdown 代码块、表格、标题、解释、推理过程或任何前后缀文字；只允许 JSON 行` }],
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: `源文件：${source.rel}${pageHint}\n块索引：${chunk.index}\n\n文档大纲：\n${outline}\n${prior}\n\n请从以下内容抽取断言：\n\n${chunk.text}` },
        ...(images ?? []),
      ],
    },
  ]
}

/** 修复重试：把「原文 + 上一次不合格输出」一起给模型，要求只回 JSONL。 */
export function buildRepairMessages({ source, chunk, previous, images, profile }) {
  const context = profilePrompt(profile)
  const locExample = Number.isFinite(chunk?.page) ? `p.${chunk.page}` : 'chunk:N'
  const pageHint = Number.isFinite(chunk?.page) ? `\nPDF 页码：第 ${chunk.page} 页` : ''
  return [
    {
      role: 'system',
      content: [{ type: 'text', text: `你是 JSONL 修复器。上一次输出无法被解析成断言 JSONL（可能是散文、表格、代码块或坏 JSON）。

 请只输出严格 JSONL：每行一个 {"s":...,"p":...,"o":...,"conf":...,"ev":[{"src":"${source.rel}","loc":"${locExample}","quote":"逐字原文"}]}
谓词限：${context.predicates.join(', ')}
${context.domain ? `领域：${context.domain}` : ''}
${context.instructions ? `领域抽取规则：${context.instructions}` : ''}
规则：
- 不得输出任何解释、标题、表格、代码块、前后缀文字
- 只保留原文明确支持的内容，禁止编造
- 如果原文确实没有可抽取的断言，只输出一行：{"claims":[]}` }],
    },
    {
      role: 'user',
      content: [
        { type: 'text', text: `源文件：${source.rel}${pageHint}\n\n原文块：\n${chunk.text}\n\n上一次输出（无法解析，供参考）：\n${String(previous).slice(0, REPAIR_INPUT_LIMIT)}\n\n请重新输出断言 JSONL。` },
        ...(images ?? []),
      ],
    },
  ]
}

/** 从文本中扫描所有配平的 {...} JSON 对象（容忍代码块、散文包裹、一行多条）。 */
function extractJsonObjects(text) {
  const out = []
  let depth = 0
  let start = -1
  let inStr = false
  let esc = false
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (ch === '\\') esc = true
      else if (ch === '"') inStr = false
      continue
    }
    if (ch === '"') { inStr = true; continue }
    if (ch === '{') { if (depth === 0) start = i; depth++ }
    else if (ch === '}') {
      if (depth > 0) {
        depth--
        if (depth === 0 && start >= 0) { out.push(text.slice(start, i + 1)); start = -1 }
      }
    }
  }
  return out
}

function stripFences(text) {
  return String(text ?? '')
    .replace(/```[a-zA-Z]*\r?\n?/g, '\n')
    .replace(/```/g, '\n')
}

/**
 * 输出类型检测：解析断言 + 判定「这次输出到底长什么样」。
 * kind: jsonl（解析出断言）/ declared-empty（模型显式说本块无断言）/
 *       json-like-unparsable（有 JSON 花括号但解析失败）/ prose（纯文字）。
 */
export function detectClaimsOutput(text, source) {
  const cleaned = stripFences(text)
  const claims = []
  const seen = new Set()
  let parsedObjects = 0
  let declaredEmpty = false
  for (const raw of extractJsonObjects(cleaned)) {
    let obj
    try { obj = JSON.parse(raw) } catch { continue }
    if (!obj || typeof obj !== 'object') continue
    parsedObjects++
    if (!obj.s || !obj.p || obj.o === undefined) {
      if (Array.isArray(obj.claims) && obj.claims.length === 0) declaredEmpty = true
      continue
    }
    const key = JSON.stringify([obj.s, obj.p, obj.o])
    if (seen.has(key)) continue
    seen.add(key)
    claims.push({
      s: obj.s,
      p: obj.p,
      o: obj.o,
      conf: typeof obj.conf === 'number' ? obj.conf : 0.7,
      ev: Array.isArray(obj.ev) && obj.ev.length ? obj.ev : [{ src: source.rel, loc: 'auto' }],
      // P1-D：新建实体的类型提示透传（建档时校验须在本体中声明）
      ...(typeof obj.s_class === 'string' && obj.s_class ? { s_class: obj.s_class } : {}),
      ...(typeof obj.o_class === 'string' && obj.o_class ? { o_class: obj.o_class } : {}),
    })
  }
  let kind
  if (claims.length) kind = 'jsonl'
  else if (declaredEmpty) kind = 'declared-empty'
  else if (parsedObjects > 0 || /[{}]/.test(cleaned)) kind = 'json-like-unparsable'
  else kind = 'prose'
  return { claims, declaredEmpty, kind }
}

/** 兼容旧签名：只要断言数组。 */
export function parseClaimsFromText(text, source) {
  return detectClaimsOutput(text, source).claims
}

function firstParsedConsolidate(text) {
  for (const raw of extractJsonObjects(stripFences(text))) {
    try {
      const obj = JSON.parse(raw)
      if (obj && Array.isArray(obj.claims)) return obj
    } catch { /* 继续找下一个配平对象 */ }
  }
  return null
}

async function defaultProvider(ctx) {
  const providers = await ctx.llm.listProviders()
  if (!providers.length) throw new Error('DSH 未配置任何 LLM provider')
  // 第一个 provider 可能只是凭据壳（例如 deepseek-official）而没有模型；
  // 默认选择必须落到第一个真正有模型的 provider，否则同步/Agent 摄入会整批失败。
  for (const provider of providers) {
    try {
      const models = await ctx.llm.listModels(provider.id)
      if (models.length) return provider.id
    } catch { /* 跳过不可用 provider */ }
  }
  throw new Error('DSH 已配置 provider，但没有任何可用模型')
}

async function defaultModel(ctx, provider) {
  const models = await ctx.llm.listModels(provider)
  if (!models.length) throw new Error(`Provider ${provider} 未配置任何模型`)
  return models[0].id
}

/** 列出 DSH 可用的模型（给 UI 选择器用）。 */
export async function listAvailableModels(ctx) {
  if (!ctx.llm) return []
  const providers = await ctx.llm.listProviders()
  const out = []
  for (const p of providers) {
    const models = await ctx.llm.listModels(p.id)
    for (const m of models) {
      out.push({
        provider: p.id,
        providerName: p.name,
        model: m.id,
        name: m.name ?? m.id,
        description: m.description,
      })
    }
  }
  return out
}

/**
 * 通用单轮对话适配器：给缺口扫描、本体校验这类「问一句、收 JSON」的场景用。
 * @returns {(req: {system?: string, user: string, maxTokens?: number}) => Promise<{text: string, promptTokens: number, completionTokens: number}>}
 */
export function makeChatLlm(ctx, opts = {}) {
  if (!ctx.llm) throw new Error('ctx.llm 不可用：请在 inject 里声明 llm')
  const purpose = opts.purpose ?? 'wiki-chat'
  return async function chat({ system, user, maxTokens = 1600 }) {
    const provider = opts.model?.provider ?? await defaultProvider(ctx)
    const model = opts.model?.model ?? await defaultModel(ctx, provider)
    const messages = []
    if (system) messages.push({ role: 'system', content: [{ type: 'text', text: system }] })
    messages.push({ role: 'user', content: [{ type: 'text', text: user }] })
    let effort = opts.reasoningEffort
    if (!effort) {
      try {
        const info = await ctx.llm.resolveModelInfo?.(provider, model)
        effort = pickLowestEffort(info?.reasoning?.efforts)
      } catch { effort = undefined }
    }
    const runOnce = async (budget) => {
      let text = ''
      let promptTokens = 0
      let completionTokens = 0
      const stream = ctx.llm.stream({ provider, model, messages, maxTokens: budget, reasoningEffort: effort, purpose })
      for await (const chunk of stream) {
        if (chunk.type === 'text-delta') text += chunk.text
        else if (chunk.type === 'usage') {
          promptTokens = chunk.usage?.inputTokens ?? 0
          completionTokens = chunk.usage?.outputTokens ?? 0
        } else if (chunk.type === 'finish' && chunk.reason?.kind === 'error') {
          throw new Error(`LLM 调用失败：${chunk.reason.failure?.message ?? 'unknown'}`)
        }
      }
      return { text, promptTokens, completionTokens }
    }
    const first = await runOnce(maxTokens)
    if (first.text.trim() || first.completionTokens <= 0) return first
    // 推理模型可能把预算全花在思考上；单轮 JSON 任务自动加预算重试一次。
    const retryBudget = Math.min(MAX_RETRY_MAX_TOKENS, Math.max(maxTokens + 4096, Math.ceil(maxTokens * 1.5)))
    const retry = await runOnce(retryBudget)
    return {
      text: retry.text,
      promptTokens: first.promptTokens + retry.promptTokens,
      completionTokens: first.completionTokens + retry.completionTokens,
    }
  }
}
