// notes/ 分类策略：只根据第一层文件夹名分类，未命中时默认排除。
// 扫描只读取目录结构，不读取笔记正文，也不修改任何真实笔记。

import fs from 'node:fs'
import path from 'node:path'
import { parseYamlLite, stringifyYamlLite } from './yaml-lite.js'

export const NOTES_POLICY_FILE = '.wiki/notes-policy.yaml'
export const NOTES_POLICY_JSON_FILE = '.wiki/notes-policy.json'

const DEFAULT_RULES = Object.freeze([
  { match: '【*', class: 'note', reason: 'prefix-note' },
  { match: '=*', class: 'note', reason: 'prefix-note' },
  { match: '(*', class: 'reflection', reason: 'prefix-reflection' },
  { match: '@*', class: 'excluded', reason: 'excluded-prefix' },
  { match: '.*', class: 'excluded', reason: 'excluded-prefix' },
  { match: '。*', class: 'literature', reason: 'prefix-literature' },
  { match: 'inbox/', class: 'note', staging: true, reason: 'staging-inbox' },
  { match: 'attachments/', class: 'technical', reason: 'technical-attachments' },
  { match: 'Clippings/', class: 'excluded', optional: true, reason: 'optional-clippings' },
])

const DEFAULT_CLASSES = Object.freeze({
  note: Object.freeze({ authority: 1, freshnessDays: 180, modality: 'fact', conflict: 'normal' }),
  literature: Object.freeze({ authority: 1.2, freshnessDays: 730, modality: 'fact', conflict: 'prefer_not_auto' }),
  reflection: Object.freeze({ authority: 0.6, freshnessDays: 90, modality: 'belief', conflict: 'never_auto_supersede' }),
})

/** 返回可安全修改的默认策略副本。 */
export function defaultNotesPolicy() {
  return {
    version: 1,
    default: 'exclude',
    warnOnUnmatched: true,
    rules: DEFAULT_RULES.map((rule) => ({ ...rule })),
    classes: Object.fromEntries(Object.entries(DEFAULT_CLASSES).map(([key, value]) => [key, { ...value }])),
  }
}

/** 把部分配置补齐为完整策略；自定义 rules 会整体替换默认规则。 */
export function normalizeNotesPolicy(input = {}) {
  const fallback = defaultNotesPolicy()
  const source = input && typeof input === 'object' ? input : {}
  const rules = Array.isArray(source.rules) ? source.rules : fallback.rules
  return {
    ...fallback,
    ...source,
    version: Number(source.version) || 1,
    default: source.default ?? 'exclude',
    warnOnUnmatched: source.warnOnUnmatched !== false,
    rules: rules.map((rule) => {
      const normalized = {
        ...rule,
        match: String(rule.match ?? ''),
        class: String(rule.class ?? 'excluded'),
      }
      if (rule.authority !== undefined) {
        const authority = Number(rule.authority)
        if (Number.isFinite(authority) && authority >= 0) normalized.authority = authority
        else delete normalized.authority
      }
      if (rule.freshnessDays !== undefined) {
        const freshnessDays = Number(rule.freshnessDays)
        if (Number.isFinite(freshnessDays) && freshnessDays >= 0) normalized.freshnessDays = Math.round(freshnessDays)
        else delete normalized.freshnessDays
      }
      if (Object.hasOwn(rule, 'staging')) normalized.staging = rule.staging === true
      if (Object.hasOwn(rule, 'optional')) normalized.optional = rule.optional === true
      return normalized
    }),
    classes: (() => {
      const merged = Object.fromEntries(Object.entries({ ...fallback.classes, ...(source.classes ?? {}) })
        .map(([key, value]) => [key, { ...value }]))
      // 自定义类别：只要规则/默认里用了新类别名，就补一份基础定义，保证通用场景可保存回读。
      for (const key of [...rules.map((rule) => rule.class), source.default].filter(Boolean)) {
        if (!merged[key] && !['excluded', 'technical', 'exclude'].includes(key)) {
          merged[key] = { authority: 1, freshnessDays: 180, modality: 'fact', conflict: 'normal' }
        }
      }
      return merged
    })(),
  }
}

/** 策略 YAML 使用 yaml-lite 支持的行内对象数组，避免引入完整 YAML 依赖。 */
export function stringifyNotesPolicy(policy) {
  const normalized = normalizeNotesPolicy(policy)
  const rules = normalized.rules.map((rule) => {
    const fields = [`match: ${JSON.stringify(rule.match)}`, `class: ${JSON.stringify(rule.class)}`]
    if (rule.authority !== undefined) fields.push(`authority: ${rule.authority}`)
    if (rule.freshnessDays !== undefined) fields.push(`freshnessDays: ${rule.freshnessDays}`)
    if (rule.staging) fields.push('staging: true')
    if (rule.optional) fields.push('optional: true')
    if (rule.reason) fields.push(`reason: ${JSON.stringify(rule.reason)}`)
    return `{${fields.join(', ')}}`
  })
  return `version: ${normalized.version}\n` +
    `default: ${JSON.stringify(normalized.default)}\n` +
    `warnOnUnmatched: ${normalized.warnOnUnmatched}\n` +
    `rules: [${rules.join(', ')}]\n` +
    `classes:\n${stringifyYamlLite(normalized.classes, 2)}`
}

function atomicWrite(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`
  try {
    fs.writeFileSync(temporary, text, 'utf8')
    fs.renameSync(temporary, filePath)
  } finally {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch { /* 临时文件清理失败不影响主结果 */ }
  }
}

/** 显式保存策略；默认写 YAML，也可选 JSON fallback。 */
export function saveNotesPolicy(vaultRoot, policy, options = {}) {
  const normalized = normalizeNotesPolicy(policy)
  const relative = options.format === 'json' ? NOTES_POLICY_JSON_FILE : NOTES_POLICY_FILE
  const filePath = path.join(vaultRoot, relative)
  const text = options.format === 'json'
    ? `${JSON.stringify(normalized, null, 2)}\n`
    : stringifyNotesPolicy(normalized)
  atomicWrite(filePath, text)
  return normalized
}

/**
 * 读取库级策略。YAML 优先，JSON 作为回退；首次调用默认生成 YAML。
 * 传 { create: false } 可只返回默认策略而不写盘。
 */
export function loadNotesPolicy(vaultRoot, options = {}) {
  const yamlPath = path.join(vaultRoot, NOTES_POLICY_FILE)
  const jsonPath = path.join(vaultRoot, NOTES_POLICY_JSON_FILE)
  if (fs.existsSync(yamlPath)) {
    return normalizeNotesPolicy(parseYamlLite(fs.readFileSync(yamlPath, 'utf8')))
  }
  if (fs.existsSync(jsonPath)) {
    return normalizeNotesPolicy(JSON.parse(fs.readFileSync(jsonPath, 'utf8')))
  }
  const policy = defaultNotesPolicy()
  if (options.create !== false && options.write !== false) {
    saveNotesPolicy(vaultRoot, policy, { format: options.format })
  }
  return policy
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function normalizeRuleMatch(match) {
  const raw = String(match ?? '').trim().replace(/\\/g, '/').replace(/^\.\//, '')
  const withoutNotes = raw.replace(/^notes\//, '')
  const dirOnly = /\/+$/.test(withoutNotes)
  const pattern = withoutNotes.replace(/\/+$/, '')
  return { pattern, dirOnly }
}

function pathGlobRegex(pattern) {
  let expression = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '*') {
      if (pattern[index + 1] === '*') {
        index += 1
        if (pattern[index + 1] === '/') {
          index += 1
          expression += '(?:.*/)?'
        } else {
          expression += '.*'
        }
      } else {
        expression += '[^/]*'
      }
    } else if (char === '?') {
      expression += '[^/]'
    } else {
      expression += escapeRegExp(char)
    }
  }
  return new RegExp(`^${expression}$`, 'u')
}

/**
 * 路径通配匹配（相对 notes/）：`*` 不跨目录、`**` 可跨目录、`?` 单字符。
 * 旧的无斜杠规则（如 `【*`、`*.json`）仍由单名匹配处理；本函数用于含 `/` 的路径规则。
 */
export function matchesNotesPathGlob(relativePath, match) {
  const { pattern } = normalizeRuleMatch(match)
  if (!pattern || !pattern.includes('/')) return false
  const target = String(relativePath ?? '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '')
  if (!target) return false
  return pathGlobRegex(pattern).test(target)
}

/** 仅匹配单个目录/文件名；支持 * / ?，末尾斜杠只用于表示目录。 */
export function matchesNotesRule(folderName, match) {
  const { pattern } = normalizeRuleMatch(match)
  if (!pattern) return false
  let expression = ''
  for (let index = 0; index < pattern.length; index += 1) {
    const char = pattern[index]
    if (char === '*') {
      if (pattern[index + 1] === '*') index += 1
      expression += '.*'
    } else if (char === '?') {
      expression += '.'
    } else {
      expression += escapeRegExp(char)
    }
  }
  return new RegExp(`^${expression}$`, 'u').test(folderName)
}

/** 返回第一层目录命中的规则；未命中由调用方按默认排除处理。 */
export function matchNotesRule(folderName, policy = defaultNotesPolicy()) {
  const normalized = normalizeNotesPolicy(policy)
  return normalized.rules.find((rule) => matchesNotesRule(folderName, rule.match)) ?? null
}

function resultFromRule(relativePath, rule) {
  return {
    path: relativePath,
    class: rule?.class ?? 'excluded',
    staging: rule?.staging === true,
    optional: rule?.optional === true,
    reason: rule?.reason ?? (rule ? 'matched-rule' : 'unmatched'),
    matched: Boolean(rule),
  }
}

/**
 * 对单个 vault 相对路径做纯分类，方便索引改名和 Host 预检。
 * 顶层目录规则向后兼容；含 `/` 的路径规则与通配文件名规则可递归命中子目录/文件。
 * 内部隐藏段只触发安全排除。
 */
export function classifyNotesPath(notePath, policy = defaultNotesPolicy()) {
  const normalizedPolicy = normalizeNotesPolicy(policy)
  const rawPath = String(notePath ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
  const directoryPath = rawPath.endsWith('/')
  let parts = rawPath.split('/').filter(Boolean)
  if (parts[0] === 'notes' && parts.length > 1) parts = parts.slice(1)
  const relativePath = parts.join('/')
  if (!parts.length) return { ...resultFromRule(relativePath, null), reason: 'empty-path' }
  if (parts.length === 1 && !directoryPath) return { ...resultFromRule(relativePath, null), reason: 'root-file', matched: false }

  let rule = normalizedPolicy.rules.find((candidate) => {
    const { pattern } = normalizeRuleMatch(candidate.match)
    if (!pattern || pattern.includes('/')) return false
    return matchesNotesRule(parts[0], candidate.match)
  }) ?? null

  // 递归路径规则：含 `/` 的规则可匹配文件完整路径，或匹配任一祖先目录（含嵌套目录）。
  // 无斜杠的文件规则（如 *.json / *.py）匹配任意目录下的文件名。
  // 直接命中规则的优先级高于顶层目录继承；多个直接命中按声明顺序后者优先。
  if (normalizedPolicy.rules.length) {
    const ancestors = []
    if (!directoryPath) {
      for (let index = 1; index < parts.length; index += 1) ancestors.push(parts.slice(0, index).join('/'))
    }
    for (const candidate of normalizedPolicy.rules) {
      const { pattern, dirOnly } = normalizeRuleMatch(candidate.match)
      if (!pattern) continue
      if (pattern.includes('/')) {
        const targets = directoryPath ? [relativePath, ...ancestors] : [relativePath, ...ancestors]
        const regex = pathGlobRegex(pattern)
        if (targets.some((target) => regex.test(target))) rule = candidate
      } else if (!directoryPath && !dirOnly && pattern.includes('.') && !pattern.startsWith('.')
        && matchesNotesRule(parts[parts.length - 1], candidate.match)) {
        rule = candidate
      }
    }
  }
  const result = resultFromRule(relativePath, rule)
  if (!rule) result.class = normalizedPolicy.default === 'exclude' ? 'excluded' : String(normalizedPolicy.default)

  const classDef = normalizedPolicy.classes[result.class] ?? { authority: 1, freshnessDays: 180 }
  const authority = rule?.authority ?? classDef.authority
  const freshnessDays = rule?.freshnessDays ?? classDef.freshnessDays
  if (Number.isFinite(Number(authority))) result.authority = Number(authority)
  if (Number.isFinite(Number(freshnessDays))) result.freshnessDays = Number(freshnessDays)
  if (result.class === 'excluded') {
    result.authority = 0
    result.freshnessDays = 0
  }

  // 第一层自身的 @/. 已由规则处理；这里只检查其下方的路径段。
  if (parts.slice(1).some((segment) => segment.startsWith('.') || segment.startsWith('@'))) {
    return { ...result, class: 'excluded', authority: 0, freshnessDays: 0, staging: false, optional: false, reason: 'hidden-path' }
  }
  return result
}

function blankCounts() {
  return {
    total: 0,
    files: 0,
    rootFiles: 0,
    unmatched: 0,
    warnings: 0,
    skipped: 0,
    note: 0,
    literature: 0,
    reflection: 0,
    technical: 0,
    excluded: 0,
  }
}

function increment(target, key, amount = 1) {
  target[key] = (target[key] ?? 0) + amount
}

function readDirectory(directory, warnings) {
  try {
    return fs.readdirSync(directory, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      warnings.push({ code: 'READ_ERROR', path: directory, message: error.message })
    }
    return []
  }
}

/**
 * 扫描 notes 根目录。
 * entries 是顶层目录项，files 是应扫描目录下的扁平文件清单；excluded 目录不递归读取。
 * 所有 path 都是相对 notesRoot 的 POSIX 路径，Host 可自行补 notes/ 前缀。
 */
export function classifyNotesTree(notesRoot, policy = defaultNotesPolicy()) {
  const normalizedPolicy = normalizeNotesPolicy(policy)
  const entries = []
  const files = []
  const rootFiles = []
  const warnings = []
  const unmatched = []
  const skipped = []
  const counts = blankCounts()
  const fileCounts = {}

  if (!fs.existsSync(notesRoot)) {
    warnings.push({ code: 'NOTES_ROOT_MISSING', path: '', message: 'notes 目录不存在，按空库处理' })
    counts.warnings = warnings.length
    return { root: notesRoot, entries, files, warnings, counts, fileCounts, rootFiles, unmatched, skipped, missing: true }
  }

  const walkFiles = (directory, relativeDirectory, inherited, topFiles) => {
    for (const item of readDirectory(directory, warnings)) {
      const relativePath = relativeDirectory ? `${relativeDirectory}/${item.name}` : item.name
      const absolutePath = path.join(directory, item.name)
      if (item.name.startsWith('.') || item.name.startsWith('@')) {
        skipped.push({
          path: relativePath,
          class: 'excluded',
          staging: false,
          optional: false,
          reason: 'hidden-path',
          files: [],
        })
        continue
      }
      if (item.isDirectory()) {
        const nested = classifyNotesPath(`${relativePath}/`, normalizedPolicy)
        if (nested.class === 'excluded') {
          skipped.push({
            path: relativePath,
            class: 'excluded',
            staging: false,
            optional: false,
            reason: nested.reason ?? 'excluded-rule',
            files: [],
          })
          continue
        }
        walkFiles(absolutePath, relativePath, nested, topFiles)
        continue
      }
      if (!item.isFile()) continue
      const extension = path.extname(item.name).toLowerCase()
      const markdown = extension === '.md'
      const classified = classifyNotesPath(relativePath, normalizedPolicy)
      const file = {
        ...classified,
        path: relativePath,
        type: 'file',
        extension,
        markdown,
        // 自定义类别默认都按可摄入笔记处理；只有 excluded 与 technical 是特殊语义。
        note: markdown && !['excluded', 'technical'].includes(classified.class),
      }
      topFiles.push(file)
      files.push(file)
      increment(fileCounts, file.class)
      increment(fileCounts, 'total')
      if (file.note) increment(fileCounts, 'notes')
    }
  }

  for (const item of readDirectory(notesRoot, warnings)) {
    if (item.isFile()) {
      const rootFile = {
        path: item.name,
        class: 'excluded',
        staging: false,
        optional: false,
        reason: 'root-file',
        matched: false,
        type: 'file',
        files: [],
      }
      rootFiles.push(rootFile)
      increment(fileCounts, 'excluded')
      increment(fileCounts, 'total')
      continue
    }
    if (!item.isDirectory()) continue

    const classification = classifyNotesPath(`${item.name}/`, normalizedPolicy)
    const entry = {
      ...classification,
      path: item.name,
      name: item.name,
      type: 'directory',
      files: [],
    }
    if (!classification.matched) {
      if (classification.class === 'excluded') {
        entry.class = 'excluded'
        entry.reason = 'unmatched'
        unmatched.push(item.name)
        if (normalizedPolicy.warnOnUnmatched) {
          warnings.push({
            code: 'UNMATCHED_DIRECTORY',
            path: item.name,
            reason: 'unmatched',
            message: `未分类目录 ${item.name}/ 默认排除；请添加规则或把 default 改为 note`,
          })
        }
      } else {
        entry.reason = 'default-class'
      }
    }
    entries.push(entry)
    increment(counts, entry.class)

    // excluded 是完全不读的边界；technical 只收集附件清单，不会把其中 Markdown 当笔记。
    if (entry.class !== 'excluded') walkFiles(path.join(notesRoot, item.name), item.name, entry, entry.files)
  }

  entries.sort((a, b) => a.path.localeCompare(b.path))
  files.sort((a, b) => a.path.localeCompare(b.path))
  rootFiles.sort((a, b) => a.path.localeCompare(b.path))
  skipped.sort((a, b) => a.path.localeCompare(b.path))
  unmatched.sort()

  if (rootFiles.length) {
    warnings.push({
      code: 'ROOT_FILES',
      reason: 'root-file',
      path: '',
      count: rootFiles.length,
      files: rootFiles.map((file) => file.path),
      message: `notes 根目录有 ${rootFiles.length} 个未归档文件，已全部排除`,
    })
  }

  counts.total = entries.length + rootFiles.length
  counts.files = files.length + rootFiles.length
  counts.rootFiles = rootFiles.length
  counts.unmatched = unmatched.length
  counts.warnings = warnings.length
  counts.skipped = skipped.length
  increment(counts, 'excluded', rootFiles.length)
  return { root: notesRoot, entries, files, warnings, counts, fileCounts, rootFiles, unmatched, skipped, missing: false }
}
