// 实体噪声闸门：纯数字 / 日期 / 数量-度量短语 不是知识实体。
// 背景：test111 库出现 29 个数字开头伪实体页（1000-条精选示范数据、1997、2026-11-21、150528-个像素值、224224-图片…），
// 根因是抽取提示词没有约束「什么算实体」，模型把论文里的数量/年份/超参数当名词抽出，
// ensureEntityForIngest 又一律建档。本模块提供：
//   1) isNoiseEntityName —— 抽取落库前的确定性校验（配合提示词双保险）
//   2) scanNoiseEntities —— 既有库的伪实体诊断（供 Agent 清理提案，人工审批，不自动删）

const MONTHS = 'jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|january|february|march|april|june|july|august|september|october|november|december'

/** 判据（全部命中其一即视为噪声）：
 *  - 纯数字/小数/科学计数/百分数/倍数：1997、3.14、1e-8、15-25x、2.5%
 *  - 日期：2026-11-21、2025-05、2026/11/21、Nov 2026
 *  - 数字+度量/单位：15mb、16k、175b、150528 个像素值、224224 图片、1000 条精选示范数据、100个文档
 *  - 数字开头且其余部分是度量名词/连接符/英文短横串联的超参数描述
 * 注意：含专有名（字母单词 ≥3 个字符、或中文专有概念）的不误伤，如「3gpp 协议」「bert-base」不拦。
 */
export function isNoiseEntityName(rawName) {
  if (typeof rawName !== 'string') return false
  const name = rawName.trim()
  if (!name) return false
  // 只关心数字开头的；非数字开头交给 canonical 唯一性等其他规则
  if (!/^[0-9０-９]/.test(name)) return false

  const ascii = name
    .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xff10 + 48))
    .replace(/[，。、]/g, ' ')
    .trim()

  // 1) 纯数值（含千分位/小数/科学计数/百分数/倍数/范围）
  if (/^[0-9][0-9,._]*([eE][+-]?[0-9]+)?\s*(%|x|×|倍)?$/.test(ascii)) return true
  if (/^[0-9]+\s*[-–~]\s*[0-9.]+\s*(x|×|%|倍)$/.test(ascii)) return true

  // 2) 日期形态
  if (/^[0-9]{4}[-/.][0-9]{1,2}([-/.][0-9]{1,2})?$/.test(ascii)) return true
  if (/^[0-9]{1,2}[-/.][0-9]{1,2}[-/.][0-9]{2,4}$/.test(ascii)) return true
  if (new RegExp(`^(${MONTHS})\\s+[0-9]{1,2}(st|nd|rd|th)?(,?\\s+[0-9]{4})?$`, 'i').test(ascii)) return true

  // 3) 数字 + 度量/单位（mb/gb/kb/k/m/b/tokens/px/个/条/张/篇/位/字节/像素/图块/参数…）
  //    要求：度量词后只能跟空白/连接符/更进一步的度量描述，不能跟一个完整的中文/英文知识名词短语。
  //    「100个文档」「150528 个像素值」「16k」「175b」命中；「2026 年人工智能发展报告」「3gpp 协议」不命中。
  if (/^[0-9][0-9,._]*\s*(kb|mb|gb|tb|px|pt|dp|hz|mhz|ghz|ms|min|tokens?|batch|steps?|epochs?)\b/i.test(ascii)) return true
  // 数字 + 单个 k/m/b/g/t 单位（结尾或后接非字母）：15mb、16k、175b
  if (/^[0-9][0-9,._]*\s*(k|m|b|g|t)$/i.test(ascii)) return true
  // 数字+中文度量词（个/条/张/篇/位/字节/像素/图块/参数/层/头/维/倍/行/列/页/字/词/小时/分钟/秒/天）
  // 结尾、或后接空白/连接符/的、或后接另一个中文度量/泛化名词（文档/图片/数据/示范…）→ 噪声。
  // 但「年/月」开头的日期+知识名词（2026 年人工智能发展报告）不在此列，单独放行。
  if (/^[0-9][0-9,._]*\s*(个|条|张|篇|位|字节|像素值?|图块|参数|层|头|维|倍|行|列|页|字|词|小时|分钟|秒|天)($|[\s\-–—]|的)/.test(ascii)) return true
  // 数字 + 空白 + 中文度量词 + 中文泛化名词（1000 条精选示范数据）
  if (/^[0-9][0-9,._]*\s+(个|条|张|篇|位|块|种|类|组|套|批)/.test(ascii)) return true
  // 数字+中文度量词+中文泛化名词（100个文档、150528个像素值、196个图块、1000-条精选示范数据）
  if (/^[0-9][0-9,._]*\s*[-–—]?\s*(个|条|张|篇|位|块|种|类|组|套|批)(文档|图片|图像|数据|示范数据|像素值?|图块|样本|示例|记录|文件|论文|模型|参数|特征|标签)/.test(ascii)) return true
  // 数字+连接符+中文度量词+任意泛化名词后缀（1000-条精选示范数据）
  if (/^[0-9][0-9,._]*[-–—](个|条|张|篇|位|块|种|类|组|套|批)/.test(ascii)) return true
  // 数字+字母连写（197n）+ 连接符 + 中文度量名词（输入矩阵/输出矩阵）→ 噪声
  if (/^[0-9]+[a-zA-Z]\b/.test(ascii) && /[-–—\s]/.test(ascii) && /(输入矩阵|输出矩阵|上下文长度|并发数|每元素字节数|kv头数|层数|头数|维度)/.test(ascii)) return true

  // 4) 数字开头 + 连接符串联的度量描述（如 224224-图片、1000-条精选示范数据、150528-个像素值、2-层数-kv头数-head-dim-…）
  //    判据：首段是数字，后面分段里不含「真正的英文专有名」（长度≥3 的纯字母词，且不是单位/通用词）
  const segments = ascii.split(/[-–—_\s]+/).filter(Boolean)
  if (segments.length >= 2 && /^[0-9]/.test(segments[0])) {
    const GENERIC = new Set(['x', 'kb', 'mb', 'gb', 'tb', 'k', 'm', 'b', 'g', 't', 'px', 'pt', 'ms', 's', 'h', 'dim', 'head', 'heads', 'kv', 'len', 'length', 'size', 'num', 'count', 'the', 'of', 'and', 'a', 'an', 'in', 'on', 'per', 'each', 'total', 'max', 'min', 'avg', 'speedup', 'image', 'images', 'data', 'dataset', 'model', 'models', 'token', 'tokens', 'layer', 'layers', 'param', 'params', 'gpu', 'cpu'])
    const hasProperNoun = segments.some((seg) => /^[a-zA-Z]{3,}$/.test(seg) && !GENERIC.has(seg.toLowerCase()))
    // 数字+连接符+任意描述（度量/超参串联），没有真正英文专有名 → 噪声。
    // 「3gpp 协议」这种：数字后紧跟的字母段与数字连写（无分隔符），且整体只两段、第二段是中文短词 → 放行。
    if (!hasProperNoun) {
      // 放行：首段是「数字+字母连写」的专有名（如 3gpp），且段数少、剩余段是中文短词
      const firstHasLetters = /[a-zA-Z]/.test(segments[0])
      const looksLikeStandard = firstHasLetters && segments.length <= 2 && segments.slice(1).every((s) => /^[一-龥]{1,4}$/.test(s))
      // 放行：首段是纯年份/日期数字，后接中文知识名词短语（2026 年人工智能发展报告）
      const looksLikeYearTopic = /^[0-9]{4}$/.test(segments[0]) && segments.length >= 2 && /[一-龥]{4,}/.test(segments.slice(1).join(''))
      if (!looksLikeStandard && !looksLikeYearTopic) return true
    }
  }

  return false
}

/** 实体 id 也挡一道（ent_1997 / ent_2026-11-21 / ent_1000_条… 等）。 */
export function isNoiseEntity(entity) {
  if (!entity) return false
  if (isNoiseEntityName(entity.canonical ?? '')) return true
  const id = String(entity.id ?? '')
  if (id.startsWith('ent_')) {
    const slug = id.slice(4).replace(/_/g, ' ')
    if (isNoiseEntityName(slug)) return true
  }
  return false
}

/**
 * 扫描既有库中的伪实体，输出诊断清单（不删任何东西）。
 * 每个候选给出建议动作与理由，供 Agent 生成清理提案（人工审批）。
 */
export function scanNoiseEntities(wiki) {
  const entities = Object.values(wiki.entities())
  const suspects = []
  for (const e of entities) {
    if (!isNoiseEntity(e)) continue
    const reason = describeNoise(e.canonical ?? e.id)
    suspects.push({
      id: e.id,
      canonical: e.canonical,
      type: e.type,
      reason,
      suggestion: '退休该伪实体（retire），其参与断言作为证据不足处理；若确为某实体的属性值，应改为该实体的字面量属性而非独立实体',
      action: 'retire',
    })
  }
  return { suspects, total: suspects.length }
}

function describeNoise(name) {
  const n = String(name ?? '')
  if (/^[0-9]{4}[-/.][0-9]{1,2}/.test(n)) return '日期被误当实体'
  if (/^[0-9][0-9,._]*([eE][+-]?[0-9]+)?\s*(%|x|×|倍)?$/.test(n)) return '纯数值被误当实体'
  if (/^[0-9]/.test(n)) return '数量/度量短语被误当实体'
  return '疑似伪实体'
}
