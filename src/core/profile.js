// Profile：一个知识库的领域、分类、本体与抽取规则。
// Profile 只描述“这个库如何理解知识”，不写断言，也不绕过人工审阅。
import fs from 'node:fs'
import path from 'node:path'

import { vaultPaths, listClaimShards } from './store.js'
import { BUILTIN_INVARIANTS, readOntology, validateAgainstOntology, writeOntology } from './ontology.js'
import { defaultNotesPolicy, loadNotesPolicy, normalizeNotesPolicy, saveNotesPolicy } from './notes-policy.js'
import { writeSchema } from './schema-gen.js'

export const PROFILE_SCHEMA = 'llm-wiki-profile'
export const PROFILE_VERSION = 1
export const PROFILE_FILE = '.wiki/profile.json'
export const PROFILE_EDIT_CONFIRM_PHRASE = '我已知且确认修改本体规则所可能导致的潜在影响和风险'

function profilePath(vaultRoot) {
  return path.join(vaultRoot, ...PROFILE_FILE.split('/'))
}

function clone(value) {
  return JSON.parse(JSON.stringify(value))
}

function cleanText(value, max = 2000) {
  return String(value ?? '').normalize('NFKC').trim().slice(0, max)
}

function cleanList(values, max = 80) {
  return [...new Set((Array.isArray(values) ? values : [])
    .map((value) => cleanText(value, 120))
    .filter(Boolean))].slice(0, max)
}

function genericClasses() {
  return {
    Thing: { parent: null },
    Concept: { parent: 'Thing' },
    Person: { parent: 'Thing' },
    Organization: { parent: 'Thing' },
    Work: { parent: 'Thing' },
    Event: { parent: 'Thing' },
    Place: { parent: 'Thing' },
  }
}

function genericProperties() {
  return {
    related_to: { domain: ['Thing'], range: ['Thing'], conflict: 'coexist', symmetric: true },
    part_of: { domain: ['Thing'], range: ['Thing'], conflict: 'supersede', transitive: true, inverse: 'has_part' },
    has_part: { domain: ['Thing'], range: ['Thing'], conflict: 'supersede' },
    uses: { domain: ['Thing'], range: ['Thing'], conflict: 'supersede' },
    depends_on: { domain: ['Thing'], range: ['Thing'], conflict: 'supersede', transitive: true, inverse: 'used_by' },
    used_by: { domain: ['Thing'], range: ['Thing'], conflict: 'supersede' },
    proposes: { domain: ['Person', 'Organization', 'Work'], range: ['Concept'], conflict: 'supersede' },
    argues_for: { domain: ['Person', 'Work'], range: ['Concept'], conflict: 'coexist' },
    contradicts: { domain: ['Thing'], range: ['Thing'], conflict: 'coexist', symmetric: true },
    measured_on: { domain: ['Thing'], range: ['Thing'], conflict: 'supersede' },
    authored_by: { domain: ['Work'], range: ['Person', 'Organization'], conflict: 'supersede' },
    located_in: { domain: ['Thing', 'Event'], range: ['Place'], conflict: 'supersede' },
  }
}

function coffeeClasses() {
  return {
    Thing: { parent: null },
    CoffeeBean: { parent: 'Thing', doc: '咖啡豆、产区或豆种' },
    RoastLevel: { parent: 'Thing', doc: '烘焙程度' },
    BrewMethod: { parent: 'Thing', doc: '冲煮方式' },
    Equipment: { parent: 'Thing', doc: '器具或设备' },
    Grinder: { parent: 'Equipment', doc: '磨豆机' },
    Water: { parent: 'Thing', doc: '水质或水配方' },
    Flavor: { parent: 'Thing', doc: '风味描述' },
    Parameter: { parent: 'Thing', doc: '可量化参数，如水温、比例、时间' },
  }
}

function coffeeProperties() {
  return {
    related_to: { domain: ['Thing'], range: ['Thing'], conflict: 'coexist', symmetric: true },
    uses: { domain: ['BrewMethod', 'CoffeeBean'], range: ['Equipment', 'Water', 'CoffeeBean'], conflict: 'supersede' },
    requires: { domain: ['BrewMethod', 'CoffeeBean'], range: ['Thing'], conflict: 'supersede' },
    affects: { domain: ['Parameter', 'RoastLevel', 'Grinder', 'Water'], range: ['Flavor', 'Parameter'], conflict: 'coexist' },
    produces: { domain: ['BrewMethod'], range: ['Flavor'], conflict: 'coexist' },
    measured_in: { domain: ['Parameter'], range: ['Thing'], conflict: 'supersede' },
    pairs_with: { domain: ['CoffeeBean', 'Flavor'], range: ['CoffeeBean', 'Flavor'], conflict: 'coexist', symmetric: true },
    contrasts_with: { domain: ['Flavor', 'BrewMethod'], range: ['Flavor', 'BrewMethod'], conflict: 'coexist', symmetric: true },
    depends_on: { domain: ['Thing'], range: ['Thing'], conflict: 'supersede', transitive: true, inverse: 'used_by' },
    used_by: { domain: ['Thing'], range: ['Thing'], conflict: 'supersede' },
    measured_on: { domain: ['Thing'], range: ['Thing'], conflict: 'supersede' },
  }
}

export function genericOntology() {
  return {
    version: 1,
    classes: genericClasses(),
    properties: genericProperties(),
    invariants: [...BUILTIN_INVARIANTS],
  }
}

export function coffeeOntology() {
  return {
    version: 1,
    classes: coffeeClasses(),
    properties: coffeeProperties(),
    invariants: [...BUILTIN_INVARIANTS],
  }
}

export function genericNotesPolicy() {
  return {
    version: 1,
    default: 'note',
    warnOnUnmatched: true,
    rules: [
      { match: 'inbox/', class: 'note', staging: true, reason: 'staging-inbox' },
      { match: 'attachments/', class: 'technical', reason: 'technical-attachments' },
      { match: '@*', class: 'excluded', reason: 'excluded-prefix' },
      { match: '.*', class: 'excluded', reason: 'excluded-prefix' },
    ],
    classes: {
      note: { authority: 1, freshnessDays: 180, modality: 'fact', conflict: 'normal' },
      literature: { authority: 1.2, freshnessDays: 730, modality: 'fact', conflict: 'prefer_not_auto' },
      reflection: { authority: 0.6, freshnessDays: 90, modality: 'belief', conflict: 'never_auto_supersede' },
      technical: { authority: 0.5, freshnessDays: 365, modality: 'fact', conflict: 'normal' },
      excluded: { authority: 0, freshnessDays: 0, modality: 'fact', conflict: 'normal' },
    },
  }
}

function coffeeNotesPolicy() {
  return {
    ...genericNotesPolicy(),
    rules: [
      { match: 'inbox/', class: 'note', staging: true, reason: 'staging-inbox' },
      { match: 'attachments/', class: 'technical', reason: 'technical-attachments' },
      { match: '@*', class: 'excluded', reason: 'excluded-prefix' },
      { match: '.*', class: 'excluded', reason: 'excluded-prefix' },
    ],
  }
}

export function defaultProfile(preset = 'generic') {
  const coffee = preset === 'coffee'
  return {
    schema: PROFILE_SCHEMA,
    version: PROFILE_VERSION,
    preset: coffee ? 'coffee' : 'generic',
    name: coffee ? '咖啡冲煮知识库' : '我的知识库',
    domain: coffee ? '咖啡冲煮' : '通用知识',
    description: coffee
      ? '记录咖啡豆、冲煮方法、参数、器具与风味之间的关系。'
      : '用于整理一个领域的概念、对象、关系与证据。',
    purpose: coffee
      ? '帮助我理解不同咖啡豆和冲煮参数如何影响风味，并能根据现有知识给出可核验的冲煮建议。'
      : '把这个领域的资料整理成可追溯、可检索、可继续研究的本地知识库。',
    language: 'zh-CN',
    classification: coffee ? coffeeNotesPolicy() : genericNotesPolicy(),
    extraction: {
      instructions: coffee
        ? '优先抽取咖啡豆、冲煮方法、参数、器具、水质和风味之间的关系；参数尽量保留数值、单位和适用条件。'
        : '优先抽取稳定的概念、对象、关系与有来源的结论；不要把纯数字、日期或临时数据当实体。',
      entityHints: coffee ? ['咖啡豆', '冲煮方法', '研磨度', '水温', '粉水比', '风味'] : [],
      maxClaimsPerChunk: 12,
    },
    onboarding: { completed: false, completedAt: null },
    createdAt: null,
    updatedAt: null,
  }
}

export function normalizeProfile(input = {}) {
  const fallback = defaultProfile(input?.preset === 'coffee' ? 'coffee' : 'generic')
  const source = input && typeof input === 'object' ? input : {}
  const classification = normalizeNotesPolicy(source.classification ?? fallback.classification)
  return {
    schema: PROFILE_SCHEMA,
    version: PROFILE_VERSION,
    preset: cleanText(source.preset, 40) || fallback.preset,
    name: cleanText(source.name, 120) || fallback.name,
    domain: cleanText(source.domain, 120) || fallback.domain,
    description: cleanText(source.description, 1000),
    purpose: cleanText(source.purpose, 2000),
    language: cleanText(source.language, 20) || 'zh-CN',
    classification,
    extraction: {
      instructions: cleanText(source.extraction?.instructions, 3000),
      entityHints: cleanList(source.extraction?.entityHints),
      maxClaimsPerChunk: Math.max(1, Math.min(30, Math.round(Number(source.extraction?.maxClaimsPerChunk) || 12))),
    },
    onboarding: {
      completed: source.onboarding?.completed === true,
      completedAt: source.onboarding?.completedAt ?? null,
    },
    createdAt: source.createdAt ?? null,
    updatedAt: source.updatedAt ?? null,
  }
}

export function normalizeOntology(input = {}) {
  const source = input && typeof input === 'object' ? input : {}
  const classes = source.classes && typeof source.classes === 'object' ? clone(source.classes) : {}
  const properties = source.properties && typeof source.properties === 'object' ? clone(source.properties) : {}
  const errors = []
  for (const [name, def] of Object.entries(classes)) {
    if (!def || typeof def !== 'object') { errors.push(`类 ${name} 必须是对象`); continue }
    if (def.parent && !classes[def.parent]) errors.push(`类 ${name} 的父类 ${def.parent} 不存在`)
  }
  for (const [name, def] of Object.entries(properties)) {
    if (!def || typeof def !== 'object') { errors.push(`关系 ${name} 必须是对象`); continue }
    for (const key of ['domain', 'range']) {
      if (!Array.isArray(def[key]) || !def[key].length) errors.push(`关系 ${name} 的 ${key} 至少需要一个类`)
      for (const cls of def[key] ?? []) if (!classes[cls]) errors.push(`关系 ${name} 的 ${key} 引用了未声明类 ${cls}`)
    }
    if (def.inverse && !properties[def.inverse]) errors.push(`关系 ${name} 的逆关系 ${def.inverse} 不存在`)
    if (!['supersede', 'coexist'].includes(def.conflict ?? 'supersede')) errors.push(`关系 ${name} 的 conflict 必须是 supersede 或 coexist`)
  }
  if (!Object.keys(classes).length) errors.push('本体至少需要一个知识对象类型')
  if (!Object.keys(properties).length) errors.push('本体至少需要一个关系')
  if (errors.length) {
    const error = new Error(`Profile 本体校验失败：${errors.slice(0, 5).join('；')}`)
    error.code = 'PROFILE_ONTOLOGY'
    error.details = errors
    throw error
  }
  return {
    version: Number(source.version) || 1,
    classes,
    properties,
    invariants: cleanList(source.invariants?.length ? source.invariants : BUILTIN_INVARIANTS, 20),
  }
}

export const PROFILE_PRESETS = Object.freeze([
  {
    id: 'generic',
    label: '通用知识库',
    description: '从零开始；默认把所有一级目录当笔记，用户自行添加领域对象与关系。',
    profile: defaultProfile('generic'),
    ontology: genericOntology(),
  },
  {
    id: 'coffee',
    label: '咖啡冲煮（示例）',
    description: '面向咖啡豆、冲煮方法、参数、器具与风味的示例 Profile。',
    profile: defaultProfile('coffee'),
    ontology: coffeeOntology(),
  },
])

export function getProfilePreset(id) {
  const hit = PROFILE_PRESETS.find((preset) => preset.id === id)
  return hit ? clone({ profile: hit.profile, ontology: hit.ontology }) : null
}

export function readProfile(vaultRoot) {
  const file = profilePath(vaultRoot)
  if (!fs.existsSync(file)) return null
  try {
    return normalizeProfile(JSON.parse(fs.readFileSync(file, 'utf8')))
  } catch {
    return null
  }
}

/**
 * 旧版库（Profile 功能之前创建的库）没有 .wiki/profile.json，但已经有本体、笔记分类策略、
 * state/ingest 记录或断言数据。这里只读地合成一份「沿用旧版配置」的 Profile，
 * 让它们被识别为已初始化，不要求用户重新走一遍初始化向导，也不自动写盘。
 */
export function readLegacyVaultProfile(vaultRoot) {
  const P = vaultPaths(vaultRoot)
  if (!fs.existsSync(P.ontology)) return null
  let legacy = false
  try {
    const markers = [
      '.wiki/notes-policy.yaml',
      '.wiki/notes-policy.json',
      '.wiki/state.json',
      '.wiki/ingest-ledger.jsonl',
      '.wiki/config.json',
      '.wiki/review/queue.jsonl',
    ]
    legacy = markers.some((rel) => fs.existsSync(path.join(vaultRoot, rel)))
    if (!legacy && fs.existsSync(P.entities) && fs.statSync(P.entities).size > 0) legacy = true
    if (!legacy && listClaimShards(vaultRoot).length > 0) legacy = true
  } catch {
    return null
  }
  if (!legacy) return null

  let policy
  try {
    policy = loadNotesPolicy(vaultRoot, { create: false })
  } catch {
    policy = defaultNotesPolicy()
  }
  let purpose = ''
  try {
    if (fs.existsSync(P.purpose)) purpose = fs.readFileSync(P.purpose, 'utf8').trim().slice(0, 2000)
  } catch { /* 读取失败时保持空目的 */ }
  const name = path.basename(path.resolve(vaultRoot)) || '已有知识库'
  return normalizeProfile({
    schema: PROFILE_SCHEMA,
    version: PROFILE_VERSION,
    preset: 'legacy',
    name,
    domain: '沿用旧版知识库配置',
    description: '该库创建于 Profile 功能之前，当前沿用现有本体、笔记分类策略与摄入记录；未自动改写任何旧文件。',
    purpose,
    language: 'zh-CN',
    classification: policy,
    extraction: { instructions: '', entityHints: [], maxClaimsPerChunk: 12 },
    onboarding: { completed: true, completedAt: null },
  })
}

/** 读取当前生效的 Profile：优先显式 profile.json，否则只读兼容旧版库。 */
export function readEffectiveProfile(vaultRoot) {
  return readProfile(vaultRoot) ?? readLegacyVaultProfile(vaultRoot)
}

function writeJsonAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.${process.pid}.${Date.now()}.tmp`
  fs.writeFileSync(temporary, JSON.stringify(value, null, 2), 'utf8')
  fs.renameSync(temporary, file)
}

export function saveProfile(vaultRoot, input) {
  const now = new Date().toISOString()
  const profile = normalizeProfile(input)
  if (!profile.createdAt) profile.createdAt = now
  if (profile.onboarding.completed && !profile.onboarding.completedAt) profile.onboarding.completedAt = now
  profile.updatedAt = now
  writeJsonAtomic(profilePath(vaultRoot), profile)
  return profile
}

export function profileBundle(vaultRoot) {
  const stored = readProfile(vaultRoot)
  const profile = stored ?? readLegacyVaultProfile(vaultRoot)
  return {
    profile,
    ontology: profile
      ? (readOntology(vaultRoot) ?? (profile.preset === 'coffee' ? coffeeOntology() : genericOntology()))
      : genericOntology(),
    notesPolicy: profile?.classification ?? genericNotesPolicy(),
    exists: Boolean(profile),
    legacy: !stored && Boolean(profile),
  }
}

function validateExisting(wiki, ontology) {
  const errors = []
  const entities = wiki.entities()
  for (const entity of Object.values(entities)) {
    if (!ontology.classes?.[entity.type]) errors.push(`实体 ${entity.id} 的类型 ${entity.type} 不在新 Profile 中`)
  }
  return wiki.allClaims().then((claims) => {
    const active = claims.filter((claim) => ['asserted', 'contested'].includes(claim.status))
    for (const claim of active) {
      for (const issue of validateAgainstOntology(claim, entities, ontology)) {
        errors.push(`断言 ${claim.id}：${issue}`)
      }
    }
    return errors.slice(0, 10)
  })
}

export async function applyProfileBundle(wiki, { profile, ontology, notesPolicy, overwritePurpose = true } = {}) {
  const normalizedProfile = normalizeProfile(profile)
  const normalizedOntology = normalizeOntology(ontology ?? genericOntology())
  const policy = normalizeNotesPolicy(notesPolicy ?? normalizedProfile.classification)
  normalizedProfile.classification = policy
  const existingIssues = await validateExisting(wiki, normalizedOntology)
  if (existingIssues.length) {
    const error = new Error(`Profile 与现有知识不兼容：${existingIssues.slice(0, 3).join('；')}`)
    error.code = 'PROFILE_INCOMPATIBLE'
    error.details = existingIssues
    throw error
  }
  const saved = saveProfile(wiki.vaultRoot, normalizedProfile)
  writeOntology(wiki.vaultRoot, normalizedOntology)
  saveNotesPolicy(wiki.vaultRoot, policy)
  writeSchema(wiki.vaultRoot, normalizedOntology)
  if (overwritePurpose) {
    const P = vaultPaths(wiki.vaultRoot)
    const body = `# 知识库目的\n\n${saved.purpose || saved.description || saved.domain}\n\n## 领域\n\n${saved.domain}\n\n## 说明\n\n${saved.description || '（未填写）'}\n`
    fs.writeFileSync(P.purpose, body, 'utf8')
  }
  return { profile: saved, ontology: normalizedOntology, notesPolicy: policy }
}

export function exportProfileBundle(vaultRoot) {
  const bundle = profileBundle(vaultRoot)
  return {
    schema: PROFILE_SCHEMA,
    version: PROFILE_VERSION,
    exportedAt: new Date().toISOString(),
    profile: bundle.profile,
    ontology: bundle.ontology,
  }
}

export function importProfileBundle(input, { preset = null } = {}) {
  let source = input
  if (typeof source === 'string') source = JSON.parse(source)
  if (!source || typeof source !== 'object') throw new Error('Profile 文件必须是 JSON 对象')
  const profile = source.profile ?? source
  const ontology = source.ontology ?? (preset === 'coffee' ? coffeeOntology() : genericOntology())
  return {
    profile: normalizeProfile(profile),
    ontology: normalizeOntology(ontology),
  }
}

export function profilePromptContext(vaultRoot) {
  const bundle = profileBundle(vaultRoot)
  const profile = bundle.profile
  const ontology = bundle.ontology
  return profilePromptContextFrom(profile, ontology)
}

export function profilePromptContextFrom(profile, ontology) {
  return {
    profile,
    ontology,
    predicates: Object.keys(ontology?.properties ?? {}),
    classes: Object.keys(ontology?.classes ?? {}),
    instructions: profile?.extraction?.instructions ?? '',
    domain: profile?.domain ?? '',
    purpose: profile?.purpose ?? '',
    entityHints: profile?.extraction?.entityHints ?? [],
    maxClaimsPerChunk: profile?.extraction?.maxClaimsPerChunk ?? 12,
  }
}

export function buildProfileDraftPrompt({ description, current = null, sampleText = '' } = {}) {
  const currentText = current
    ? JSON.stringify({ profile: current.profile, ontology: current.ontology }, null, 2).slice(0, 12000)
    : '（尚无 Profile）'
  return {
    system: [
      '你是知识库 Profile 设计助手。根据用户的自然语言描述，设计一个可执行的领域 Profile。',
      '只输出一个 JSON 对象，不要 Markdown 代码块，不要解释。',
      'JSON 结构：{"profile":{"name":"库名","domain":"领域","description":"一句说明","purpose":"这个库要解决什么问题","language":"zh-CN","classification":{"default":"note","rules":[{"match":"目录模式","class":"note"}]},"extraction":{"instructions":"领域抽取规则","entityHints":["实体提示"],"maxClaimsPerChunk":12}},"ontology":{"classes":{"Thing":{"parent":null},"具体类型":{"parent":"Thing"}},"properties":{"关系名":{"domain":["类型"],"range":["类型"],"conflict":"supersede|coexist"}}},"explanation":"为什么这样设计（中文，1-3 句）"}',
      '硬性要求：',
      '- 类名和关系名使用对普通用户可理解的中文或稳定英文标识，不要堆抽象术语；',
      '- 至少保留一个根类型（如 Thing）；',
      '- 关系 domain/range 必须引用已声明类型；',
      '- 分类规则要贴近用户实际目录，而不是套用某个个人知识库；',
      '- 如果描述不足，做保守、通用的设计，不要编造具体事实。',
    ].join('\n'),
    user: [
      `【用户描述】\n${cleanText(description, 4000) || '（空）'}`,
      sampleText ? `【示例材料】\n${String(sampleText).slice(0, 6000)}` : '',
      `【当前 Profile（可作为参考）】\n${currentText}`,
    ].filter(Boolean).join('\n\n'),
  }
}

export function buildProfileTestPrompt({ profile, ontology, sampleText } = {}) {
  const context = profilePromptContextFrom(normalizeProfile(profile ?? defaultProfile()), normalizeOntology(ontology ?? genericOntology()))
  const predicateText = context.predicates.join(', ')
  const classText = context.classes.join('、')
  return {
    system: [
      '你是知识库试抽取助手。只从样例文本抽取结构化断言，用于预览 Profile 效果，不写入任何库。',
      '只输出严格 JSONL，每行一个对象：{"s":"主语","p":"谓词","o":"宾语","conf":0.9,"ev":[{"src":"profile-sample","loc":"sample","quote":"原文逐字片段"}]}',
      `谓词限：${predicateText}`,
      `可选类型提示 s_class/o_class 限：${classText}`,
      context.instructions ? `领域规则：${context.instructions}` : '',
      '没有可抽取内容就只输出 {"claims":[]}；不要输出解释或 Markdown。',
    ].filter(Boolean).join('\n'),
    user: `领域：${context.domain || '（未填写）'}\n\n样例文本：\n${String(sampleText ?? '').slice(0, 8000)}`,
  }
}

export function parseProfileJson(text) {
  const raw = String(text ?? '')
  const started = raw.indexOf('{')
  const ended = raw.lastIndexOf('}')
  if (started < 0 || ended <= started) throw new Error('模型没有返回可解析的 Profile JSON')
  let parsed
  try { parsed = JSON.parse(raw.slice(started, ended + 1)) } catch {
    throw new Error('模型返回的 Profile JSON 无法解析')
  }
  return parsed
}

export function profileDiffSummary(currentProfile, draftProfile, currentOntology, draftOntology) {
  const currentClasses = Object.keys(currentOntology?.classes ?? {})
  const draftClasses = Object.keys(draftOntology?.classes ?? {})
  const currentRelations = Object.keys(currentOntology?.properties ?? {})
  const draftRelations = Object.keys(draftOntology?.properties ?? {})
  const add = (a, b) => b.filter((x) => !a.includes(x))
  return {
    domainChanged: (currentProfile?.domain ?? '') !== (draftProfile?.domain ?? ''),
    purposeChanged: (currentProfile?.purpose ?? '') !== (draftProfile?.purpose ?? ''),
    addedClasses: add(currentClasses, draftClasses),
    removedClasses: add(draftClasses, currentClasses),
    addedRelations: add(currentRelations, draftRelations),
    removedRelations: add(draftRelations, currentRelations),
  }
}
