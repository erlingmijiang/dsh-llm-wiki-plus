// P1-D：摄入建档的实体类型判定。
// 优先级：模型给的类型提示（须在本体中声明）> 名称模式规则 > Artifact 兜底；
// 给了谓词上下文时，类型还必须过闸门 domain/range（沿 parent 链），不满足则顺延下一候选——
// 旧库（domain 仅 Artifact）里 Concept 候选自动回退 Artifact，零回归。
// 只影响新建实体；既有实体改型必须走提案（人工在 Studio 接受），这里不回改。
// 背景：P0 基线暴露「建档一律默认 Artifact」导致 6 个本体类空转。

import { typeIn } from './ontology.js'

// 规则按特异性排序：先专名类（论文/组织/模型/库/理论），再宽泛概念词。
const RULES = [
  { type: 'Paper', re: /论文|paper|arxiv|预印本|doi\b/i },
  { type: 'Organization', re: /公司|集团|组织|机构|实验室|团队|大学|学院|研究所|委员会|基金会|openai|google|deepmind|anthropic|微软|百度|阿里|腾讯|华为|字节/i },
  { type: 'Model', re: /模型|model|gpt|bert|llama|qwen|deepseek|claude|gemini|mistral|transformer/i },
  { type: 'Library', re: /库|library|框架|framework|sdk|工具包|toolkit|numpy|pytorch|tensorflow|langchain/i },
  { type: 'Theory', re: /理论|定理|定律|假说|theory|theorem/i },
  { type: 'Concept', re: /方法|算法|机制|概念|技术|原理|效应|范式|策略|架构|协议|流程|指标|函数|注意力|缓存|检索|量化|剪枝|蒸馏|微调|推理|训练|嵌入|向量|提示|上下文|cache|attention|embedding|retrieval/i },
]

/** 按名称模式推断类型；classes 给定时只在本体声明的类里选。无匹配返回 null。 */
export function inferEntityType(name, classes = null) {
  const text = String(name ?? '')
  if (!text) return null
  for (const r of RULES) {
    if (classes && !classes.includes(r.type)) continue
    if (r.re.test(text)) return r.type
  }
  return null
}

/** 建档类型裁决：合法提示 > 名称推断 > Artifact（本体没有 Artifact 时取第一个声明类）。
 *  ctx = {p, role:'s'|'o'} 给定时，候选类型须过该谓词 domain/range（含 parent 继承），
 *  不满足则顺延下一候选；全部不满足时仍返回首选（让断言闸门按正常流程拒绝该断言）。 */
export function pickEntityType(wiki, canonical, hint, ctx = null) {
  const ont = wiki.readOntology() ?? {}
  const classes = Object.keys(ont.classes ?? {})
  const candidates = []
  if (typeof hint === 'string' && hint && classes.includes(hint)) candidates.push(hint)
  const inferred = inferEntityType(canonical, classes.length ? classes : null)
  if (inferred && !candidates.includes(inferred)) candidates.push(inferred)
  candidates.push(classes.includes('Artifact') ? 'Artifact' : (classes[0] ?? 'Artifact'))
  const prop = ctx?.p ? ont.properties?.[ctx.p] : null
  const allowed = prop ? (ctx.role === 'o' ? prop.range : prop.domain) : null
  if (allowed?.length) {
    for (const t of candidates) if (typeIn(t, allowed, ont)) return t
  }
  return candidates[0]
}