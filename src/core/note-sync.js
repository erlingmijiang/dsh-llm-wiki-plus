// P2 笔记段落级增量同步：只读笔记正文，写 sync 状态、审阅提案与 changeset。
// 真实正文永远由 notes-index 识别身份；本模块不创建、修改、移动或删除笔记。

import fs from 'node:fs'
import path from 'node:path'
import { buildDocumentTree, diffDocumentTrees } from './document-tree.js'
import {
  getNote,
  getNoteByPath,
  listNotes,
  markNoteClean,
} from './notes-index.js'
import { ingestSource } from './ingest-pipeline.js'
import {
  enqueue,
  REVIEW_KINDS,
  REVIEW_SEVERITY,
  shouldThrottle,
} from './review-queue.js'
import { recordChangeset } from './changesets.js'
import { INGEST_PROMPT_VERSION } from './extraction-cache.js'
import { ledgerSourceIndexSync } from './ingest-ledger.js'

export const NOTE_SYNC_SCHEMA = 1
export const NOTE_SYNC_CHUNK_TARGET = 6_000
export const NOTE_SYNC_REVIEW_THROTTLE = 50

function fail(code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, details)
  return error
}

function vaultRootOf(wiki) {
  const vaultRoot = wiki?.vaultRoot
  if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) {
    throw fail('VAULT_ROOT_INVALID', 'wiki.vaultRoot 必须是非空路径字符串')
  }
  return path.resolve(vaultRoot)
}

function assertNoteId(noteId) {
  if (!/^[A-Za-z0-9_-]+$/.test(String(noteId ?? ''))) {
    throw fail('NOTE_ID_INVALID', 'noteId 不合法', { noteId })
  }
  return String(noteId)
}

function syncStatePath(vaultRoot, noteId) {
  return path.join(path.resolve(vaultRoot), '.wiki', 'notes', assertNoteId(noteId), 'sync.json')
}

/** 读取单篇同步状态；不存在返回 null，损坏状态显式报错而不是静默重建。 */
export function readNoteSyncState(vaultRoot, noteId) {
  const filePath = syncStatePath(vaultRoot, noteId)
  if (!fs.existsSync(filePath)) return null
  let state
  try {
    state = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw fail('NOTE_SYNC_STATE_CORRUPT', `同步状态损坏：${filePath}：${error.message}`, {
      cause: error,
      filePath,
    })
  }
  if (!state || typeof state !== 'object' || Array.isArray(state)) {
    throw fail('NOTE_SYNC_STATE_CORRUPT', `同步状态必须是对象：${filePath}`, { filePath })
  }
  return state
}

function atomicWriteJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  const temporary = path.join(
    path.dirname(filePath),
    `.${path.basename(filePath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`,
  )
  try {
    fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
    fs.renameSync(temporary, filePath)
  } finally {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch { /* 保留主异常 */ }
  }
}

function writeState(vaultRoot, state) {
  atomicWriteJson(syncStatePath(vaultRoot, state.noteId), state)
  return state
}

function toPosix(value) {
  return String(value ?? '').replace(/\\/g, '/').replace(/^\.\//, '')
}

function isInside(root, candidate, allowRoot = false) {
  const relative = path.relative(root, candidate)
  if (!relative) return allowRoot
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function resolveRecord(vaultRoot, reference) {
  const key = typeof reference === 'object' && reference !== null
    ? reference.noteId ?? reference.note_id ?? reference.path
    : reference
  if (typeof key !== 'string' || !key.trim()) {
    throw fail('NOTE_REFERENCE_INVALID', 'reference 必须是 noteId、索引路径或笔记索引记录')
  }
  let record = getNote(vaultRoot, key)
  if (!record) record = getNoteByPath(vaultRoot, toPosix(key))
  if (!record && !toPosix(key).startsWith('notes/')) {
    record = getNoteByPath(vaultRoot, `notes/${toPosix(key)}`)
  }
  if (!record) throw fail('NOTE_NOT_FOUND', `找不到笔记索引：${key}`, { reference: key })
  return record
}

/** 把索引的 notes/ 逻辑路径解析到 notesRoot，并同时检查词法路径与真实路径。 */
function resolveNoteFile(vaultRoot, notesRoot, record) {
  const root = path.resolve(notesRoot ?? path.join(vaultRoot, 'notes'))
  const stored = toPosix(record.path)
  if (!stored || stored.includes('\0')) {
    throw fail('NOTE_PATH_INVALID', '笔记索引路径为空或含 NUL', { path: record.path })
  }
  const relative = stored === 'notes' ? '' : stored.startsWith('notes/') ? stored.slice(6) : null
  if (relative === null || !relative || path.isAbsolute(stored)) {
    throw fail('NOTE_PATH_OUTSIDE', `笔记路径必须位于 notesRoot 对应的 notes/ 下：${stored}`, { path: stored })
  }
  const absolutePath = path.resolve(root, ...relative.split('/'))
  if (!isInside(root, absolutePath)) {
    throw fail('NOTE_PATH_OUTSIDE', `笔记路径越出 notesRoot：${stored}`, { path: stored, notesRoot: root })
  }

  const exists = fs.existsSync(absolutePath)
  if (exists) {
    const realRoot = fs.realpathSync(root)
    const realPath = fs.realpathSync(absolutePath)
    if (!isInside(realRoot, realPath)) {
      throw fail('NOTE_PATH_OUTSIDE', `笔记真实路径越出 notesRoot：${stored}`, {
        path: stored,
        notesRoot: realRoot,
        realPath,
      })
    }
    if (!fs.statSync(realPath).isFile()) {
      throw fail('NOTE_PATH_INVALID', `笔记目标不是普通文件：${stored}`, { path: stored })
    }
    return { absolutePath: realPath, exists: true, notesRoot: root }
  }
  return { absolutePath, exists: false, notesRoot: root }
}

function sourceReference(vaultRoot, resolved) {
  const relative = path.relative(vaultRoot, resolved.absolutePath)
  if (!relative || path.isAbsolute(relative)) {
    throw fail('NOTE_SYNC_SOURCE_UNSUPPORTED', '当前 ingestSource 需要 notesRoot 与 vault 位于同一文件系统卷', {
      vaultRoot,
      notesRoot: resolved.notesRoot,
    })
  }
  return toPosix(relative)
}

function unique(values) {
  return [...new Set((values ?? []).filter((value) => typeof value === 'string' && value.length > 0))]
}

function safeCut(text, start, hardEnd, target) {
  if (hardEnd >= text.length) return text.length
  const minimum = Math.max(start + 1, hardEnd - Math.max(200, Math.floor(target * 0.35)))
  let end = hardEnd
  // 优先在段落、换行、句子或空白边界断开；找不到时仍按硬边界前进。
  const separators = ['\n\n', '\n', '。', '！', '？', '. ', '! ', '? ', ' ']
  for (const separator of separators) {
    const at = text.lastIndexOf(separator, hardEnd - 1)
    if (at >= minimum) {
      end = at + separator.length
      break
    }
  }
  // 不拆 CRLF 与 UTF-16 代理对；返回的全局区间始终可由原文 slice 复核。
  if (end > start && text[end - 1] === '\r' && text[end] === '\n') end--
  if (end > start && /[\uD800-\uDBFF]/.test(text[end - 1]) && /[\uDC00-\uDFFF]/.test(text[end] ?? '')) end--
  return end > start ? end : Math.min(start + 1, text.length)
}

function makeChunk(text, index, start, end, sections) {
  const byKey = new Map()
  for (const section of sections) {
    if (!byKey.has(section.key)) byKey.set(section.key, section.hash)
  }
  const sectionKeys = [...byKey.keys()]
  return {
    index,
    start,
    end,
    text: text.slice(start, end),
    sectionKeys,
    sectionHashes: sectionKeys.map((key) => byKey.get(key)),
  }
}

/**
 * 将所选段按原文顺序打包。只有原文中直接相邻的段才合并，避免把未变化段重新摄入。
 * 超长段按安全字符边界拆分，所有 start/end 都是当前笔记的全局字符坐标。
 */
export function chunkNoteSections(text, sections, target = NOTE_SYNC_CHUNK_TARGET) {
  const size = Number.isSafeInteger(target) && target > 0 ? target : NOTE_SYNC_CHUNK_TARGET
  const ordered = [...(sections ?? [])].sort((a, b) => a.start - b.start || a.end - b.end)
  const chunks = []
  let pending = null

  const flush = () => {
    if (!pending) return
    chunks.push(makeChunk(text, chunks.length, pending.start, pending.end, pending.sections))
    pending = null
  }

  for (const section of ordered) {
    if (!section || !Number.isInteger(section.start) || !Number.isInteger(section.end) || section.end <= section.start) continue
    if (pending && (pending.start !== null) && (section.start !== pending.end || section.end - pending.start > size)) flush()
    if (!pending) pending = { start: section.start, end: section.end, sections: [section] }
    else {
      pending.end = section.end
      pending.sections.push(section)
    }

    // 单段超过目标长度时，先冲刷此前小段，再仅拆分这个段。
    if (pending.end - pending.start > size) {
      if (pending.sections.length > 1) {
        const previousSections = pending.sections.slice(0, -1)
        const previousEnd = previousSections[previousSections.length - 1].end
        chunks.push(makeChunk(text, chunks.length, pending.start, previousEnd, previousSections))
        pending = { start: section.start, end: section.end, sections: [section] }
      }
      let cursor = section.start
      while (section.end - cursor > size) {
        const end = safeCut(text, cursor, Math.min(cursor + size, section.end), size)
        chunks.push(makeChunk(text, chunks.length, cursor, end, [section]))
        cursor = end
      }
      pending = cursor < section.end ? { start: cursor, end: section.end, sections: [section] } : null
    }
  }
  flush()
  return chunks.map((chunk, index) => ({ ...chunk, index }))
}

function claimIdsOf(value) {
  if (Array.isArray(value)) {
    return unique(value.map((item) => typeof item === 'string'
      ? item
      : item?.id ?? item?.claimId ?? item?.targetId))
  }
  if (value && typeof value === 'object') return Object.keys(value)
  return []
}

function sectionKeysOf(value) {
  if (Array.isArray(value)) return unique(value.map((item) => typeof item === 'string' ? item : item?.key))
  if (typeof value === 'string') return value ? [value] : []
  return []
}

function claimMetadata(result) {
  const metadata = new Map()
  const add = (id, value) => {
    if (!id) return
    const previous = metadata.get(id) ?? {}
    metadata.set(id, { ...previous, ...(typeof value === 'object' && value !== null ? value : {}) })
  }
  const addList = (list) => {
    if (!Array.isArray(list)) return
    for (const item of list) {
      if (item && typeof item === 'object') add(item.id ?? item.claimId ?? item.targetId, item)
    }
  }
  addList(result?.claimDetails)
  if (Array.isArray(result?.claims)) addList(result.claims)
  addList(result?.claimIds)
  addList(result?.reusedClaimIds)
  for (const field of ['claimMappings', 'claimSections', 'claimsById']) {
    const values = result?.[field]
    if (!values || typeof values !== 'object' || Array.isArray(values)) continue
    for (const [id, value] of Object.entries(values)) {
      add(id, field === 'claimSections' && Array.isArray(value) ? { sectionKeys: value } : value)
    }
  }
  const bySection = result?.claimsBySection
  if (bySection && typeof bySection === 'object' && !Array.isArray(bySection)) {
    for (const [sectionKey, ids] of Object.entries(bySection)) {
      for (const id of claimIdsOf(ids)) {
        const prior = metadata.get(id) ?? {}
        add(id, { ...prior, sectionKeys: [...sectionKeysOf(prior.sectionKeys), sectionKey] })
      }
    }
  }
  return metadata
}

function sectionHashMap(chunks) {
  const hashes = new Map()
  for (const chunk of chunks) {
    for (const [index, key] of chunk.sectionKeys.entries()) {
      if (!hashes.has(key)) hashes.set(key, chunk.sectionHashes[index])
    }
  }
  return hashes
}

function chunkKeysFromLoc(loc, chunks) {
  const match = typeof loc === 'string' ? /^chunk:(\d+(?:,\d+)*)$/.exec(loc) : null
  if (!match) return []
  const keys = []
  for (const value of match[1].split(',')) {
    const index = Number(value)
    const chunk = chunks.find((item) => item.index === index) ?? chunks[index]
    if (chunk) keys.push(...chunk.sectionKeys)
  }
  return unique(keys)
}

/** 用真实证据的全局字符区间或 chunk 位置定位段；绝不因首次全量就把所有断言挂到所有段。 */
function locateClaimSections(claim, record, previous, chunks, tree) {
  const evidence = claim?.ev ?? claim?.evidence
  if (!Array.isArray(evidence)) return { keys: [], method: 'unavailable', partial: false, evidence: undefined }
  const rangeKeys = []
  const chunkKeys = []
  let noteEvidence = 0
  let locatedEvidence = 0
  for (const item of evidence) {
    if (!evidenceBelongsToNote(item, record, previous)) continue
    noteEvidence++
    const before = rangeKeys.length + chunkKeys.length
    const start = item?.char_start
    const end = item?.char_end
    if (Number.isInteger(start) && Number.isInteger(end) && end >= start) {
      for (const segment of tree?.segments ?? []) {
        if (start < segment.end && Math.max(end, start + 1) > segment.start) rangeKeys.push(segment.key)
      }
    }
    // 有精确字符区间时不再叠加旧 loc=chunk:N，避免复用断言被误挂到本次变化段。
    if (rangeKeys.length + chunkKeys.length === before) chunkKeys.push(...chunkKeysFromLoc(item?.loc, chunks))
    if (rangeKeys.length + chunkKeys.length > before) locatedEvidence++
  }
  return {
    keys: unique([...rangeKeys, ...chunkKeys]),
    method: rangeKeys.length ? (chunkKeys.length ? 'evidence-range+chunk' : 'evidence-range') : chunkKeys.length ? 'evidence-chunk' : 'unavailable',
    partial: noteEvidence > locatedEvidence,
    evidence,
  }
}

async function mergeClaimMappings(wiki, record, previousState, result, chunks, tree) {
  const claims = { ...(previousState?.claims ?? {}) }
  const metadata = claimMetadata(result)
  const newIds = claimIdsOf(result?.claimIds)
  const reusedIds = claimIdsOf(result?.reusedClaimIds)
  const selectedKeys = unique(chunks.flatMap((chunk) => chunk.sectionKeys))
  const chunkHashes = sectionHashMap(chunks)
  const treeHashes = new Map((tree?.segments ?? []).map((segment) => [segment.key, segment.hash]))
  const reader = createClaimReader(wiki)
  const now = new Date().toISOString()

  for (const id of [...newIds, ...reusedIds]) {
    const prior = claims[id] ?? {}
    const detail = metadata.get(id) ?? {}
    const current = await reader.get(id)
    const located = locateClaimSections(current, record, previousState, chunks, tree)
    const explicitKeys = sectionKeysOf(detail.sectionKeys ?? detail.sections)
    let sectionKeys = located.keys
    let mappingMethod = located.method
    let mappingFallback = false
    if (!sectionKeys.length && explicitKeys.length) {
      sectionKeys = explicitKeys
      mappingMethod = 'explicit'
    } else if (!sectionKeys.length && prior.sectionKeys?.length && prior.mappingFallback !== true) {
      sectionKeys = sectionKeysOf(prior.sectionKeys)
      mappingMethod = 'previous'
    } else if (!sectionKeys.length) {
      // 只有完全无定位信息时才保守挂到本次所选段，并留下可审计标记。
      sectionKeys = selectedKeys
      mappingMethod = 'fallback-selected-chunks'
      mappingFallback = true
    }
    const sectionHashes = sectionKeys.map((key) => {
      if (treeHashes.has(key)) return treeHashes.get(key)
      if (chunkHashes.has(key)) return chunkHashes.get(key)
      if (Array.isArray(detail.sectionHashes)) {
        const index = explicitKeys.indexOf(key)
        if (index >= 0) return detail.sectionHashes[index]
      }
      if (detail.sectionHashes?.[key] !== undefined) return detail.sectionHashes[key]
      const priorIndex = (prior.sectionKeys ?? []).indexOf(key)
      return priorIndex >= 0 && Array.isArray(prior.sectionHashes) ? prior.sectionHashes[priorIndex] : null
    })
    const evidence = located.evidence ?? detail.ev ?? detail.evidence ?? prior.ev ?? prior.evidence
    claims[id] = {
      ...prior,
      claimId: id,
      sectionKeys: unique(sectionKeys),
      sectionHashes,
      sectionMapping: mappingMethod,
      mappingFallback,
      mappingPartial: located.partial,
      sourceHash: tree.sourceHash,
      ...(evidence !== undefined ? { ev: evidence } : {}),
      ...(detail.supportNoteIds ?? prior.supportNoteIds ? { supportNoteIds: detail.supportNoteIds ?? prior.supportNoteIds } : {}),
      ...(current?.status ?? detail.status ?? prior.status ? { status: current?.status ?? detail.status ?? prior.status } : {}),
      ...(detail.independentlySupported ?? prior.independentlySupported) !== undefined
        ? { independentlySupported: detail.independentlySupported ?? prior.independentlySupported }
        : {},
      reused: reusedIds.includes(id),
      updatedAt: now,
    }
  }
  return { claims, newIds, reusedIds }
}

function historyKey(noteId, claimId, op, sourceHash) {
  return [noteId, claimId, op, sourceHash].map((value) => String(value ?? '')).join('\u0000')
}

function historyKeys(state) {
  return new Set((state?.reviewHistory ?? []).map((entry) => historyKey(
    entry.noteId ?? state?.noteId,
    entry.claim ?? entry.claimId ?? entry.targetId,
    entry.op,
    entry.sourceHash,
  )))
}

function currentStatus(value) {
  return !['retracted', 'retired', 'refuted', 'superseded'].includes(value?.status)
}

function proposalsForDiff(previous, diff, noteId, sourceHash) {
  const changed = new Map((diff.changed ?? []).map((item) => [item.before.key, item.after]))
  const removed = new Map((diff.removed ?? []).map((segment) => [segment.key, segment]))
  const proposals = []
  for (const [claimId, mapping] of Object.entries(previous?.claims ?? {})) {
    if (!currentStatus(mapping)) continue
    const keys = sectionKeysOf(mapping.sectionKeys)
    const changedKeys = keys.filter((key) => changed.has(key))
    const removedKeys = keys.filter((key) => removed.has(key))
    if (changedKeys.length) {
      proposals.push({
        op: 'reverify',
        targetId: claimId,
        sectionKeys: changedKeys,
        reason: `笔记段发生变化，需要复核断言：${changedKeys.join(', ')}`,
        noteId,
        sourceHash,
      })
    }
    if (removedKeys.length) {
      proposals.push({
        op: 'retract',
        targetId: claimId,
        sectionKeys: removedKeys,
        reason: `支撑段已从笔记消失，需要审阅撤回：${removedKeys.join(', ')}`,
        noteId,
        sourceHash,
      })
    }
  }
  return proposals
}

function createClaimReader(wiki) {
  const method = typeof wiki?.getClaim === 'function'
    ? wiki.getClaim.bind(wiki)
    : typeof wiki?.readClaim === 'function'
      ? wiki.readClaim.bind(wiki)
      : null
  const listMethod = typeof wiki?.allClaims === 'function'
    ? wiki.allClaims.bind(wiki)
    : typeof wiki?.listClaims === 'function'
      ? wiki.listClaims.bind(wiki)
      : null
  let listed = null
  return {
    supported: Boolean(method || listMethod || wiki?.claims),
    async get(id) {
      if (method) {
        try { return await method(id) ?? null } catch { return null }
      }
      if (listMethod && listed === null) {
        try {
          const value = await listMethod()
          listed = new Map((Array.isArray(value) ? value : Object.values(value ?? {}))
            .filter((claim) => claim?.id)
            .map((claim) => [claim.id, claim]))
        } catch { listed = new Map() }
      }
      if (listed) return listed.get(id) ?? null
      if (wiki?.claims instanceof Map) return wiki.claims.get(id) ?? null
      if (Array.isArray(wiki?.claims)) return wiki.claims.find((claim) => claim?.id === id) ?? null
      if (wiki?.claims && typeof wiki.claims === 'object') return wiki.claims[id] ?? null
      return undefined
    },
  }
}

/**
 * 把「已经通过 source_ingested 摄入、但还没有笔记同步基线」的未修改笔记
 * 用程序补上 sync.json 基线（0 模型调用）。只有内容哈希与台账一致才登记；
 * 真实修改过、台账缺失或 source_stale 的笔记保持 dirty，继续交给增量同步/模型处理。
 */
export async function adoptIngestedNoteBaselines(wiki, options = {}) {
  const vaultRoot = vaultRootOf(wiki)
  const notes = listNotes(vaultRoot)
  const candidates = []
  for (const record of notes) {
    if (record.status === 'detached' || record.status === 'conflict') continue
    let hasState = false
    try { hasState = fs.existsSync(syncStatePath(vaultRoot, record.noteId)) } catch { hasState = true }
    if (!hasState) candidates.push(record)
  }
  if (!candidates.length) return { adopted: 0, checked: 0, skipped: 0 }

  let ledger
  try { ledger = options.ledgerIndex ?? ledgerSourceIndexSync(vaultRoot) } catch { return { adopted: 0, checked: candidates.length, skipped: candidates.length } }
  const matched = []
  for (const record of candidates) {
    const status = ledger.get(record.path)
    if (!status || status.lastStateOp !== 'source_ingested') continue
    const bodyHash = String(record.bodyHash ?? '').replace(/^sha256:/, '')
    const ledgerHash = String(status.lastHash ?? '').replace(/^sha256:/, '')
    if (!bodyHash || !ledgerHash || bodyHash !== ledgerHash) continue
    matched.push({ record, ledger: status })
  }
  if (!matched.length) return { adopted: 0, checked: candidates.length, skipped: candidates.length }

  // 一次性把现有断言按证据路径分组，再为每篇笔记建立「claim → 段落」映射，
  // 这样以后真的改动某个段落时仍能对相关断言提出 reverify/retract 提案。
  const claims = Array.isArray(options.claims) ? options.claims : await wiki.allClaims()
  const activePaths = new Set(matched.map(({ record }) => record.path))
  const byPath = new Map()
  for (const claim of claims) {
    const evidence = Array.isArray(claim?.ev) ? claim.ev : []
    if (!evidence.length) continue
    const grouped = new Map()
    for (const ev of evidence) {
      const src = toPosix(ev?.src ?? ev?.path)
      if (!activePaths.has(src)) continue
      let list = grouped.get(src)
      if (!list) { list = []; grouped.set(src, list) }
      list.push(ev)
    }
    for (const [src, evs] of grouped) {
      let list = byPath.get(src)
      if (!list) { list = []; byPath.set(src, list) }
      list.push({
        claim,
        ev: evs,
        independent: evidence.every((ev) => toPosix(ev?.src ?? ev?.path) === src),
      })
    }
  }

  let adopted = 0
  let skipped = 0
  for (const { record, ledger: status } of matched) {
    try {
      const resolved = resolveNoteFile(vaultRoot, options.notesRoot, record)
      if (!resolved.exists) { skipped++; continue }
      const text = fs.readFileSync(resolved.absolutePath, 'utf8')
      const tree = buildDocumentTree(text)
      const bodyHash = String(record.bodyHash ?? '')
      if (bodyHash && tree.sourceHash !== bodyHash) { skipped++; continue }
      const sourceRef = sourceReference(vaultRoot, resolved)
      const now = new Date().toISOString()
      const segmentByKey = new Map((tree.segments ?? []).map((segment) => [segment.key, segment]))
      const claimMap = {}
      for (const entry of byPath.get(record.path) ?? []) {
        const keys = new Set()
        let partial = false
        for (const ev of entry.ev) {
          let located = false
          const start = ev?.char_start
          const end = ev?.char_end
          if (Number.isInteger(start) && Number.isInteger(end) && end >= start) {
            for (const segment of tree.segments ?? []) {
              if (start < segment.end && Math.max(end, start + 1) > segment.start) { keys.add(segment.key); located = true }
            }
          } else if (typeof ev?.quote === 'string' && ev.quote.trim()) {
            const at = text.indexOf(ev.quote)
            if (at >= 0) {
              const quoteEnd = at + ev.quote.length
              for (const segment of tree.segments ?? []) {
                if (at < segment.end && Math.max(quoteEnd, at + 1) > segment.start) { keys.add(segment.key); located = true }
              }
            }
          }
          if (!located) partial = true
        }
        const fallback = keys.size === 0
        if (fallback) for (const segment of tree.segments ?? []) keys.add(segment.key)
        const sectionKeys = unique([...keys])
        const sectionHashes = sectionKeys.map((key) => segmentByKey.get(key)?.hash ?? null)
        const claimId = entry.claim.id
        if (!claimId) continue
        claimMap[claimId] = {
          claimId,
          sectionKeys,
          sectionHashes,
          sectionMapping: fallback ? 'baseline-fallback' : 'baseline-evidence',
          mappingFallback: fallback,
          mappingPartial: partial || !entry.independent,
          sourceHash: tree.sourceHash,
          ev: entry.claim.ev,
          status: entry.claim.status,
          independentlySupported: entry.independent,
          reused: false,
          updatedAt: now,
        }
      }
      if (options.dryRun) { adopted++; continue }
      const state = {
        schema: NOTE_SYNC_SCHEMA,
        noteId: record.noteId,
        path: record.path,
        pathHistory: record.pathHistory ?? [record.path],
        sourceRef,
        sourceRefHistory: [sourceRef],
        sourceHash: tree.sourceHash,
        tree,
        outline: null,
        claims: claimMap,
        reviewHistory: [],
        model: 'programmatic-baseline',
        provider: 'ingest-ledger',
        promptVersion: INGEST_PROMPT_VERSION,
        lastSeq: record.lastSeq ?? null,
        createdAt: now,
        updatedAt: now,
        baseline: {
          source: 'ingest-ledger',
          ledgerTs: status.lastIngestTs ?? status.lastTs ?? null,
          adoptedAt: now,
        },
      }
      writeState(vaultRoot, state)
      markNoteClean(vaultRoot, record.noteId, { currentText: text, lastSeq: record.lastSeq ?? undefined })
      adopted++
    } catch {
      skipped++
    }
  }
  return { adopted, checked: candidates.length, skipped }
}

function evidenceBelongsToNote(evidence, record, previous) {
  if (!evidence || typeof evidence !== 'object') return false
  const noteId = record.noteId
  if ([evidence.noteId, evidence.note_id, evidence.source_id].includes(noteId)) return true
  const src = toPosix(evidence.src ?? evidence.path)
  const paths = unique([
    record.path,
    record.sourceRef,
    previous?.path,
    previous?.sourceRef,
    ...(record.pathHistory ?? []),
    ...(previous?.pathHistory ?? []),
    ...(previous?.sourceRefHistory ?? []),
  ])
  return Boolean(src && paths.includes(src))
}

function independentlySupported(claim, mapping, record, previous) {
  const supportNoteIds = claim?.supportNoteIds ?? claim?.noteIds ?? mapping?.supportNoteIds
  if (Array.isArray(supportNoteIds)) return supportNoteIds.length > 0 && supportNoteIds.every((id) => id === record.noteId)
  const evidence = claim?.ev ?? claim?.evidence ?? mapping?.ev ?? mapping?.evidence
  if (Array.isArray(evidence) && evidence.length) {
    return evidence.every((item) => evidenceBelongsToNote(item, record, previous))
  }
  return mapping?.independentlySupported === true
}

async function detachedProposals(wiki, previous, record, sourceHash) {
  const reader = createClaimReader(wiki)
  const proposals = []
  for (const [claimId, mapping] of Object.entries(previous?.claims ?? {})) {
    const claim = await reader.get(claimId)
    // 有当前库读取能力但断言已不存在时，不为历史幽灵生成提案。
    if (reader.supported && !claim) continue
    const current = claim ?? mapping
    if (!currentStatus(current)) continue
    if (!independentlySupported(claim, mapping, record, previous)) continue
    proposals.push({
      op: 'retract',
      targetId: claimId,
      sectionKeys: sectionKeysOf(mapping.sectionKeys),
      reason: '笔记已 detached 或文件消失，且该笔记是当前断言的独立支撑',
      noteId: record.noteId,
      sourceHash,
    })
  }
  return proposals
}

function pendingProposals(proposals, state) {
  const seen = historyKeys(state)
  return proposals.filter((proposal) => !seen.has(historyKey(
    proposal.noteId,
    proposal.targetId,
    proposal.op,
    proposal.sourceHash,
  )))
}

async function emitProposals(vaultRoot, state, proposals) {
  const emitted = []
  let duplicates = 0
  let throttled = false
  let remaining = 0
  const seen = historyKeys(state)

  for (const proposal of proposals) {
    const key = historyKey(proposal.noteId, proposal.targetId, proposal.op, proposal.sourceHash)
    if (seen.has(key)) { duplicates++; continue }
    if (await shouldThrottle(vaultRoot, NOTE_SYNC_REVIEW_THROTTLE)) {
      throttled = true
      remaining = proposals.slice(proposals.indexOf(proposal))
        .filter((item) => !seen.has(historyKey(item.noteId, item.targetId, item.op, item.sourceHash))).length
      break
    }
    const payload = {
      op: proposal.op,
      targetId: proposal.targetId,
      reason: proposal.reason,
      noteId: proposal.noteId,
      sourceHash: proposal.sourceHash,
    }
    const review = enqueue(vaultRoot, {
      kind: REVIEW_KINDS.CLAIM_UPDATE,
      severity: REVIEW_SEVERITY.SUGGESTION,
      title: `${proposal.op === 'retract' ? '撤回' : '复核'}笔记断言 ${proposal.targetId}`,
      payload,
    })
    const entry = {
      noteId: proposal.noteId,
      claim: proposal.targetId,
      claimId: proposal.targetId,
      op: proposal.op,
      sourceHash: proposal.sourceHash,
      sectionKeys: proposal.sectionKeys,
      reviewId: review.id,
      createdAt: review.createdAt,
    }
    state.reviewHistory = [...(state.reviewHistory ?? []), entry]
    seen.add(key)
    emitted.push({ ...proposal, reviewId: review.id })
    // 后续步骤失败也保留已入队记录，重试不会重复提案；此时仍保留旧 tree/sourceHash。
    writeState(vaultRoot, state)
  }
  return { emitted, duplicates, throttled, remaining }
}

function changesetInput(vaultRoot, record, options, status, result, claimOps = []) {
  return {
    actor: options.actor ?? 'agent:note-sync',
    intent: `P2 增量同步笔记 ${record.noteId}`,
    status,
    noteOps: [],
    claimOps,
    ontologyOps: [],
    result: { noteId: record.noteId, path: record.path, vaultRoot: undefined, ...result },
  }
}

function assertOps(ids, record, sourceHash) {
  return ids.map((id) => ({ op: 'assert', targetId: id, claim: id, noteId: record.noteId, sourceHash }))
}

function proposalOps(proposals) {
  return proposals.map((proposal) => ({
    op: proposal.op,
    targetId: proposal.targetId,
    reviewId: proposal.reviewId,
    noteId: proposal.noteId,
    sourceHash: proposal.sourceHash,
  }))
}

function failureResult(vaultRoot, record, options, error) {
  let changeset = null
  let failureRecordError = null
  try {
    changeset = recordChangeset(vaultRoot, changesetInput(vaultRoot, record, options, 'failed', {
      error: error.message,
      code: error.code ?? 'NOTE_SYNC_FAILED',
    }))
  } catch (recordError) {
    failureRecordError = recordError.message
  }
  return {
    status: 'failed',
    clean: false,
    noteId: record.noteId,
    path: record.path,
    error: error.message,
    code: error.code ?? 'NOTE_SYNC_FAILED',
    seq: changeset?.seq ?? null,
    changesetId: changeset?.id ?? null,
    ...(failureRecordError ? { failureRecordError } : {}),
  }
}

function cancelledError(message = '同步已停止（当前模型请求已取消）') {
  const error = new Error(message)
  error.code = 'SYNC_CANCELLED'
  return error
}

function cancelledResult(record, message = '同步已停止（当前模型请求已取消）') {
  return {
    status: 'cancelled',
    clean: false,
    cancelled: true,
    noteId: record.noteId,
    path: record.path,
    error: message,
    code: 'SYNC_CANCELLED',
    llmCalls: 0,
    proposals: [],
    duplicates: 0,
    throttled: false,
  }
}

/**
 * 同步单篇笔记。返回值始终带 noteId/status/seq；调用方输入错误与未知笔记会抛错，
 * 摄入、提案、状态或索引写入失败则记录 failed changeset 并返回 status=failed。
 */
export async function syncNoteIncremental(wiki, reference, options = {}) {
  options = options && typeof options === 'object' ? options : {}
  const vaultRoot = vaultRootOf(wiki)
  const record = resolveRecord(vaultRoot, reference)
  const ingest = options.ingest ?? ingestSource
  const target = options.chunkTargetChars ?? NOTE_SYNC_CHUNK_TARGET
  const promptVersion = options.promptVersion ?? INGEST_PROMPT_VERSION
  let state = null
  const isCancelled = () => Boolean(options.signal?.aborted)

  try {
    if (isCancelled()) return cancelledResult(record)
    if (typeof ingest !== 'function') throw fail('NOTE_SYNC_INGEST_INVALID', 'options.ingest 必须是函数')
    state = readNoteSyncState(vaultRoot, record.noteId)
    if (state) {
      state = {
        ...state,
        noteId: record.noteId,
        claims: { ...(state.claims ?? {}) },
        reviewHistory: [...(state.reviewHistory ?? [])],
      }
    }

    const resolved = resolveNoteFile(vaultRoot, options.notesRoot, record)
    const detached = record.status === 'detached' || !resolved.exists
    if (detached) {
      const sourceHash = state?.sourceHash ?? record.bodyHash ?? null
      const plans = await detachedProposals(wiki, state, record, sourceHash)
      if (!state) state = {
        schema: NOTE_SYNC_SCHEMA,
        noteId: record.noteId,
        path: record.path,
        sourceHash,
        tree: null,
        outline: null,
        claims: {},
        reviewHistory: [],
        createdAt: new Date().toISOString(),
      }
      const review = await emitProposals(vaultRoot, state, plans)
      const changeset = recordChangeset(vaultRoot, changesetInput(vaultRoot, record, options, 'observed', {
        kind: resolved.exists ? 'detached' : 'missing',
        sourceHash,
        proposals: review.emitted.length,
        duplicates: review.duplicates,
        throttled: review.throttled,
        remaining: review.remaining,
      }, proposalOps(review.emitted)))
      state.lastSeq = changeset.seq
      state.lastChangeset = changeset.id
      state.updatedAt = new Date().toISOString()
      writeState(vaultRoot, state)
      return {
        status: review.throttled ? 'throttled' : resolved.exists ? 'detached' : 'missing',
        clean: false,
        detached: true,
        missing: !resolved.exists,
        noteId: record.noteId,
        path: record.path,
        sourceHash,
        llmCalls: 0,
        proposals: review.emitted,
        duplicates: review.duplicates,
        throttled: review.throttled,
        remaining: review.remaining,
        seq: changeset.seq,
        changesetId: changeset.id,
      }
    }

    const sourceRef = sourceReference(vaultRoot, resolved)
    const text = fs.readFileSync(resolved.absolutePath, 'utf8')
    const tree = buildDocumentTree(text)
    const sameSource = state?.sourceHash === tree.sourceHash
    const samePath = state?.path === record.path

    // 内容未变（包括纯改名）绝不调用 LLM/ingest；纯改名只更新派生状态中的路径。
    if (state && sameSource) {
      const changeset = recordChangeset(vaultRoot, changesetInput(vaultRoot, record, options, 'observed', {
        kind: samePath ? 'clean' : 'rename',
        sourceHash: tree.sourceHash,
        llmCalls: 0,
        previousPath: state.path,
      }))
      const now = new Date().toISOString()
      const next = {
        ...state,
        schema: NOTE_SYNC_SCHEMA,
        noteId: record.noteId,
        path: record.path,
        pathHistory: unique([...(state.pathHistory ?? []), state.path, record.path]),
        sourceRef,
        sourceRefHistory: unique([...(state.sourceRefHistory ?? []), state.sourceRef, sourceRef]),
        sourceHash: tree.sourceHash,
        tree,
        model: options.model ?? state.model ?? 'unknown',
        provider: options.provider ?? state.provider ?? 'unknown',
        promptVersion,
        lastSeq: changeset.seq,
        lastChangeset: changeset.id,
        createdAt: state.createdAt ?? now,
        updatedAt: now,
      }
      writeState(vaultRoot, next)
      const clean = markNoteClean(vaultRoot, record.noteId, { currentText: text, lastSeq: changeset.seq })
      return {
        status: samePath ? 'clean' : 'renamed',
        clean: true,
        renamed: !samePath,
        noteId: record.noteId,
        path: record.path,
        sourceHash: tree.sourceHash,
        llmCalls: 0,
        proposals: [],
        duplicates: 0,
        throttled: false,
        seq: changeset.seq,
        changesetId: changeset.id,
        lastSeq: clean.lastSeq,
      }
    }

    const previousTree = state?.tree ?? null
    const diff = previousTree
      ? diffDocumentTrees(previousTree, tree)
      : { added: [...tree.segments], removed: [], changed: [], unchanged: [] }
    const selectedSections = [
      ...(diff.added ?? []),
      ...(diff.changed ?? []).map((item) => item.after),
    ].sort((a, b) => a.start - b.start || a.end - b.end)
    const chunks = chunkNoteSections(text, selectedSections, target)
    const plans = proposalsForDiff(state, diff, record.noteId, tree.sourceHash)

    // 预检节流：队列已满时连 ingest 也不执行，避免新断言已落库而状态仍停在旧树。
    if (pendingProposals(plans, state).length && await shouldThrottle(vaultRoot, NOTE_SYNC_REVIEW_THROTTLE)) {
      const changeset = recordChangeset(vaultRoot, changesetInput(vaultRoot, record, options, 'observed', {
        kind: 'throttled',
        sourceHash: tree.sourceHash,
        llmCalls: 0,
        remaining: pendingProposals(plans, state).length,
      }))
      return {
        status: 'throttled',
        clean: false,
        noteId: record.noteId,
        path: record.path,
        sourceHash: tree.sourceHash,
        llmCalls: 0,
        proposals: [],
        duplicates: plans.length - pendingProposals(plans, state).length,
        throttled: true,
        remaining: pendingProposals(plans, state).length,
        seq: changeset.seq,
        changesetId: changeset.id,
      }
    }

    let ingestResult = null
    if (chunks.length) {
      if (isCancelled()) throw cancelledError()
      ingestResult = await ingest(wiki, sourceRef, {
        force: true,
        resume: false,
        chunks,
        documentTree: tree,
        outline: state?.outline ?? null,
        syncMode: true,
        llm: options.llm,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(typeof options.ingestProgress === 'function' ? { onProgress: options.ingestProgress } : {}),
        model: options.model,
        provider: options.provider,
        promptVersion,
        ...(options.alignmentBackend ? { alignmentBackend: options.alignmentBackend } : {}),
        ...(options.cache !== undefined ? { cache: options.cache } : {}),
      })
      if (isCancelled()) throw cancelledError()
      if (ingestResult?.status === 'failed') {
        throw fail('NOTE_SYNC_INGEST_FAILED', ingestResult.error ?? 'ingest 返回 failed', { ingestResult })
      }
    }

    if (!state) state = {
      schema: NOTE_SYNC_SCHEMA,
      noteId: record.noteId,
      path: record.path,
      sourceRef,
      sourceRefHistory: [sourceRef],
      sourceHash: null,
      tree: null,
      outline: null,
      claims: {},
      reviewHistory: [],
      createdAt: new Date().toISOString(),
    }
    const review = await emitProposals(vaultRoot, state, plans)
    const merged = await mergeClaimMappings(wiki, { ...record, sourceRef }, state, ingestResult ?? {}, chunks, tree)
    if (isCancelled()) throw cancelledError()
    const newClaimOps = assertOps(merged.newIds, record, tree.sourceHash)
    const changeset = recordChangeset(vaultRoot, changesetInput(
      vaultRoot,
      record,
      options,
      newClaimOps.length ? 'applied' : 'observed',
      {
        kind: previousTree ? 'incremental' : 'initial',
        sourceHash: tree.sourceHash,
        selectedSections: selectedSections.map((section) => section.key),
        chunks: chunks.length,
        claimIds: merged.newIds,
        reusedClaimIds: merged.reusedIds,
        proposals: review.emitted.length,
        duplicates: review.duplicates,
        throttled: review.throttled,
        remaining: review.remaining,
        llmCalls: ingestResult?.llmCalls ?? 0,
        cache: ingestResult?.cache ?? null,
      },
      [...newClaimOps, ...proposalOps(review.emitted)],
    ))

    // ingest 后发生的外部队列竞争也绝不标 clean；保留旧 tree 让下次重试未完成提案。
    if (review.throttled) {
      return {
        status: 'throttled',
        clean: false,
        noteId: record.noteId,
        path: record.path,
        sourceHash: tree.sourceHash,
        llmCalls: ingestResult?.llmCalls ?? 0,
        claimIds: merged.newIds,
        reusedClaimIds: merged.reusedIds,
        proposals: review.emitted,
        duplicates: review.duplicates,
        throttled: true,
        remaining: review.remaining,
        cache: ingestResult?.cache ?? null,
        seq: changeset.seq,
        changesetId: changeset.id,
      }
    }

    const now = new Date().toISOString()
    const next = {
      ...state,
      schema: NOTE_SYNC_SCHEMA,
      noteId: record.noteId,
      path: record.path,
      pathHistory: unique([...(state.pathHistory ?? []), state.path, record.path]),
      sourceRef,
      sourceRefHistory: unique([...(state.sourceRefHistory ?? []), state.sourceRef, sourceRef]),
      sourceHash: tree.sourceHash,
      tree,
      outline: ingestResult?.outline ?? state.outline ?? null,
      claims: merged.claims,
      model: options.model ?? state.model ?? 'unknown',
      provider: options.provider ?? state.provider ?? 'unknown',
      promptVersion,
      chunkSections: ingestResult ? chunks : (state.chunkSections ?? []),
      reviewHistory: state.reviewHistory,
      cache: ingestResult?.cache ?? state.cache ?? null,
      lastSeq: changeset.seq,
      lastChangeset: changeset.id,
      createdAt: state.createdAt ?? now,
      updatedAt: now,
    }
    writeState(vaultRoot, next)
    const clean = markNoteClean(vaultRoot, record.noteId, { currentText: text, lastSeq: changeset.seq })
    return {
      status: 'ok',
      clean: true,
      noteId: record.noteId,
      path: record.path,
      sourceHash: tree.sourceHash,
      diff,
      chunks,
      llmCalls: ingestResult?.llmCalls ?? 0,
      claimIds: merged.newIds,
      reusedClaimIds: merged.reusedIds,
      outline: next.outline,
      cache: ingestResult?.cache ?? null,
      proposals: review.emitted,
      duplicates: review.duplicates,
      throttled: false,
      seq: changeset.seq,
      changesetId: changeset.id,
      lastSeq: clean.lastSeq,
    }
  } catch (error) {
    if (isCancelled() || error?.code === 'SYNC_CANCELLED') {
      return cancelledResult(record, error instanceof Error ? error.message : undefined)
    }
    return failureResult(vaultRoot, record, options, error instanceof Error ? error : new Error(String(error)))
  }
}

/** 串行处理 dirty + 已有同步基线的 detached；单篇失败不阻断后续笔记。 */
export async function syncDirtyNotes(wiki, options = {}) {
  const vaultRoot = vaultRootOf(wiki)
  const dirty = listNotes(vaultRoot, { status: 'dirty' })
  const detached = listNotes(vaultRoot, { status: 'detached' }).filter((record) => {
    // 只有曾建立同步基线的 detached 才有依据生成退休提案；旧库历史垃圾不扫进来。
    try { return Boolean(readNoteSyncState(vaultRoot, record.noteId)) } catch { return true }
  })
  const pending = [...dirty, ...detached].filter((record, index, rows) => rows.findIndex((x) => x.noteId === record.noteId) === index)
  // 进度回调：Studio 用它绘制实时进度条（只在内存里，不落盘）。
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null
  const isCancelled = () => Boolean(options.signal?.aborted)
  const report = (patch) => {
    if (!onProgress) return
    try { onProgress(patch) } catch { /* 进度回调不能影响同步 */ }
  }
  report({ total: pending.length, done: 0, current: pending[0]?.path ?? null, status: 'running' })
  const results = []
  for (let index = 0; index < pending.length; index++) {
    if (isCancelled()) {
      report({ total: pending.length, done: index, current: pending[index]?.path ?? null, status: 'cancelled' })
      break
    }
    const record = pending[index]
    report({ total: pending.length, done: index, current: record.path ?? null, noteId: record.noteId, status: 'running' })
    const result = await syncNoteIncremental(wiki, record.noteId, options)
    results.push(result)
    if (result?.status === 'cancelled' || isCancelled()) {
      report({
        total: pending.length,
        done: result?.status === 'cancelled' ? index : index + 1,
        current: record.path ?? null,
        noteId: record.noteId,
        status: 'cancelled',
      })
      break
    }
    report({
      total: pending.length,
      done: index + 1,
      current: record.path ?? null,
      noteId: record.noteId,
      status: result?.status ?? 'ok',
      failed: result?.status === 'failed',
    })
  }
  return results
}
