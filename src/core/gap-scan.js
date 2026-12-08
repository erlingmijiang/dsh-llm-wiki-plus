// 语义缺口扫描：让模型看「库现有的样子」，指出该写而没写的内容。
// 只产出建议，不写库；调用方必须显式开启，且受 maxTokens 限制。
export async function scanGaps(wiki, { chat, maxEntities = 60, maxClaims = 80 } = {}) {
  if (typeof chat !== 'function') throw new Error('缺少 chat 能力：gaps 需要模型')
  const entities = Object.values(wiki.entities())
  const claims = await wiki.allClaims()
  const ont = wiki.readOntology() ?? { classes: {}, properties: {} }
  const fs = await import('node:fs')

  const purpose = fs.existsSync(wiki.P.purpose) ? fs.readFileSync(wiki.P.purpose, 'utf8').slice(0, 1200) : ''

  const predCounts = {}
  for (const c of claims) predCounts[c.p] = (predCounts[c.p] ?? 0) + 1
  const predicateLines = Object.entries(predCounts)
    .sort((a, b) => b[1] - a[1])
    .map(([p, n]) => `${p} ×${n}`)
    .join('、') || '（无）'

  const entityLines = entities
    .slice(0, maxEntities)
    .map((e) => `- ${e.canonical}（${e.type}）`)
    .join('\n') || '（无）'

  const claimLines = claims
    .slice(0, maxClaims)
    .map((c) => `- ${c.s} ${c.p} ${typeof c.o === 'string' ? c.o : JSON.stringify(c.o)}`)
    .join('\n') || '（无）'

  const system = [
    '你是知识库的审稿人，只做缺口诊断，不编造资料。',
    '基于给定的本体、实体与断言样本，找出「知识库该有但没有」的内容。',
    '只输出一个 JSON 对象，不要 Markdown 代码块，不要解释。',
    'JSON 结构：{"gaps":[{"kind":"topic|question|contradiction|missing_claim","title":"简短标题","why":"为什么算缺口（1 句）","suggested_question":"能补上这个缺口的一句提问"}]}',
    '最多 10 条，彼此不重复；没有缺口就返回 {"gaps":[]}。',
  ].join('\n')

  const user = [
    `【库目的】\n${purpose || '（未填写）'}`,
    `【本体类】${Object.keys(ont.classes ?? {}).join('、') || '（无）'}`,
    `【本体内谓词】${Object.keys(ont.properties ?? {}).join('、') || '（无）'}`,
    `【库里实际出现的谓词分布】${predicateLines}`,
    `【实体样本（最多 ${maxEntities}）】\n${entityLines}`,
    `【断言样本（最多 ${maxClaims}）】\n${claimLines}`,
  ].join('\n\n')

  const res = await chat({ system, user, maxTokens: 1600 })
  const text = String(res?.text ?? '')
  const started = text.indexOf('{')
  const ended = text.lastIndexOf('}')
  let parsed = null
  if (started >= 0 && ended > started) {
    try { parsed = JSON.parse(text.slice(started, ended + 1)) } catch { parsed = null }
  }
  if (!parsed || !Array.isArray(parsed.gaps)) {
    throw new Error('模型没有返回可解析的缺口 JSON，请重试或换模型')
  }
  const gaps = parsed.gaps
    .filter((g) => g && g.title)
    .slice(0, 10)
    .map((g) => ({
      kind: ['topic', 'question', 'contradiction', 'missing_claim'].includes(g.kind) ? g.kind : 'topic',
      title: String(g.title).slice(0, 200),
      why: String(g.why ?? '').slice(0, 500),
      suggested_question: String(g.suggested_question ?? '').slice(0, 300),
    }))
  return {
    gaps,
    promptTokens: res?.promptTokens ?? 0,
    completionTokens: res?.completionTokens ?? 0,
    sampled: { entities: Math.min(entities.length, maxEntities), claims: Math.min(claims.length, maxClaims) },
  }
}
