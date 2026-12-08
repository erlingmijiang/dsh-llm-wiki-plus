// Markdown 受管块协议：正文默认归人类，Agent 只能修改 owner 完全匹配的块。
// 注册表只记录块元数据；笔记写入采用同目录临时文件 + rename，避免读到半截内容。

import fs from 'node:fs'
import path from 'node:path'
import { contentHash } from './content-hash.js'
import { recordChangeset } from './changesets.js'
import { vaultPaths } from './store.js'

const START_PATTERN = /^\s*<!--\s*wiki:block:start\s+(.+?)\s*-->\s*$/
const END_PATTERN = /^\s*<!--\s*wiki:block:end\s*-->\s*$/

/** 块内容统一使用规范化 SHA-256，并带协议要求的 sha256: 前缀。 */
export function hashBlockContent(text) {
  return `sha256:${contentHash(String(text ?? ''))}`
}

function normalizeHash(value) {
  const text = String(value ?? '').trim()
  if (!text) return null
  return text.startsWith('sha256:') ? text : `sha256:${text}`
}

function decodeAttribute(value) {
  return value.replace(/&quot;/g, '"').replace(/&amp;/g, '&')
}

function encodeAttribute(value) {
  return String(value ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;')
}

function parseAttributes(text) {
  const attributes = {}
  const pattern = /([A-Za-z_][\w-]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s]+))/g
  let match
  while ((match = pattern.exec(text)) !== null) {
    attributes[match[1]] = decodeAttribute(match[2] ?? match[3] ?? match[4] ?? '')
  }
  return attributes
}

function splitLines(text) {
  const lines = []
  let offset = 0
  while (offset < text.length) {
    const newline = /\r\n|\n|\r/g
    newline.lastIndex = offset
    const match = newline.exec(text)
    const end = match ? match.index + match[0].length : text.length
    const eol = match?.[0] ?? ''
    lines.push({
      start: offset,
      end,
      eol,
      text: text.slice(offset, end - eol.length),
    })
    offset = end
    if (!match) break
  }
  return lines
}

/** 带完整位置信息的解析入口，供写入与 Host diff 使用。 */
export function parseBlockDocument(input) {
  const text = String(input ?? '')
  const lines = splitLines(text)
  const blocks = []
  const errors = []
  const ids = new Set()
  let open = null

  for (const line of lines) {
    const startMatch = line.text.match(START_PATTERN)
    if (startMatch) {
      if (open) {
        errors.push({ code: 'BLOCK_NESTED', line: line.start, message: '受管块不允许嵌套' })
        continue
      }
      const attributes = parseAttributes(startMatch[1])
      if (!attributes.id) {
        errors.push({ code: 'BLOCK_ID_REQUIRED', line: line.start, message: '受管块缺少 id' })
        continue
      }
      open = { line, attributes }
      continue
    }

    if (!END_PATTERN.test(line.text)) continue
    if (!open) {
      errors.push({ code: 'BLOCK_END_WITHOUT_START', line: line.start, message: '块结束标记没有对应开始标记' })
      continue
    }

    const { line: startLine, attributes } = open
    const id = attributes.id
    if (ids.has(id)) errors.push({ code: 'BLOCK_DUPLICATE_ID', line: startLine.start, message: `重复块 id：${id}` })
    ids.add(id)
    const contentStart = startLine.end
    const contentEnd = line.start
    const block = {
      id,
      owner: attributes.owner || 'human',
      kind: attributes.kind || 'summary',
      base: attributes.base || null,
      baseHash: normalizeHash(attributes.base),
      attributes,
      content: text.slice(contentStart, contentEnd),
      body: text.slice(contentStart, contentEnd),
      start: startLine.start,
      end: line.end,
      startOffset: startLine.start,
      endOffset: line.end,
      contentStart,
      contentEnd,
      markerEnd: startLine.end - startLine.eol.length,
      endMarkerStart: line.start,
      startLine: text.slice(0, startLine.start).split(/\r\n|\n|\r/).length,
      endLine: text.slice(0, line.start).split(/\r\n|\n|\r/).length,
      eol: startLine.eol || line.eol || '\n',
      endEol: line.eol,
      raw: text.slice(startLine.start, line.end),
    }
    block.hash = hashBlockContent(block.content)
    blocks.push(block)
    open = null
  }

  if (open) errors.push({ code: 'BLOCK_UNCLOSED', line: open.line.start, message: `块 ${open.attributes.id} 缺少结束标记` })

  const segments = []
  let cursor = 0
  for (const block of blocks) {
    if (block.start > cursor) segments.push({ owner: 'human', type: 'human', content: text.slice(cursor, block.start), start: cursor, end: block.start })
    segments.push({ ...block, type: 'block' })
    cursor = block.end
  }
  if (cursor < text.length || !segments.length) {
    segments.push({ owner: 'human', type: 'human', content: text.slice(cursor), start: cursor, end: text.length })
  }
  return { text, blocks, segments, errors }
}

/** 简洁 API：返回块数组；errors/segments/text 以非枚举属性附在数组上。 */
export function parseBlocks(text) {
  const document = parseBlockDocument(text)
  const blocks = [...document.blocks]
  Object.defineProperties(blocks, {
    errors: { value: document.errors, enumerable: false },
    segments: { value: document.segments, enumerable: false },
    text: { value: document.text, enumerable: false },
  })
  return blocks
}

/** 只哈希 Agent 当前负责的身份与内容，用于 notes-index.managedHash。 */
export function managedContentHash(text) {
  const managed = parseBlocks(text)
    .filter((block) => block.owner === 'agent' || block.owner.startsWith('agent:'))
    .map((block) => [block.id, block.owner, block.kind, block.content])
  return `sha256:${contentHash(JSON.stringify(managed))}`
}

function assertValidDocument(document) {
  if (!document.errors.length) return
  const error = new Error(document.errors.map((item) => item.message).join('；'))
  error.code = 'BLOCK_PARSE_ERROR'
  error.errors = document.errors
  throw error
}

function assertNoteId(noteId) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(noteId ?? ''))) {
    const error = new Error('noteId 为空或包含非法字符')
    error.code = 'NOTE_ID_INVALID'
    throw error
  }
}

export function blockRegistryPath(vaultRoot, noteId) {
  assertNoteId(noteId)
  return path.join(vaultPaths(vaultRoot).dot, 'notes', noteId, 'blocks.json')
}

export function loadBlockRegistry(vaultRoot, noteId) {
  const filePath = blockRegistryPath(vaultRoot, noteId)
  if (!fs.existsSync(filePath)) return { version: 1, noteId, maintainer: 'agent', blocks: [] }
  const registry = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  return {
    version: Number(registry.version) || 1,
    ...registry,
    noteId,
    maintainer: 'agent',
    blocks: Array.isArray(registry.blocks) ? registry.blocks : [],
  }
}

/** 通用原子文本写入；临时文件与目标同目录，rename 失败不会先删旧文件。 */
export function atomicWriteText(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  try {
    fs.writeFileSync(temporary, text, 'utf8')
    fs.renameSync(temporary, filePath)
  } finally {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch { /* 保留主异常 */ }
  }
}

export function saveBlockRegistry(vaultRoot, noteId, registry) {
  const next = {
    version: Number(registry.version) || 1,
    ...registry,
    noteId,
    maintainer: 'agent',
    blocks: Array.isArray(registry.blocks) ? registry.blocks : [],
  }
  atomicWriteText(blockRegistryPath(vaultRoot, noteId), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

function readIndexPath(vaultRoot, noteId) {
  try {
    const filePath = path.join(vaultPaths(vaultRoot).dot, 'notes', noteId, 'index.json')
    if (!fs.existsSync(filePath)) return null
    const record = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return record.path || null
  } catch {
    return null
  }
}

function resolveNotePath(vaultRoot, noteId, options) {
  const candidate = options.notePath ?? options.filePath ?? options.path ?? readIndexPath(vaultRoot, noteId)
  if (!candidate) return null
  return path.isAbsolute(candidate) ? candidate : path.join(vaultRoot, candidate)
}

function readOperation(vaultRoot, noteId, options) {
  assertNoteId(noteId)
  const notePath = resolveNotePath(vaultRoot, noteId, options)
  let text = options.currentText ?? options.text
  if (text === undefined) {
    if (!notePath || !fs.existsSync(notePath)) {
      const error = new Error('找不到笔记；请提供 currentText 或有效 notePath')
      error.code = 'NOTE_NOT_FOUND'
      throw error
    }
    text = fs.readFileSync(notePath, 'utf8')
  }
  text = String(text)
  const document = parseBlockDocument(text)
  assertValidDocument(document)
  return { notePath, text, document, registry: loadBlockRegistry(vaultRoot, noteId) }
}

function renderStartMarker(block, owner, baseHash) {
  return `${block.raw.match(/^\s*/)?.[0] ?? ''}<!-- wiki:block:start id="${encodeAttribute(block.id)}" owner="${encodeAttribute(owner)}" kind="${encodeAttribute(block.kind)}" base="${baseHash}" -->${block.eol || '\n'}`
}

function replaceHeaders(text, document, updates) {
  let next = text
  const ordered = [...document.blocks].sort((a, b) => b.start - a.start)
  for (const block of ordered) {
    const update = updates.get(block.id)
    if (!update) continue
    const marker = renderStartMarker(block, update.owner, update.baseHash)
    next = `${next.slice(0, block.start)}${marker}${next.slice(block.contentStart)}`
  }
  return next
}

function upsertRegistryBlock(registry, block, values, seq) {
  let record = registry.blocks.find((item) => item.id === block.id)
  if (!record) {
    record = { id: block.id }
    registry.blocks.push(record)
  }
  Object.assign(record, {
    owner: values.owner,
    kind: values.kind ?? block.kind,
    baseHash: normalizeHash(values.baseHash),
    status: values.status ?? 'active',
    deleted: values.deleted === true,
    previousOwner: values.previousOwner ?? null,
  })
  if (seq !== undefined && seq !== null) record.updatedSeq = seq
  else if (record.updatedSeq === undefined) record.updatedSeq = null
  return record
}

function persistNoteIfNeeded(options, notePath, before, after) {
  if (before === after || options.write === false || !notePath) return false
  // 写入前再读一次，尽量避免把检查之后发生的外部编辑覆盖掉。
  if (fs.existsSync(notePath) && fs.readFileSync(notePath, 'utf8') !== before) {
    const error = new Error('写入前笔记已变化，已放弃覆盖')
    error.code = 'BLOCK_BASE_MISMATCH'
    throw error
  }
  atomicWriteText(notePath, after)
  return true
}

/**
 * 正文已经落盘后才写 applied 审计；审计故障不影响编辑与 registry 的成功结果。
 * 返回 { changesetId, seq } 或 { auditError }；audit:false / 未写正文时返回空对象。
 */
function auditBlockWrite(vaultRoot, options, details) {
  if (!details.written || options.audit === false) return {}
  const {
    noteId,
    notePath,
    block,
    base,
    before,
    after,
    intent,
    blocks,
  } = details
  const noteOp = {
    op: 'edit_block',
    note: noteId,
    path: notePath,
    block,
    base,
    before,
    after,
    beforeHash: `sha256:${contentHash(before)}`,
    afterHash: `sha256:${contentHash(after)}`,
    ...(blocks ? { blocks } : {}),
  }
  try {
    const changeset = recordChangeset(vaultRoot, {
      actor: options.actor || 'agent:blocks',
      intent: options.intent || intent,
      status: 'applied',
      noteOps: [noteOp],
      claimOps: [],
      ontologyOps: [],
      result: { noteId, path: notePath, block, written: true },
    })
    return { changesetId: changeset.id, seq: changeset.seq }
  } catch (error) {
    return { auditError: String(error?.message ?? error) }
  }
}

/**
 * 对账块所有权。支持位置参数 (vaultRoot, noteId, currentText?, options?)，
 * 也支持单个对象 { vaultRoot, noteId, currentText, notePath, write, seq }。
 */
export function reconcileBlockOwnership(vaultRoot, noteId, currentText, options = {}) {
  if (vaultRoot && typeof vaultRoot === 'object') {
    const input = vaultRoot
    vaultRoot = input.vaultRoot
    noteId = input.noteId
    currentText = input.currentText ?? input.text
    options = { ...input }
  } else if (currentText && typeof currentText === 'object') {
    options = { ...currentText }
    currentText = options.currentText ?? options.text
  }
  const operation = readOperation(vaultRoot, noteId, { ...options, currentText })
  const { document, registry, notePath } = operation
  const updates = new Map()
  const transferred = []
  const deleted = []
  const registered = []
  const currentIds = new Set(document.blocks.map((block) => block.id))

  for (const block of document.blocks) {
    const existing = registry.blocks.find((item) => item.id === block.id)
    const currentHash = hashBlockContent(block.content)
    if (!existing) {
      upsertRegistryBlock(registry, block, {
        owner: block.owner,
        baseHash: block.baseHash ?? currentHash,
      }, options.seq)
      registered.push(block.id)
      continue
    }

    const wasDeleted = existing.deleted === true || existing.status === 'deleted'
    const registryOwner = wasDeleted ? 'human' : (existing.owner ?? block.owner)
    const registryBase = normalizeHash(existing.baseHash) ?? block.baseHash ?? currentHash
    const registryAgent = registryOwner === 'agent' || registryOwner.startsWith('agent:')

    if (registryAgent && (currentHash !== registryBase || block.owner === 'human')) {
      upsertRegistryBlock(registry, block, {
        owner: 'human',
        baseHash: currentHash,
        previousOwner: existing.previousOwner ?? registryOwner,
      }, options.seq)
      updates.set(block.id, { owner: 'human', baseHash: currentHash })
      transferred.push(block.id)
      continue
    }

    if (!registryAgent) {
      upsertRegistryBlock(registry, block, {
        owner: 'human',
        baseHash: currentHash,
        previousOwner: existing.previousOwner ?? (registryOwner.startsWith('agent') ? registryOwner : block.owner),
      }, options.seq)
      if (block.owner !== 'human' || wasDeleted) updates.set(block.id, { owner: 'human', baseHash: currentHash })
      continue
    }

    // 内容未变时 registry 是 owner/base 的权威来源，只修正标记元数据。
    upsertRegistryBlock(registry, block, { owner: registryOwner, baseHash: registryBase }, options.seq)
    if (block.owner !== registryOwner || block.baseHash !== registryBase) {
      updates.set(block.id, { owner: registryOwner, baseHash: registryBase })
    }
  }

  for (const record of registry.blocks) {
    if (currentIds.has(record.id) || record.deleted === true || record.status === 'deleted') continue
    const previousOwner = record.previousOwner ?? record.owner ?? null
    record.owner = 'human'
    record.previousOwner = previousOwner
    record.status = 'deleted'
    record.deleted = true
    if (options.seq !== undefined && options.seq !== null) record.updatedSeq = options.seq
    deleted.push(record.id)
  }

  const updatedText = replaceHeaders(operation.text, document, updates)
  const written = persistNoteIfNeeded(options, notePath, operation.text, updatedText)
  const savedRegistry = saveBlockRegistry(vaultRoot, noteId, registry)
  // 一次对账可能修正多个块，但完整文本快照只应产生一个 noteOp。
  const changedBlocks = [...updates.keys()].map((id) => {
    const beforeBlock = document.blocks.find((block) => block.id === id)
    return { block: id, base: hashBlockContent(beforeBlock.content) }
  })
  const primary = changedBlocks.length === 1 ? changedBlocks[0] : null
  const audit = auditBlockWrite(vaultRoot, options, {
    written,
    noteId,
    notePath,
    block: primary?.block ?? null,
    base: primary?.base ?? null,
    blocks: changedBlocks,
    before: operation.text,
    after: updatedText,
    intent: `对账笔记 ${noteId} 的块所有权`,
  })
  return {
    text: updatedText,
    blocks: parseBlocks(updatedText),
    registry: savedRegistry,
    maintainer: 'agent',
    transferred,
    deleted,
    registered,
    changed: updatedText !== operation.text,
    written,
    notePath,
    ...audit,
  }
}

function normalizeAgent(owner) {
  const value = String(owner ?? '').trim()
  if (!value) return null
  if (value === 'agent' || value.startsWith('agent:')) return value
  if (value === 'human' || value.startsWith('human:')) return null
  return `agent:${value}`
}

function findBlock(document, blockId) {
  const block = document.blocks.find((item) => item.id === blockId)
  if (!block) {
    const error = new Error(`找不到块：${blockId}`)
    error.code = 'BLOCK_NOT_FOUND'
    throw error
  }
  return block
}

function baseMismatch(blockId, expected, actual, message = '块 base 与当前内容不一致，已拒绝覆盖') {
  const error = new Error(message)
  error.code = 'BLOCK_BASE_MISMATCH'
  error.blockId = blockId
  error.expected = expected ?? null
  error.actual = actual ?? null
  return error
}

function ensureBodyEol(content, eol) {
  if (!content || /(?:\r\n|\n|\r)$/.test(content)) return content
  return `${content}${eol || '\n'}`
}

/**
 * 应用 Agent 自有块编辑。
 * 位置参数：(vaultRoot, noteId, blockId, owner, newContent, options?)。
 * 对象参数：{ vaultRoot, noteId, blockId, owner, content, notePath?, expectedBase?, seq? }。
 */
export function applyBlockEdit(vaultRoot, noteId, blockId, owner, newContent, options = {}) {
  if (vaultRoot && typeof vaultRoot === 'object') {
    const input = vaultRoot
    vaultRoot = input.vaultRoot
    noteId = input.noteId
    blockId = input.blockId ?? input.id
    owner = input.owner ?? input.agent
    newContent = input.newContent ?? input.content ?? input.body
    options = { ...input }
  } else if (owner && typeof owner === 'object') {
    options = { ...owner }
    owner = options.owner ?? options.agent
    newContent = options.newContent ?? options.content ?? options.body
  }
  const agentOwner = normalizeAgent(owner)
  if (!agentOwner) {
    const error = new Error('必须指定有效的 Agent owner')
    error.code = 'BLOCK_OWNER_MISMATCH'
    throw error
  }
  if (typeof newContent !== 'string') throw new TypeError('newContent 必须是字符串')

  const operation = readOperation(vaultRoot, noteId, options)
  const { document, registry, notePath } = operation
  const block = findBlock(document, blockId)
  if (block.owner !== agentOwner) {
    const error = new Error(`块 ${blockId} 属于 ${block.owner}，${agentOwner} 无权修改`)
    error.code = 'BLOCK_OWNER_MISMATCH'
    error.blockId = blockId
    throw error
  }

  const record = registry.blocks.find((item) => item.id === blockId && item.deleted !== true && item.status !== 'deleted')
  const actualHash = hashBlockContent(block.content)
  const recordedBase = normalizeHash(record?.baseHash) ?? block.baseHash
  const expectedBase = normalizeHash(options.expectedBase ?? options.base)
  if (!recordedBase || actualHash !== recordedBase || (block.baseHash && block.baseHash !== recordedBase)) {
    throw baseMismatch(blockId, recordedBase, actualHash)
  }
  if (expectedBase && expectedBase !== actualHash) throw baseMismatch(blockId, expectedBase, actualHash)

  const body = ensureBodyEol(newContent, block.eol)
  const nextHash = hashBlockContent(body)
  const marker = renderStartMarker(block, agentOwner, nextHash)
  const updatedText = `${operation.text.slice(0, block.start)}${marker}${body}${operation.text.slice(block.contentEnd)}`
  const written = persistNoteIfNeeded(options, notePath, operation.text, updatedText)

  const saved = upsertRegistryBlock(registry, block, { owner: agentOwner, baseHash: nextHash }, options.seq)
  const savedRegistry = saveBlockRegistry(vaultRoot, noteId, registry)
  const audit = auditBlockWrite(vaultRoot, options, {
    written,
    noteId,
    notePath,
    block: blockId,
    base: actualHash,
    before: operation.text,
    after: updatedText,
    intent: `编辑笔记 ${noteId} 的块 ${blockId}`,
  })
  return {
    text: updatedText,
    block: parseBlocks(updatedText).find((item) => item.id === blockId),
    registry: savedRegistry,
    registryBlock: saved,
    baseHash: nextHash,
    previousHash: actualHash,
    maintainer: 'agent',
    written,
    notePath,
    ...audit,
  }
}

/**
 * 人类显式把现有 human 块交还给 Agent；当前人类版本成为新的 base。
 * 支持 (vaultRoot, noteId, blockId, owner?, options?) 与对象参数。
 */
export function handoffBlockToAgent(vaultRoot, noteId, blockId, owner = 'agent', options = {}) {
  if (vaultRoot && typeof vaultRoot === 'object') {
    const input = vaultRoot
    vaultRoot = input.vaultRoot
    noteId = input.noteId
    blockId = input.blockId ?? input.id
    owner = input.owner ?? input.agent ?? 'agent'
    options = { ...input }
  } else if (owner && typeof owner === 'object') {
    options = { ...owner }
    owner = options.owner ?? options.agent ?? 'agent'
  }
  const agentOwner = normalizeAgent(owner)
  if (!agentOwner) {
    const error = new Error('交还目标必须是 Agent owner')
    error.code = 'BLOCK_OWNER_MISMATCH'
    throw error
  }

  const operation = readOperation(vaultRoot, noteId, options)
  const { document, registry, notePath } = operation
  const block = findBlock(document, blockId)
  const record = registry.blocks.find((item) => item.id === blockId)
  const currentHash = hashBlockContent(block.content)
  const blockAgent = block.owner === 'agent' || block.owner.startsWith('agent:')

  if (blockAgent) {
    const recordedBase = normalizeHash(record?.baseHash) ?? block.baseHash
    if (recordedBase && currentHash !== recordedBase) throw baseMismatch(blockId, recordedBase, currentHash)
    if (block.owner !== agentOwner) {
      const error = new Error(`块已属于 ${block.owner}，不能通过交还操作改派给其他 Agent`)
      error.code = 'BLOCK_OWNER_MISMATCH'
      throw error
    }
  }

  const marker = renderStartMarker(block, agentOwner, currentHash)
  const updatedText = `${operation.text.slice(0, block.start)}${marker}${operation.text.slice(block.contentStart)}`
  const written = persistNoteIfNeeded(options, notePath, operation.text, updatedText)
  const saved = upsertRegistryBlock(registry, block, { owner: agentOwner, baseHash: currentHash }, options.seq)
  const savedRegistry = saveBlockRegistry(vaultRoot, noteId, registry)
  const audit = auditBlockWrite(vaultRoot, options, {
    written,
    noteId,
    notePath,
    block: blockId,
    base: currentHash,
    before: operation.text,
    after: updatedText,
    intent: `将笔记 ${noteId} 的块 ${blockId} 交还给 ${agentOwner}`,
  })
  return {
    text: updatedText,
    block: parseBlocks(updatedText).find((item) => item.id === blockId),
    registry: savedRegistry,
    registryBlock: saved,
    baseHash: currentHash,
    maintainer: 'agent',
    written,
    notePath,
    ...audit,
  }
}
