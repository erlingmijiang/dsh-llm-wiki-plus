// YAML 子集解析器：只支持 ontology.yaml 实际用到的形态。
// 支持：顶层 key、嵌套 map（以缩进分隔）、标量（字符串/数字/布尔/null）、
//       行内数组 [a, b, c]、行内对象 {k: v, k2: v2}。
// 不支持：锚点、引用、多行字符串、块数组（- item 语法）。
// 我们的 ontology.yaml 模板只用上述子集，因此自己写 200 行比引 js-yaml 更省。

// 键名允许 Unicode 字母（如中文类名/关系名）；含其他字符的键在写出时加双引号。
const BARE_KEY = /^[\p{L}_][\p{L}\p{N}_\-]*$/u
const KEY_PREFIX = /^(?:"((?:\\.|[^"\\])*)"|'([^'\\]*)'|([\p{L}_][\p{L}\p{N}_\-]*))\s*:\s*(.*)$/u

function parseKeyMatch(match) {
  if (match[1] !== undefined) return JSON.parse(`"${match[1]}"`)
  return match[2] !== undefined ? match[2] : match[3]
}

// 去掉引号之外的“空白 + #”行尾注释，避免把名称里的 # 误当注释。
function stripComment(line) {
  let quote = null
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (quote) {
      if (quote === '"' && ch === '\\') { i++; continue }
      if (ch === quote) quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) return line.slice(0, i).replace(/\s+$/, '')
  }
  return line
}

export function parseYamlLite(text) {
  const lines = text.split(/\r?\n/)
  const root = {}
  const stack = [{ indent: -1, obj: root }]

  for (let raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue
    raw = stripComment(raw)
    const indent = raw.match(/^ */)[0].length
    const line = raw.trim()
    const m = line.match(KEY_PREFIX)
    if (!m) throw new Error(`YAML 子集不支持此行：${line}`)
    const key = parseKeyMatch(m)
    const valueRaw = m[4]

    while (stack.length > 1 && indent <= stack[stack.length - 1].indent) stack.pop()
    const parent = stack[stack.length - 1].obj

    if (valueRaw === '') {
      // 嵌套 map
      const child = {}
      parent[key] = child
      stack.push({ indent, obj: child })
    } else {
      parent[key] = parseScalar(valueRaw)
    }
  }
  return root
}

function parseScalar(s) {
  const t = s.trim()
  if (t === 'null' || t === '~') return null
  if (t === 'true') return true
  if (t === 'false') return false
  if (/^-?\d+(\.\d+)?$/.test(t)) return Number(t)
  if (t.startsWith('[') && t.endsWith(']')) {
    const inner = t.slice(1, -1).trim()
    if (!inner) return []
    return splitTopLevel(inner).map(parseScalar)
  }
  if (t.startsWith('{') && t.endsWith('}')) {
    const inner = t.slice(1, -1).trim()
    if (!inner) return {}
    const obj = {}
    for (const part of splitTopLevel(inner)) {
      const kv = part.match(KEY_PREFIX)
      if (!kv) throw new Error(`行内对象解析失败：${part}`)
      obj[parseKeyMatch(kv)] = parseScalar(kv[4])
    }
    return obj
  }
  if (t.startsWith('"') && t.endsWith('"')) {
    try { return JSON.parse(t) } catch { return t.slice(1, -1) }
  }
  if (t.startsWith("'") && t.endsWith("'")) return t.slice(1, -1).replace(/''/g, "'")
  return t
}

// 按顶层逗号切分，忽略 [], {}, 引号内的逗号
function splitTopLevel(s) {
  const out = []
  let depth = 0
  let cur = ''
  let quote = null
  for (let i = 0; i < s.length; i++) {
    const ch = s[i]
    if (quote) {
      cur += ch
      if (ch === quote && s[i - 1] !== '\\') quote = null
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; cur += ch; continue }
    if (ch === '[' || ch === '{') depth++
    else if (ch === ']' || ch === '}') depth--
    if (ch === ',' && depth === 0) {
      out.push(cur.trim())
      cur = ''
    } else {
      cur += ch
    }
  }
  if (cur.trim()) out.push(cur.trim())
  return out
}

// 反向：把对象写回 YAML 子集
export function stringifyYamlLite(obj, indent = 0) {
  const pad = ' '.repeat(indent)
  let out = ''
  for (const [k, v] of Object.entries(obj)) {
    const key = BARE_KEY.test(k) ? k : JSON.stringify(k)
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      if (Object.keys(v).length === 0) {
        out += `${pad}${key}: {}\n`
      } else {
        out += `${pad}${key}:\n`
        out += stringifyYamlLite(v, indent + 2)
      }
    } else {
      out += `${pad}${key}: ${formatScalar(v)}\n`
    }
  }
  return out
}

function formatScalar(v) {
  if (v === null) return 'null'
  if (v === true || v === false) return String(v)
  if (typeof v === 'number') return String(v)
  if (Array.isArray(v)) return '[' + v.map(formatScalar).join(', ') + ']'
  if (typeof v === 'string') {
    const reserved = ['null', '~', 'true', 'false'].includes(v) || /^-?\d+(\.\d+)?$/.test(v)
    if (v && !reserved && /^[\w\-\.\/一-鿿]+$/.test(v)) return v
    return JSON.stringify(v)
  }
  return JSON.stringify(v)
}
