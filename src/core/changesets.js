// P2 独立 changeset / event / version-clock 存储与安全文本撤销。
// 只依赖 Node 内置模块及库内 content-hash / ulid；本模块不应用 noteOps，
// 只持久化调用方提供的完整变更记录。revertChangeset 是唯一会改写笔记的入口。

import fs from 'node:fs'
import path from 'node:path'
import { contentHash } from './content-hash.js'
import { ulid } from './ulid.js'

export const CHANGESET_STATUSES = Object.freeze([
  'proposed',
  'applied',
  'failed',
  'observed',
  'reverted',
])

export const REVERTIBLE_NOTE_OPS = Object.freeze([
  'edit_text',
  'edit_block',
  'append_block',
])

const STATE_FIELDS = ['claimsHash', 'notesHash', 'renderHash', 'ontologyVersion']
const DEFAULT_STATE = Object.freeze({
  seq: 0,
  claimsHash: null,
  notesHash: null,
  renderHash: null,
  ontologyVersion: null,
})
const CHANGESET_ID = /^chg_[A-Za-z0-9_-]+$/
const SHA256 = /^(?:sha256:)?([0-9a-f]{64})$/i

function fail(code, message, details = {}) {
  const error = new Error(message)
  error.code = code
  Object.assign(error, details)
  return error
}

function paths(vaultRoot) {
  if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) {
    throw fail('VAULT_ROOT_INVALID', 'vaultRoot 必须是非空路径字符串')
  }
  const root = path.resolve(vaultRoot)
  const dot = path.join(root, '.wiki')
  return {
    root,
    dot,
    notes: path.join(root, 'notes'),
    changesets: path.join(dot, 'changesets'),
    events: path.join(dot, 'events.jsonl'),
    state: path.join(dot, 'state.json'),
  }
}

function atomicWrite(filePath, text) {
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

function readJsonFile(filePath, code) {
  let value
  try {
    value = JSON.parse(fs.readFileSync(filePath, 'utf8'))
  } catch (error) {
    throw fail(code, `JSON 记录损坏：${filePath}：${error.message}`, { cause: error, filePath })
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw fail(code, `JSON 记录必须是对象：${filePath}`, { filePath })
  }
  return value
}

function assertSeq(value, source) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw fail('SEQ_CORRUPT', `${source} 含非法 seq`, { seq: value, source })
  }
  return value
}

function assertChangesetId(id) {
  if (typeof id !== 'string' || !CHANGESET_ID.test(id)) {
    throw fail('CHANGESET_ID_INVALID', 'changeset id 不合法', { id })
  }
}

function createChangesetId() {
  return `chg_${ulid().toLowerCase()}`
}

function normalizeInput(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw fail('CHANGESET_INPUT_INVALID', 'changeset input 必须是对象')
  }
  for (const field of ['noteOps', 'claimOps', 'ontologyOps']) {
    if (input[field] !== undefined && !Array.isArray(input[field])) {
      throw fail('CHANGESET_INPUT_INVALID', `${field} 必须是数组`, { field })
    }
  }
  if (input.actor !== undefined && typeof input.actor !== 'string') {
    throw fail('CHANGESET_INPUT_INVALID', 'actor 必须是字符串', { field: 'actor' })
  }
  if (input.intent !== undefined && typeof input.intent !== 'string') {
    throw fail('CHANGESET_INPUT_INVALID', 'intent 必须是字符串', { field: 'intent' })
  }
  if (input.state !== undefined && (!input.state || typeof input.state !== 'object' || Array.isArray(input.state))) {
    throw fail('CHANGESET_INPUT_INVALID', 'state 必须是对象', { field: 'state' })
  }
  const status = input.status ?? 'proposed'
  if (!CHANGESET_STATUSES.includes(status)) {
    throw fail('CHANGESET_STATUS_INVALID', `不支持的 changeset status：${status}`, { status })
  }
  return { ...input, status }
}

/**
 * 读取 .wiki/state.json；不存在时返回 seq=0、四个版本字段为 null 的新对象。
 * 损坏或 seq 非法会抛错，绝不静默重建状态。
 */
export function readVersionState(vaultRoot) {
  const P = paths(vaultRoot)
  if (!fs.existsSync(P.state)) return { ...DEFAULT_STATE }
  const state = readJsonFile(P.state, 'STATE_CORRUPT')
  assertSeq(state.seq, P.state)
  return { ...DEFAULT_STATE, ...state }
}

/** 按 seq（其次 id）升序列出全部 changeset；损坏记录会抛错。 */
export function listChangesets(vaultRoot) {
  const P = paths(vaultRoot)
  if (!fs.existsSync(P.changesets)) return []
  const records = fs.readdirSync(P.changesets, { withFileTypes: true })
    .filter((entry) => entry.isFile() && CHANGESET_ID.test(entry.name.replace(/\.json$/, '')) && entry.name.endsWith('.json'))
    .map((entry) => {
      const filePath = path.join(P.changesets, entry.name)
      const record = readJsonFile(filePath, 'CHANGESET_CORRUPT')
      assertSeq(record.seq, filePath)
      return record
    })
  return records.sort((a, b) => a.seq - b.seq || String(a.id).localeCompare(String(b.id)))
}

/** 按 id 读取 changeset；合法但不存在时返回 null，非法 id 抛错。 */
export function getChangeset(vaultRoot, id) {
  assertChangesetId(id)
  const filePath = path.join(paths(vaultRoot).changesets, `${id}.json`)
  if (!fs.existsSync(filePath)) return null
  const record = readJsonFile(filePath, 'CHANGESET_CORRUPT')
  assertSeq(record.seq, filePath)
  return record
}

/** 同步读取 .wiki/events.jsonl；跳过空行，坏行带行号抛错。 */
export function readChangeEvents(vaultRoot) {
  const filePath = paths(vaultRoot).events
  if (!fs.existsSync(filePath)) return []
  const text = fs.readFileSync(filePath, 'utf8')
  const events = []
  for (const [index, line] of text.split(/\r?\n/).entries()) {
    if (!line.trim()) continue
    try {
      const event = JSON.parse(line)
      if (!event || typeof event !== 'object' || Array.isArray(event)) throw new Error('事件必须是对象')
      events.push(event)
    } catch (error) {
      throw fail('EVENT_LOG_CORRUPT', `事件日志第 ${index + 1} 行损坏：${error.message}`, {
        cause: error,
        filePath,
        line: index + 1,
      })
    }
  }
  return events
}

function nextSeq(P, state) {
  // state 是唯一时钟，但崩溃恢复时也参考已有历史，避免重用已落盘的 seq。
  let maximum = state.seq
  for (const record of listChangesets(P.root)) maximum = Math.max(maximum, assertSeq(record.seq, record.id))
  for (const [index, event] of readChangeEvents(P.root).entries()) {
    maximum = Math.max(maximum, assertSeq(event.seq, `${P.events}:${index + 1}`))
  }
  if (maximum >= Number.MAX_SAFE_INTEGER) throw fail('SEQ_EXHAUSTED', 'seq 已达安全整数上限')
  return maximum + 1
}

function eventFor(record) {
  return {
    seq: record.seq,
    at: record.created_at,
    actor: record.actor,
    type: record.revertOf ? 'reversal' : 'changeset',
    changeset: record.id,
    changesetId: record.id,
    status: record.status,
    result: record.result,
    ...(record.revertOf ? { revertOf: record.revertOf } : {}),
  }
}

function commitChangeset(vaultRoot, input, id) {
  const P = paths(vaultRoot)
  const normalized = normalizeInput(input)
  assertChangesetId(id)
  const current = readVersionState(P.root)
  const seq = nextSeq(P, current)
  const now = new Date().toISOString()
  const statePatch = { ...(normalized.state ?? {}) }
  for (const field of STATE_FIELDS) {
    if (Object.hasOwn(normalized, field)) statePatch[field] = normalized[field]
  }
  const nextState = { ...current, ...statePatch, seq }
  const record = {
    ...normalized,
    id,
    seq,
    actor: normalized.actor ?? 'agent',
    intent: normalized.intent ?? '',
    noteOps: normalized.noteOps ?? [],
    claimOps: normalized.claimOps ?? [],
    ontologyOps: normalized.ontologyOps ?? [],
    result: normalized.result ?? null,
    state: nextState,
    created_at: now,
  }
  if (record.status === 'applied') record.applied_at = now
  if (record.status === 'failed') record.failed_at = now
  if (record.status === 'observed') record.observed_at = now
  if (record.status === 'reverted') record.reverted_at = now

  // 在任何写入前完成序列化，循环引用、BigInt 等损坏输入不会留下元数据。
  const changesetText = `${JSON.stringify(record, null, 2)}\n`
  const eventText = `${JSON.stringify(eventFor(record))}\n`
  const stateText = `${JSON.stringify(nextState, null, 2)}\n`
  const persisted = JSON.parse(changesetText)
  const changesetPath = path.join(P.changesets, `${id}.json`)
  if (fs.existsSync(changesetPath)) throw fail('CHANGESET_EXISTS', `changeset 已存在：${id}`, { id })

  const eventExisted = fs.existsSync(P.events)
  const eventSize = eventExisted ? fs.statSync(P.events).size : 0
  const stateExisted = fs.existsSync(P.state)
  const previousStateText = stateExisted ? fs.readFileSync(P.state, 'utf8') : null
  let changesetAttempted = false
  let eventAttempted = false
  let stateAttempted = false

  try {
    changesetAttempted = true
    atomicWrite(changesetPath, changesetText)
    eventAttempted = true
    fs.mkdirSync(P.dot, { recursive: true })
    fs.appendFileSync(P.events, eventText, 'utf8')
    stateAttempted = true
    atomicWrite(P.state, stateText)
    return persisted
  } catch (error) {
    const cleanupErrors = []
    const cleanup = (fn) => {
      try { fn() } catch (cleanupError) { cleanupErrors.push(cleanupError.message) }
    }
    if (stateAttempted) {
      cleanup(() => {
        if (stateExisted) atomicWrite(P.state, previousStateText)
        else if (fs.existsSync(P.state)) fs.unlinkSync(P.state)
      })
    }
    if (eventAttempted) {
      cleanup(() => {
        if (eventExisted) fs.truncateSync(P.events, eventSize)
        else if (fs.existsSync(P.events)) fs.unlinkSync(P.events)
      })
    }
    if (changesetAttempted) cleanup(() => { if (fs.existsSync(changesetPath)) fs.unlinkSync(changesetPath) })
    if (cleanupErrors.length) error.cleanupErrors = cleanupErrors
    throw error
  }
}

/**
 * 同步分配连续 seq，依次写 changeset、追加 event、原子更新 state。
 * input 支持 actor/intent/noteOps/claimOps/ontologyOps/status/result；
 * 版本字段既可放 input.state，也可放 input 顶层。调用方传入的 seq/id/时间戳均被忽略。
 * 返回已持久化的完整 changeset；本函数不会执行 noteOps 或写真实笔记。
 */
export function recordChangeset(vaultRoot, input) {
  return commitChangeset(vaultRoot, input, createChangesetId())
}

function isInside(base, candidate, allowBase = false) {
  const relative = path.relative(base, candidate)
  if (!relative) return allowBase
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function toPosix(value) {
  return value.split(path.sep).join('/')
}

function resolveExistingNote(P, value) {
  if (typeof value !== 'string' || !value.trim() || value.includes('\0')) {
    throw fail('NOTE_PATH_INVALID', 'noteOp.path 必须是非空文本路径', { path: value })
  }
  const portable = value.replace(/\\/g, '/')
  const absolute = path.isAbsolute(value)
    ? path.resolve(value)
    : path.resolve(portable === 'notes' || portable.startsWith('notes/') ? P.root : P.notes, portable)
  if (!isInside(P.notes, absolute)) {
    throw fail('NOTE_PATH_OUTSIDE', `笔记路径越出 vault/notes：${value}`, { path: value })
  }
  let realNotes
  let realPath
  try {
    realNotes = fs.realpathSync(P.notes)
    realPath = fs.realpathSync(absolute)
  } catch (error) {
    throw fail('NOTE_NOT_FOUND', `撤销目标笔记不存在：${value}`, { path: value, cause: error })
  }
  if (!isInside(realNotes, realPath)) {
    throw fail('NOTE_PATH_OUTSIDE', `笔记真实路径越出 vault/notes：${value}`, { path: value })
  }
  if (!fs.statSync(realPath).isFile()) {
    throw fail('NOTE_PATH_INVALID', `撤销目标不是普通文件：${value}`, { path: value })
  }
  return {
    absolutePath: absolute,
    relativePath: toPosix(path.relative(P.root, absolute)),
  }
}

function expectedHash(value, field) {
  const match = typeof value === 'string' ? value.match(SHA256) : null
  if (!match) throw fail('NOTE_HASH_INVALID', `${field} 必须是完整 SHA-256`, { field, value })
  return `sha256:${match[1].toLowerCase()}`
}

function textHash(text) {
  return `sha256:${contentHash(text)}`
}

function readCurrent(plan) {
  // 每次写入前重新解析真实路径，防止预检后被替换成指向 notes 外的符号链接。
  const resolved = resolveExistingNote(plan.P, plan.originalPath)
  const current = fs.readFileSync(resolved.absolutePath, 'utf8')
  if (current !== plan.operation.after || textHash(current) !== plan.afterHash) {
    throw fail('NOTE_DRIFT', `笔记当前内容与 after/afterHash 不一致：${plan.relativePath}`, {
      path: plan.relativePath,
      expectedHash: plan.afterHash,
      actualHash: textHash(current),
    })
  }
  return { ...resolved, current }
}

function preflightRevert(vaultRoot, id) {
  const P = paths(vaultRoot)
  const original = getChangeset(P.root, id)
  if (!original) throw fail('CHANGESET_NOT_FOUND', `changeset 不存在：${id}`, { id })
  if (original.status !== 'applied') {
    throw fail('REVERT_STATUS_INVALID', '只有 status=applied 的 changeset 可以撤销', { id, status: original.status })
  }
  if (!Array.isArray(original.claimOps) || !Array.isArray(original.ontologyOps) || !Array.isArray(original.noteOps)) {
    throw fail('CHANGESET_CORRUPT', 'changeset 的 noteOps/claimOps/ontologyOps 必须是数组', { id })
  }
  if (original.claimOps.length) {
    throw fail('REVERT_CLAIMS_FORBIDDEN', '含 claimOps 的 changeset 不允许文本撤销', { id })
  }
  if (original.ontologyOps.length) {
    throw fail('REVERT_ONTOLOGY_FORBIDDEN', '含 ontologyOps 的 changeset 不允许文本撤销', { id })
  }
  if (!original.noteOps.length) {
    throw fail('REVERT_EMPTY', '没有可安全撤销的文本 noteOps', { id })
  }

  const seen = new Set()
  const plans = original.noteOps.map((operation, index) => {
    if (!operation || typeof operation !== 'object' || Array.isArray(operation)) {
      throw fail('NOTE_OP_INVALID', `noteOps[${index}] 必须是对象`, { id, index })
    }
    if (!REVERTIBLE_NOTE_OPS.includes(operation.op)) {
      throw fail('REVERT_OP_FORBIDDEN', `不允许撤销 note op：${operation.op}`, { id, index, op: operation.op })
    }
    if (typeof operation.before !== 'string' || typeof operation.after !== 'string') {
      throw fail('NOTE_SNAPSHOT_INCOMPLETE', '每个 noteOp 必须有完整字符串 before/after', { id, index })
    }
    const beforeHash = expectedHash(operation.beforeHash, `noteOps[${index}].beforeHash`)
    const afterHash = expectedHash(operation.afterHash, `noteOps[${index}].afterHash`)
    if (textHash(operation.before) !== beforeHash || textHash(operation.after) !== afterHash) {
      throw fail('NOTE_SNAPSHOT_HASH_MISMATCH', 'before/after 与记录的快照哈希不一致', { id, index })
    }
    const resolved = resolveExistingNote(P, operation.path)
    if (seen.has(resolved.relativePath)) {
      throw fail('REVERT_DUPLICATE_PATH', '同一 changeset 不能重复撤销一个笔记路径', { path: resolved.relativePath })
    }
    seen.add(resolved.relativePath)
    const plan = { P, originalPath: operation.path, operation, index, beforeHash, afterHash, ...resolved }
    const current = readCurrent(plan)
    return { ...plan, absolutePath: current.absolutePath, current: current.current }
  })
  return { P, original, plans }
}

function reverseOperations(plans) {
  return plans.map(({ operation, relativePath, beforeHash, afterHash }) => ({
    ...operation,
    path: relativePath,
    before: operation.after,
    after: operation.before,
    beforeHash: afterHash,
    afterHash: beforeHash,
  }))
}

function preview(original, plans, write) {
  return {
    status: 'ready',
    write,
    revertOf: original.id,
    noteOps: plans.map(({ operation, relativePath, beforeHash, afterHash }) => ({
      op: operation.op,
      path: relativePath,
      beforeHash: afterHash,
      afterHash: beforeHash,
    })),
  }
}

/**
 * 安全撤销一个已应用、仅含 edit_text/edit_block/append_block 的 changeset。
 * before/after 是整个笔记的 UTF-8 快照，哈希采用 contentHash 并允许 sha256: 前缀。
 * 默认 write=false，仅做完整预检并返回计划；只有 {write:true} 才写回 before。
 * 所有路径、快照、after/afterHash 与当前文件均先预检；任何拒绝都零写入。
 * 成功后原记录保留并标 reverted，另写 status=applied、revertOf=原 id 的 reversal 和事件。
 * 写入阶段失败会尽量恢复原 after，并另记 status=failed、revertOf=原 id 的 changeset/event。
 */
export function revertChangeset(vaultRoot, id, options = {}) {
  if (!options || typeof options !== 'object' || Array.isArray(options)) {
    throw fail('REVERT_OPTIONS_INVALID', 'revert options 必须是对象')
  }
  const { P, original, plans } = preflightRevert(vaultRoot, id)
  if (options.write !== true) return preview(original, plans, false)

  const originalPath = path.join(P.changesets, `${id}.json`)
  const originalText = fs.readFileSync(originalPath, 'utf8')
  const reversalId = createChangesetId()
  const noteOps = reverseOperations(plans)
  const written = []
  let originalUpdated = false

  try {
    for (const plan of plans) {
      const current = readCurrent(plan)
      atomicWrite(current.absolutePath, plan.operation.before)
      written.push(plan)
    }

    const revertedAt = new Date().toISOString()
    const revertedOriginal = {
      ...original,
      status: 'reverted',
      reverted_at: revertedAt,
      reverted_by: reversalId,
    }
    atomicWrite(originalPath, `${JSON.stringify(revertedOriginal, null, 2)}\n`)
    originalUpdated = true

    const reversal = commitChangeset(P.root, {
      actor: options.actor ?? 'agent:revert',
      intent: options.intent ?? `撤销 ${id}`,
      noteOps,
      claimOps: [],
      ontologyOps: [],
      status: 'applied',
      revertOf: id,
      kind: 'reversal',
      result: {
        revertOf: id,
        paths: plans.map((plan) => plan.relativePath),
      },
      ...(options.state === undefined ? {} : { state: options.state }),
    }, reversalId)
    return reversal
  } catch (caught) {
    const error = caught instanceof Error ? caught : new Error(String(caught))
    // 并发漂移/缺失发生在任何实际写入之前时，同样保持完全零写入。
    if (!written.length && !originalUpdated && ['NOTE_DRIFT', 'NOTE_NOT_FOUND', 'NOTE_PATH_OUTSIDE'].includes(error.code)) {
      throw error
    }

    const rollbackErrors = []
    if (originalUpdated) {
      try { atomicWrite(originalPath, originalText) } catch (rollbackError) { rollbackErrors.push(rollbackError.message) }
    }
    for (const plan of [...written].reverse()) {
      try {
        const currentText = fs.readFileSync(plan.absolutePath, 'utf8')
        // 只回滚仍等于本次写入结果的文件，不覆盖随后出现的人类编辑。
        if (currentText !== plan.operation.before) {
          throw fail('REVERT_ROLLBACK_DRIFT', `回滚时笔记已再次变化：${plan.relativePath}`)
        }
        atomicWrite(plan.absolutePath, plan.operation.after)
      } catch (rollbackError) {
        rollbackErrors.push(`${plan.relativePath}: ${rollbackError.message}`)
      }
    }
    error.rollbackErrors = rollbackErrors

    try {
      error.failedChangeset = recordChangeset(P.root, {
        actor: options.actor ?? 'agent:revert',
        intent: options.intent ?? `撤销 ${id}（失败）`,
        noteOps,
        claimOps: [],
        ontologyOps: [],
        status: 'failed',
        revertOf: id,
        kind: 'reversal',
        result: {
          revertOf: id,
          error: error.message,
          rollback: rollbackErrors.length ? 'incomplete' : 'restored',
          rollbackErrors,
        },
      })
    } catch (recordError) {
      error.failureRecordError = recordError.message
    }
    if (!error.code) error.code = 'REVERT_WRITE_FAILED'
    throw error
  }
}
