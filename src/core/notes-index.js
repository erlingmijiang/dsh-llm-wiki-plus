// 笔记身份与索引：每篇笔记一个 .wiki/notes/<noteId>/index.json。
// 对账只读 Markdown 并写库内索引；绝不创建、移动、改名或删除真实笔记。

import fs from 'node:fs'
import path from 'node:path'
import { ulid } from './ulid.js'
import { contentHash } from './content-hash.js'
import { vaultPaths } from './store.js'
import { atomicWriteText, managedContentHash } from './blocks.js'
import {
  classifyNotesPath,
  classifyNotesTree,
  defaultNotesPolicy,
  loadNotesPolicy,
} from './notes-policy.js'

const VALID_STATUS = new Set(['clean', 'dirty', 'conflict', 'detached'])

export function createNoteId() {
  return `nte_${ulid().toLowerCase()}`
}

export function noteIndexPath(vaultRoot, noteId) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(noteId ?? ''))) throw new Error('noteId 不合法')
  return path.join(vaultPaths(vaultRoot).dot, 'notes', noteId, 'index.json')
}

export function hashNoteBody(text) {
  return `sha256:${contentHash(String(text ?? ''))}`
}

function toPosix(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
}

function vaultRelativePath(vaultRoot, value) {
  if (path.isAbsolute(value)) {
    const relative = toPosix(path.relative(vaultRoot, value))
    if (!relative || relative === '..' || relative.startsWith('../')) throw new Error('笔记路径必须位于库内')
    return relative
  }
  const relative = toPosix(value)
  if (!relative || relative === '..' || relative.startsWith('../') || path.isAbsolute(relative)) {
    throw new Error('笔记路径不合法')
  }
  return relative.startsWith('notes/') ? relative : `notes/${relative}`
}

function normalizeRecord(raw, noteId) {
  const currentPath = toPosix(raw.path)
  const history = Array.isArray(raw.pathHistory) ? raw.pathHistory.map(toPosix).filter(Boolean) : []
  if (currentPath && !history.includes(currentPath)) history.push(currentPath)
  return {
    ...raw,
    noteId: raw.noteId ?? raw.note_id ?? noteId,
    path: currentPath,
    pathHistory: [...new Set(history)],
    class: raw.class ?? 'note',
    maintainer: 'agent',
    bodyHash: raw.bodyHash ?? null,
    managedHash: raw.managedHash ?? null,
    lastSeq: raw.lastSeq ?? null,
    status: VALID_STATUS.has(raw.status) ? raw.status : 'dirty',
  }
}

function readNoteRecord(filePath, noteId) {
  try {
    if (!fs.existsSync(filePath)) return null
    return normalizeRecord(JSON.parse(fs.readFileSync(filePath, 'utf8')), noteId)
  } catch {
    return null
  }
}

function writeNoteRecord(vaultRoot, record) {
  const next = {
    ...record,
    maintainer: 'agent',
    updatedAt: new Date().toISOString(),
  }
  atomicWriteText(noteIndexPath(vaultRoot, next.noteId), `${JSON.stringify(next, null, 2)}\n`)
  return next
}

/** 列出全部索引，默认包含 detached；可按 status/class 过滤。 */
export function listNotes(vaultRoot, filters = {}) {
  const directory = path.join(vaultPaths(vaultRoot).dot, 'notes')
  if (!fs.existsSync(directory)) return []
  let names
  try { names = fs.readdirSync(directory, { withFileTypes: true }) } catch { return [] }
  const records = []
  for (const entry of names) {
    if (!entry.isDirectory()) continue
    const record = readNoteRecord(path.join(directory, entry.name, 'index.json'), entry.name)
    if (!record) continue
    if (filters.status && record.status !== filters.status) continue
    if (filters.class && record.class !== filters.class) continue
    if (filters.includeDetached === false && record.status === 'detached') continue
    records.push(record)
  }
  return records.sort((a, b) => a.path.localeCompare(b.path) || a.noteId.localeCompare(b.noteId))
}

export function getNote(vaultRoot, noteId) {
  try { return readNoteRecord(noteIndexPath(vaultRoot, noteId), noteId) } catch { return null }
}

export function getNoteByPath(vaultRoot, notePath) {
  const normalized = toPosix(notePath)
  return listNotes(vaultRoot).find((record) => record.path === normalized || record.pathHistory.includes(normalized)) ?? null
}

function findRecord(vaultRoot, reference) {
  const direct = getNote(vaultRoot, reference)
  if (direct) return direct
  return getNoteByPath(vaultRoot, reference)
}

function requireRecord(vaultRoot, reference) {
  const record = findRecord(vaultRoot, reference)
  if (!record) {
    const error = new Error(`找不到笔记索引：${reference}`)
    error.code = 'NOTE_NOT_FOUND'
    throw error
  }
  return record
}

/** 显式标 dirty；可附 currentText 同步最新 hash，但不写笔记。 */
export function markNoteDirty(vaultRoot, reference, details = {}) {
  const record = requireRecord(vaultRoot, reference)
  if (typeof details.currentText === 'string') {
    record.bodyHash = hashNoteBody(details.currentText)
    record.managedHash = managedContentHash(details.currentText)
  }
  if (details.bodyHash) record.bodyHash = details.bodyHash
  if (details.managedHash) record.managedHash = details.managedHash
  record.status = 'dirty'
  return writeNoteRecord(vaultRoot, record)
}

export function markNoteClean(vaultRoot, reference, details = {}) {
  const record = requireRecord(vaultRoot, reference)
  if (typeof details.currentText === 'string') {
    record.bodyHash = hashNoteBody(details.currentText)
    record.managedHash = managedContentHash(details.currentText)
  }
  if (details.lastSeq !== undefined || details.seq !== undefined) record.lastSeq = details.lastSeq ?? details.seq
  record.status = 'clean'
  delete record.detachedAt
  return writeNoteRecord(vaultRoot, record)
}

export function markNoteConflict(vaultRoot, reference, details = {}) {
  const record = requireRecord(vaultRoot, reference)
  record.status = 'conflict'
  if (details.reason) record.conflictReason = details.reason
  return writeNoteRecord(vaultRoot, record)
}

/** 只更新索引中的路径与历史，不调用 rename 移动真实文件。 */
export function renameNotePath(vaultRoot, reference, newPath, options = {}) {
  const record = requireRecord(vaultRoot, reference)
  const nextPath = vaultRelativePath(vaultRoot, newPath)
  const previousPath = record.path
  if (previousPath === nextPath) return record
  record.path = nextPath
  record.pathHistory = [...new Set([...(record.pathHistory ?? []), previousPath, nextPath].filter(Boolean))]
  const policy = options.policy ?? defaultNotesPolicy()
  const classification = classifyNotesPath(nextPath, policy)
  record.class = classification.class
  record.authority = classification.authority
  record.freshnessDays = classification.freshnessDays
  record.staging = classification.staging
  record.optional = classification.optional
  record.status = options.status ?? 'dirty'
  delete record.detachedAt
  const saved = writeNoteRecord(vaultRoot, record)
  return { ...saved, previousPath, renamed: true }
}

/** 删除只标 detached，索引文件与真实笔记都保留。 */
export function detachNote(vaultRoot, reference, options = {}) {
  const record = requireRecord(vaultRoot, reference)
  if (record.status !== 'detached') {
    record.status = 'detached'
    record.detachedAt = options.at ?? new Date().toISOString()
    if (options.reason) record.detachReason = options.reason
    return writeNoteRecord(vaultRoot, record)
  }
  return record
}

function frontmatterNoteId(text) {
  const frontmatter = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/)
  if (!frontmatter) return null
  const match = frontmatter[1].match(/^wiki_id:\s*["']?(nte_[A-Za-z0-9_-]{3,64})["']?\s*$/m)
  return match?.[1] ?? null
}

function candidateFiles(classification) {
  if (Array.isArray(classification.files)) return classification.files.filter((file) => file && file.note === true)
  const files = []
  for (const entry of classification.entries ?? []) {
    for (const file of entry.files ?? []) if (file.note === true) files.push(file)
  }
  return files
}

function resolveCandidatePath(vaultRoot, notesRoot, file) {
  const absolutePath = path.join(notesRoot, ...String(file.path).split('/'))
  let relative = toPosix(path.relative(vaultRoot, absolutePath))
  if (!relative || relative === '..' || relative.startsWith('../')) {
    // 外置 notesRoot 仍使用稳定的 notes/ 逻辑路径，真实读取走 absolutePath。
    relative = `notes/${toPosix(file.path)}`
  }
  return { absolutePath, relative }
}

/**
 * 对账并写索引。签名固定为 reconcileNotesIndex(vaultRoot, classification?, options?)。
 * classification 可直接传 classifyNotesTree 的返回值；缺省时本函数加载策略并扫描 vault/notes。
 */
export function reconcileNotesIndex(vaultRoot, classification = null, options = {}) {
  if (classification && !Array.isArray(classification.entries) &&
      (classification.classification || classification.notesRoot || classification.policy || classification.clean || classification.seq !== undefined)) {
    options = { ...classification }
    classification = options.classification ?? null
  }
  const policy = options.policy ?? (classification ? defaultNotesPolicy() : loadNotesPolicy(vaultRoot))
  const scan = classification ?? classifyNotesTree(options.notesRoot ?? path.join(vaultRoot, 'notes'), policy)
  const notesRoot = options.notesRoot ?? scan.root ?? path.join(vaultRoot, 'notes')
  const candidates = candidateFiles(scan)
    .map((file) => ({ file, ...resolveCandidatePath(vaultRoot, notesRoot, file) }))
    .sort((a, b) => a.relative.localeCompare(b.relative))
  const candidatePaths = new Set(candidates.map((candidate) => candidate.relative))
  const records = listNotes(vaultRoot)
  const byId = new Map(records.map((record) => [record.noteId, record]))
  const byPath = new Map(records.map((record) => [record.path, record]))
  const claimed = new Set()
  const touched = new Set()
  const added = []
  const updated = []
  const renamed = []
  const unchanged = []
  const detached = []
  const warnings = [...(scan.warnings ?? [])]
  const now = new Date().toISOString()

  for (const candidate of candidates) {
    let text
    try {
      text = fs.readFileSync(candidate.absolutePath, 'utf8')
    } catch (error) {
      warnings.push({
        code: error?.code === 'ENOENT' ? 'NOTE_DISAPPEARED' : 'NOTE_READ_ERROR',
        path: candidate.relative,
        message: error.message,
      })
      continue
    }

    const bodyHash = hashNoteBody(text)
    const managedHash = managedContentHash(text)
    const embeddedId = frontmatterNoteId(text)
    let record = null
    let identity = 'path'

    if (embeddedId && byId.has(embeddedId) && !claimed.has(embeddedId)) {
      record = byId.get(embeddedId)
      identity = 'wiki_id'
    } else if (byPath.has(candidate.relative) && !claimed.has(byPath.get(candidate.relative).noteId)) {
      record = byPath.get(candidate.relative)
    } else {
      // 改名识别只在旧路径已消失时进行；同内容多候选不猜测，避免串号。
      const matches = records.filter((item) =>
        !claimed.has(item.noteId) &&
        !candidatePaths.has(item.path) &&
        item.bodyHash === bodyHash &&
        item.status !== 'detached',
      )
      if (matches.length === 1) {
        record = matches[0]
        identity = 'bodyHash'
      }
    }

    const isNew = !record
    if (!record) {
      let noteId = embeddedId && !byId.has(embeddedId) ? embeddedId : createNoteId()
      while (byId.has(noteId)) noteId = createNoteId()
      record = {
        noteId,
        path: candidate.relative,
        pathHistory: [candidate.relative],
        class: candidate.file.class,
        authority: candidate.file.authority,
        freshnessDays: candidate.file.freshnessDays,
        maintainer: 'agent',
        bodyHash,
        managedHash,
        lastSeq: options.seq ?? null,
        status: options.clean === true ? 'clean' : 'dirty',
        staging: candidate.file.staging === true,
        optional: candidate.file.optional === true,
        createdAt: now,
        updatedAt: now,
      }
      identity = 'new'
      byId.set(noteId, record)
    }

    const before = isNew ? null : JSON.stringify(record)
    const previousPath = record.path
    const previousStatus = record.status
    const bodyChanged = record.bodyHash !== bodyHash
    const pathChanged = previousPath !== candidate.relative
    const classChanged = record.class !== candidate.file.class
    const metadataChanged = record.authority !== candidate.file.authority || record.freshnessDays !== candidate.file.freshnessDays

    record.path = candidate.relative
    record.pathHistory = [...new Set([...(record.pathHistory ?? []), previousPath, candidate.relative].filter(Boolean))]
    record.class = candidate.file.class
    record.authority = candidate.file.authority
    record.freshnessDays = candidate.file.freshnessDays
    record.staging = candidate.file.staging === true
    record.optional = candidate.file.optional === true
    record.maintainer = 'agent'
    record.bodyHash = bodyHash
    record.managedHash = managedHash
    if (options.seq !== undefined) record.lastSeq = options.seq

    if (isNew || options.clean === true) {
      record.status = options.clean === true ? 'clean' : (isNew ? 'dirty' : record.status)
    } else if (previousStatus === 'detached' || previousStatus === 'conflict') {
      // 冲突需显式解决；detached 笔记重新出现时重新进入 dirty。
      record.status = previousStatus === 'detached' ? 'dirty' : 'conflict'
    } else if (bodyChanged || pathChanged || classChanged || metadataChanged) {
      record.status = 'dirty'
    }
    if (record.status !== 'detached') delete record.detachedAt

    claimed.add(record.noteId)
    touched.add(record.noteId)
    const changed = isNew || before !== JSON.stringify(record)
    if (changed) record = writeNoteRecord(vaultRoot, record)
    byId.set(record.noteId, record)

    if (isNew) added.push(record)
    else if (changed) updated.push(record)
    else unchanged.push(record)
    if (pathChanged) renamed.push({ noteId: record.noteId, from: previousPath, to: candidate.relative, identity })
  }

  for (const original of records) {
    if (claimed.has(original.noteId) || candidatePaths.has(original.path) || original.status === 'detached') continue
    const record = byId.get(original.noteId) ?? original
    record.status = 'detached'
    record.detachedAt = now
    const saved = writeNoteRecord(vaultRoot, record)
    byId.set(saved.noteId, saved)
    detached.push(saved)
  }

  const notes = listNotes(vaultRoot)
  const active = notes.filter((record) => record.status !== 'detached')
  const counts = {
    total: notes.length,
    active: active.length,
    added: added.length,
    updated: updated.length,
    renamed: renamed.length,
    unchanged: unchanged.length,
    detached: detached.length,
    clean: notes.filter((record) => record.status === 'clean').length,
    dirty: notes.filter((record) => record.status === 'dirty').length,
    conflict: notes.filter((record) => record.status === 'conflict').length,
    warnings: warnings.length,
    rootFiles: scan.rootFiles?.length ?? 0,
    unmatched: scan.unmatched?.length ?? 0,
  }
  return {
    notes,
    added,
    updated,
    renamed,
    unchanged,
    detached,
    warnings,
    rootFiles: scan.rootFiles ?? [],
    unmatched: scan.unmatched ?? [],
    counts,
    classification: scan,
    touched: [...touched],
  }
}

export const scanNotesIndex = reconcileNotesIndex

/** 面向 Host 的小型状态ful 封装；底层仍全部是普通文件与同步函数。 */
export class NotesIndex {
  constructor(vaultRoot, options = {}) {
    this.vaultRoot = vaultRoot
    this.options = { ...options }
  }

  reconcile(classification = null, options = {}) {
    return reconcileNotesIndex(this.vaultRoot, classification, { ...this.options, ...options })
  }

  scan(classification = null, options = {}) {
    return this.reconcile(classification, options)
  }

  list(filters = {}) { return listNotes(this.vaultRoot, filters) }
  get(noteId) { return getNote(this.vaultRoot, noteId) }
  getByPath(notePath) { return getNoteByPath(this.vaultRoot, notePath) }
  markDirty(reference, details = {}) { return markNoteDirty(this.vaultRoot, reference, details) }
  markClean(reference, details = {}) { return markNoteClean(this.vaultRoot, reference, details) }
  markConflict(reference, details = {}) { return markNoteConflict(this.vaultRoot, reference, details) }
  rename(reference, newPath, options = {}) { return renameNotePath(this.vaultRoot, reference, newPath, options) }
  detach(reference, options = {}) { return detachNote(this.vaultRoot, reference, options) }
}

export function createNotesIndex(vaultRoot, options = {}) {
  return new NotesIndex(vaultRoot, options)
}

// 简短别名供其他核心模块使用，语义与上面的显式名称一致。
export const markDirty = markNoteDirty
export const renameNote = renameNotePath
export const markDetached = detachNote
