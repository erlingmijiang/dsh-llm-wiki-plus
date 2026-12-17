import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import {
  adoptIngestedNoteBaselines,
  chunkNoteSections,
  readNoteSyncState,
  syncDirtyNotes,
  syncNoteIncremental,
} from '../note-sync.js'
import { ledgerAppend } from '../ingest-ledger.js'
import { buildDocumentTree } from '../document-tree.js'
import {
  detachNote,
  getNote,
  getNoteByPath,
  markNoteDirty,
  reconcileNotesIndex,
  renameNotePath,
} from '../notes-index.js'
import { getChangeset, listChangesets, readChangeEvents } from '../changesets.js'
import { readQueue, REVIEW_KINDS } from '../review-queue.js'

const INITIAL = '# Alpha\nAlpha 使用词频。\n# Beta\nBeta 使用倒排索引。\n'
const UPDATED = '# Alpha\nAlpha 使用词频。\n# Beta\nBeta 使用 BM25。\n'
const NOTE_DIR = '【Agent】智能体'

function temporaryVault(t, text = INITIAL, name = 'a.md') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-note-sync-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  const directory = path.join(root, 'notes', NOTE_DIR)
  fs.mkdirSync(directory, { recursive: true })
  fs.writeFileSync(path.join(directory, name), text, 'utf8')
  const index = reconcileNotesIndex(root, null, { notesRoot: path.join(root, 'notes') })
  assert.equal(index.notes.length, 1)
  const record = index.notes[0]
  assert.equal(record.status, 'dirty')
  return { root, wiki, record, notePath: path.join(directory, name), text }
}

function fakeLlm(counter, { failExtract = false, delayMs = 0 } = {}) {
  return async ({ phase, chunk }) => {
    counter.calls = (counter.calls ?? 0) + 1
    counter.active = (counter.active ?? 0) + 1
    counter.maxActive = Math.max(counter.maxActive ?? 0, counter.active)
    try {
      if (delayMs) await new Promise((resolve) => setTimeout(resolve, delayMs))
      if (phase === 'outline') {
        counter.outlines = (counter.outlines ?? 0) + 1
        return { outline: '# Alpha\n# Beta', promptTokens: 1, completionTokens: 1 }
      }
      if (phase === 'extract') {
        counter.extracts = (counter.extracts ?? 0) + 1
        counter.chunks ??= []
        counter.chunks.push({ start: chunk.start, end: chunk.end, text: chunk.text })
        if (failExtract) throw new Error('fake LLM extract failure')
        const candidates = [
          { quote: 'Alpha 使用词频。', s: 'Alpha', o: '词频' },
          { quote: 'Beta 使用倒排索引。', s: 'Beta', o: '倒排索引' },
          { quote: 'Beta 使用 BM25。', s: 'Beta', o: 'BM25' },
          { quote: 'Gamma 使用缓存。', s: 'Gamma', o: '缓存' },
        ]
        const claims = candidates
          .filter((item) => chunk.text.includes(item.quote))
          .map((item) => ({
            s: item.s,
            p: 'uses',
            o: item.o,
            conf: 0.9,
            ev: [{ quote: item.quote }],
          }))
        return { claims, promptTokens: 2, completionTokens: 2 }
      }
      return { claims: [], digest: '' }
    } finally {
      counter.active--
    }
  }
}

function syncOptions(counter, extra = {}) {
  return {
    llm: fakeLlm(counter, extra),
    model: 'fake-note-sync-model',
    provider: 'fake-note-sync-provider',
    actor: 'test:note-sync',
    ...extra.options,
  }
}

function claimUpdates(queue) {
  return queue.filter((item) => item.kind === REVIEW_KINDS.CLAIM_UPDATE)
}

test('真实 openVault：首次全量落库，证据精确映射段；第二次 clean/0 LLM 且 seq 可追踪', async (t) => {
  const { root, wiki, record, notePath, text } = temporaryVault(t)
  const original = fs.readFileSync(notePath, 'utf8')
  const counter = { calls: 0 }

  const first = await syncNoteIncremental(wiki, record.path, syncOptions(counter))
  assert.equal(first.status, 'ok')
  assert.equal(first.clean, true)
  assert.equal(first.claimIds.length, 2)
  assert.equal(first.llmCalls, 2, '一个 outline + 一个打包后的 extract')
  assert.equal(counter.calls, 2)
  assert.equal(first.chunks.length, 1, '相邻小段打包到同一个目标 chunk')
  assert.deepEqual(first.chunks[0].sectionKeys, ['Alpha', 'Beta'])
  assert.equal(first.chunks[0].text, text)
  assert.equal(fs.readFileSync(notePath, 'utf8'), original, '同步不得修改笔记正文')

  let state = readNoteSyncState(root, record.noteId)
  assert.equal(state.noteId, record.noteId)
  assert.equal(state.sourceHash, buildDocumentTree(text).sourceHash)
  assert.equal(state.tree.segments.length, 2)
  assert.equal(state.outline, '# Alpha\n# Beta')
  assert.equal(state.model, 'fake-note-sync-model')
  assert.equal(state.provider, 'fake-note-sync-provider')
  assert.ok(state.promptVersion)
  assert.equal(state.chunkSections.length, 1)
  assert.equal(state.lastSeq, first.seq)

  const [alphaId, betaId] = first.claimIds
  assert.deepEqual(state.claims[alphaId].sectionKeys, ['Alpha'])
  assert.deepEqual(state.claims[betaId].sectionKeys, ['Beta'])
  assert.equal(state.claims[alphaId].mappingFallback, false)
  assert.match(state.claims[alphaId].sectionMapping, /evidence-range/)
  assert.notDeepEqual(state.claims[alphaId].sectionKeys, state.claims[betaId].sectionKeys)

  const cleanRecord = getNote(root, record.noteId)
  assert.equal(cleanRecord.status, 'clean')
  assert.equal(cleanRecord.lastSeq, first.seq)
  const applied = getChangeset(root, first.changesetId)
  assert.equal(applied.status, 'applied')
  assert.equal(applied.seq, first.seq)
  assert.deepEqual(applied.claimOps.map((op) => op.targetId).sort(), [...first.claimIds].sort())
  assert.ok(readChangeEvents(root).some((event) => event.changesetId === first.changesetId && event.seq === first.seq))

  const second = await syncNoteIncremental(wiki, record.noteId, syncOptions(counter))
  assert.equal(second.status, 'clean')
  assert.equal(second.llmCalls, 0)
  assert.equal(counter.calls, 2, '第二次同步不得再进入 ingest/LLM')
  assert.ok(second.seq > first.seq)
  assert.equal(getChangeset(root, second.changesetId).status, 'observed')
  assert.equal(getNote(root, record.noteId).lastSeq, second.seq)
  state = readNoteSyncState(root, record.noteId)
  assert.equal(state.lastSeq, second.seq)

  const changesets = listChangesets(root)
  assert.deepEqual(changesets.map((item) => item.seq), [...changesets.map((item) => item.seq)].sort((a, b) => a - b))
  assert.ok(changesets.some((item) => item.id === first.changesetId))
  assert.ok(changesets.some((item) => item.id === second.changesetId))
})

test('真实 openVault：只抽取变化段，精确 reverify 旧 Beta，不误伤 Alpha', async (t) => {
  const { root, wiki, record, notePath } = temporaryVault(t)
  const counter = { calls: 0 }
  const first = await syncNoteIncremental(wiki, record.noteId, syncOptions(counter))
  const [alphaId, betaId] = first.claimIds
  const beforeAlpha = (await wiki.allClaims()).find((claim) => claim.id === alphaId)

  fs.writeFileSync(notePath, UPDATED, 'utf8')
  markNoteDirty(root, record.noteId, { currentText: UPDATED })
  const second = await syncNoteIncremental(wiki, record.noteId, syncOptions(counter))

  assert.equal(second.status, 'ok')
  assert.equal(second.diff.added.length, 0)
  assert.equal(second.diff.changed.length, 1)
  assert.equal(second.diff.changed[0].after.key, 'Beta')
  assert.equal(second.chunks.length, 1)
  assert.deepEqual(second.chunks[0].sectionKeys, ['Beta'])
  assert.equal(counter.chunks.length, 2)
  assert.equal(counter.chunks[1].text, '# Beta\nBeta 使用 BM25。\n')
  assert.equal(counter.calls, 3, '增量只多一次 extract，不重跑 outline/Alpha')
  assert.equal(second.claimIds.length, 1)

  const queue = claimUpdates(await readQueue(root))
  const reverifies = queue.filter((item) => item.payload.op === 'reverify')
  assert.equal(reverifies.length, 1)
  assert.equal(reverifies[0].payload.targetId, betaId)
  assert.notEqual(reverifies[0].payload.targetId, alphaId)
  assert.equal(reverifies[0].payload.noteId, record.noteId)
  assert.equal(reverifies[0].payload.sourceHash, second.sourceHash)

  const state = readNoteSyncState(root, record.noteId)
  assert.deepEqual(state.claims[alphaId].sectionKeys, ['Alpha'])
  assert.deepEqual(state.claims[betaId].sectionKeys, ['Beta'])
  assert.deepEqual(state.claims[second.claimIds[0]].sectionKeys, ['Beta'])
  assert.equal(state.reviewHistory.length, 1)
  assert.equal((await wiki.allClaims()).find((claim) => claim.id === alphaId).status, beforeAlpha.status)
  assert.ok(!['retired', 'retracted'].includes((await wiki.allClaims()).find((claim) => claim.id === betaId).status))
})

test('真实 openVault：纯改名 0 LLM，noteId 与正文不变，仅更新索引/同步状态路径', async (t) => {
  const { root, wiki, record, notePath, text } = temporaryVault(t)
  const counter = { calls: 0 }
  const first = await syncNoteIncremental(wiki, record.noteId, syncOptions(counter))
  const renamedPath = path.join(root, 'notes', NOTE_DIR, 'renamed.md')
  fs.renameSync(notePath, renamedPath)
  renameNotePath(root, record.noteId, `notes/${NOTE_DIR}/renamed.md`)

  const renamed = await syncNoteIncremental(wiki, record.noteId, syncOptions(counter))
  assert.equal(renamed.status, 'renamed')
  assert.equal(renamed.renamed, true)
  assert.equal(renamed.llmCalls, 0)
  assert.equal(counter.calls, 2)
  assert.equal(renamed.sourceHash, first.sourceHash)
  assert.equal(getNote(root, record.noteId).noteId, record.noteId)
  assert.equal(getNoteByPath(root, `notes/${NOTE_DIR}/renamed.md`).noteId, record.noteId)
  assert.equal(getNote(root, record.noteId).status, 'clean')
  assert.equal(getNote(root, record.noteId).lastSeq, renamed.seq)
  assert.equal(readNoteSyncState(root, record.noteId).path, `notes/${NOTE_DIR}/renamed.md`)
  assert.equal(fs.readFileSync(renamedPath, 'utf8'), text)
})

test('真实 openVault：detached 仅为独立支撑断言生成 retract 提案，重复同步去重且不直接退休', async (t) => {
  const { root, wiki, record } = temporaryVault(t)
  const counter = { calls: 0 }
  const first = await syncNoteIncremental(wiki, record.noteId, syncOptions(counter))
  detachNote(root, record.noteId, { reason: 'test detached' })

  const detached = await syncNoteIncremental(wiki, record.noteId, syncOptions(counter))
  assert.equal(detached.status, 'detached')
  assert.equal(detached.llmCalls, 0)
  assert.equal(counter.calls, 2)
  assert.equal(detached.proposals.length, 2)
  assert.deepEqual(detached.proposals.map((item) => item.targetId).sort(), [...first.claimIds].sort())
  assert.ok(detached.proposals.every((item) => item.op === 'retract'))
  assert.equal(getNote(root, record.noteId).status, 'detached')

  let queue = claimUpdates(await readQueue(root)).filter((item) => item.payload.op === 'retract')
  assert.equal(queue.length, 2)
  const claims = await wiki.allClaims()
  for (const id of first.claimIds) {
    assert.ok(!['retired', 'retracted'].includes(claims.find((claim) => claim.id === id).status))
  }

  const againResults = await syncDirtyNotes(wiki, syncOptions(counter))
  const again = againResults.find((item) => item.noteId === record.noteId)
  assert.ok(again, 'allDirty 也必须包含已有同步基线的 detached')
  assert.equal(again.status, 'detached')
  assert.equal(again.proposals.length, 0)
  assert.equal(again.duplicates, 2)
  assert.ok(again.seq > detached.seq)
  queue = claimUpdates(await readQueue(root)).filter((item) => item.payload.op === 'retract')
  assert.equal(queue.length, 2, 'noteId+claim+op+sourceHash 去重')
  assert.equal(readNoteSyncState(root, record.noteId).reviewHistory.length, 2)
})

test('真实 openVault：ingest 失败记录 failed changeset，笔记保持 dirty 且不写成功状态', async (t) => {
  const { root, wiki, record } = temporaryVault(t)
  const counter = { calls: 0 }
  const result = await syncNoteIncremental(wiki, record.noteId, syncOptions(counter, { failExtract: true }))

  assert.equal(result.status, 'failed')
  assert.equal(result.clean, false)
  assert.match(result.error, /fake LLM extract failure/)
  assert.ok(result.seq > 0)
  assert.equal(getNote(root, record.noteId).status, 'dirty')
  assert.equal(readNoteSyncState(root, record.noteId), null)
  const failed = getChangeset(root, result.changesetId)
  assert.equal(failed.status, 'failed')
  assert.equal(failed.seq, result.seq)
  assert.ok(readChangeEvents(root).some((event) => event.changesetId === result.changesetId && event.status === 'failed'))
})

test('真实 openVault：syncDirtyNotes 串行处理全部 dirty，单篇顺序与 lastSeq 可追踪', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-note-sync-dirty-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  fs.mkdirSync(path.join(root, 'notes', NOTE_DIR), { recursive: true })
  fs.writeFileSync(path.join(root, 'notes', NOTE_DIR, 'a.md'), INITIAL, 'utf8')
  fs.writeFileSync(path.join(root, 'notes', NOTE_DIR, 'b.md'), '# Gamma\nGamma 使用缓存。\n', 'utf8')
  const indexed = reconcileNotesIndex(root, null, { notesRoot: path.join(root, 'notes') })
  assert.equal(indexed.notes.length, 2)
  const counter = { calls: 0 }

  const results = await syncDirtyNotes(wiki, syncOptions(counter, { delayMs: 2, options: { cache: false } }))
  assert.equal(results.length, 2)
  assert.deepEqual(results.map((item) => item.noteId), indexed.notes.map((item) => item.noteId))
  assert.ok(results.every((item) => item.status === 'ok'))
  assert.equal(counter.maxActive, 1, '任意时刻只有一个 fake LLM 调用，验证串行')
  assert.ok(results[1].seq > results[0].seq)
  for (const result of results) assert.equal(getNote(root, result.noteId).lastSeq, result.seq)
})

test('真实 openVault：外置 notesRoot 使用实际源路径，detached 仍能识别独立证据', async (t) => {
  const parent = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-note-sync-external-'))
  t.after(() => fs.rmSync(parent, { recursive: true, force: true }))
  const root = path.join(parent, 'vault')
  const notesRoot = path.join(parent, 'external-notes')
  const wiki = openVault(root, { autoInit: true })
  fs.mkdirSync(path.join(notesRoot, NOTE_DIR), { recursive: true })
  const notePath = path.join(notesRoot, NOTE_DIR, 'a.md')
  fs.writeFileSync(notePath, INITIAL, 'utf8')
  const indexed = reconcileNotesIndex(root, null, { notesRoot })
  assert.equal(indexed.notes.length, 1)
  const record = indexed.notes[0]
  const counter = { calls: 0 }
  const options = { ...syncOptions(counter), notesRoot }

  const first = await syncNoteIncremental(wiki, record.noteId, options)
  assert.equal(first.status, 'ok')
  assert.equal(first.claimIds.length, 2)
  const state = readNoteSyncState(root, record.noteId)
  assert.ok(state.sourceRef.startsWith('../external-notes/'))
  for (const id of first.claimIds) {
    assert.equal(state.claims[id].mappingFallback, false)
    assert.equal(state.claims[id].sectionKeys.length, 1)
  }
  assert.equal(fs.readFileSync(notePath, 'utf8'), INITIAL)

  detachNote(root, record.noteId)
  const detached = await syncNoteIncremental(wiki, record.noteId, options)
  assert.equal(detached.status, 'detached')
  assert.equal(detached.proposals.length, 2)
  assert.equal(counter.calls, 2)
})

test('真实 openVault：loc=chunk 映射与无定位 fallback 标记严格区分', async (t) => {
  const { root, wiki, record } = temporaryVault(t)
  const llm = async ({ phase }) => {
    if (phase === 'outline') return { outline: '# Alpha\n# Beta' }
    if (phase === 'extract') return {
      claims: [
        { s: 'Alpha', p: 'uses', o: '词频', conf: 0.9, ev: [{ loc: 'chunk:0' }] },
        { s: 'Beta', p: 'uses', o: '倒排索引', conf: 0.9, ev: [{ loc: 'merged' }] },
      ],
    }
    return { claims: [] }
  }
  const result = await syncNoteIncremental(wiki, record.noteId, {
    llm,
    model: 'fake-no-range',
    provider: 'test',
  })
  assert.equal(result.status, 'ok')
  assert.equal(result.claimIds.length, 2)
  const state = readNoteSyncState(root, record.noteId)
  const [chunkMapped, fallback] = result.claimIds.map((id) => state.claims[id])
  assert.deepEqual(chunkMapped.sectionKeys, ['Alpha', 'Beta'])
  assert.equal(chunkMapped.sectionMapping, 'evidence-chunk')
  assert.equal(chunkMapped.mappingFallback, false)
  assert.deepEqual(fallback.sectionKeys, ['Alpha', 'Beta'])
  assert.equal(fallback.sectionMapping, 'fallback-selected-chunks')
  assert.equal(fallback.mappingFallback, true, '只有无定位信息才允许保守 fallback，且必须可审计')
})

test('chunkNoteSections：超长段安全拆分，chunk 全局坐标与原文一致', () => {
  const text = `# Long\n${'甲'.repeat(6_100)}\n\n😀尾\n`
  const tree = buildDocumentTree(text)
  const chunks = chunkNoteSections(text, tree.segments, 6_000)
  assert.ok(chunks.length >= 2)
  assert.ok(chunks.every((chunk) => chunk.sectionKeys.length === 1 && chunk.sectionKeys[0] === 'Long'))
  assert.ok(chunks.every((chunk) => chunk.text === text.slice(chunk.start, chunk.end)))
  assert.ok(chunks.every((chunk) => chunk.sectionHashes[0] === tree.segments[0].hash))
  assert.equal(chunks.map((chunk) => chunk.text).join(''), text)
  for (let index = 1; index < chunks.length; index++) {
    assert.equal(chunks[index].start, chunks[index - 1].end, '拆分无重叠、无缺口')
    const before = text[chunks[index].start - 1]
    const after = text[chunks[index].start]
    assert.ok(!(/[\uD800-\uDBFF]/.test(before) && /[\uDC00-\uDFFF]/.test(after)), '不得拆开代理对')
  }
})

test('真实 openVault：同步中取消返回 cancelled，不写 failed changeset，笔记保持 dirty', async (t) => {
  const { root, wiki, record } = temporaryVault(t)
  const controller = new AbortController()
  const llm = async ({ phase }) => {
    if (phase === 'outline') {
      controller.abort()
      const error = new Error('同步已停止（当前模型请求已取消）')
      error.code = 'SYNC_CANCELLED'
      throw error
    }
    return { claims: [] }
  }
  const result = await syncNoteIncremental(wiki, record.noteId, {
    llm,
    model: 'fake',
    provider: 'fake',
    signal: controller.signal,
  })
  assert.equal(result.status, 'cancelled')
  assert.equal(result.cancelled, true)
  assert.equal(result.code, 'SYNC_CANCELLED')
  assert.equal(getNote(root, record.noteId).status, 'dirty', '被停止的笔记不能标为 clean')
  assert.equal(listChangesets(root).some((item) => item.status === 'failed'), false, '用户主动停止不应记为失败')
})

test('真实 openVault：syncDirtyNotes 取消后停在当前笔记边界，不再调用下一篇模型', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-note-sync-cancel-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  fs.mkdirSync(path.join(root, 'notes', NOTE_DIR), { recursive: true })
  fs.writeFileSync(path.join(root, 'notes', NOTE_DIR, 'a.md'), INITIAL, 'utf8')
  fs.writeFileSync(path.join(root, 'notes', NOTE_DIR, 'b.md'), '# Gamma\nGamma 使用缓存。\n', 'utf8')
  const indexed = reconcileNotesIndex(root, null, { notesRoot: path.join(root, 'notes') })
  const controller = new AbortController()
  const counter = { calls: 0 }
  const results = await syncDirtyNotes(wiki, {
    ...syncOptions(counter),
    signal: controller.signal,
    onProgress: (patch) => {
      if (patch.done === 1 && !controller.signal.aborted) controller.abort()
    },
  })
  assert.equal(results.length, 1, '取消后不应继续处理第二篇笔记')
  assert.equal(results[0].status, 'ok')
  assert.equal(getNote(root, indexed.notes[0].noteId).status, 'clean')
  assert.equal(getNote(root, indexed.notes[1].noteId).status, 'dirty')
  assert.ok(counter.calls >= 2)
})

test('真实 openVault：已摄入且内容未改的笔记自动补基线，不再产生待同步模型任务', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-note-adopt-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  fs.mkdirSync(path.join(root, 'notes', NOTE_DIR), { recursive: true })
  fs.writeFileSync(path.join(root, 'notes', NOTE_DIR, 'a.md'), INITIAL, 'utf8')
  fs.writeFileSync(path.join(root, 'notes', NOTE_DIR, 'b.md'), '# Gamma\nGamma 使用缓存。\n', 'utf8')
  const indexed = reconcileNotesIndex(root, null, { notesRoot: path.join(root, 'notes') })
  assert.equal(indexed.notes.filter((item) => item.status === 'dirty').length, 2)
  for (const record of indexed.notes) {
    const text = fs.readFileSync(path.join(root, record.path), 'utf8')
    ledgerAppend(root, 'source_ingested', {
      src: record.path,
      hash: buildDocumentTree(text).sourceHash.replace(/^sha256:/, ''),
      claimsWritten: 1,
    })
  }
  const created = await adoptIngestedNoteBaselines(wiki, {
    claims: [{
      id: 'clm_baseline_test',
      status: 'asserted',
      ev: [{ src: indexed.notes[0].path, quote: 'Alpha 使用词频。' }],
    }],
  })
  assert.equal(created.adopted, 2)
  assert.equal(getNote(root, indexed.notes[0].noteId).status, 'clean')
  assert.equal(getNote(root, indexed.notes[1].noteId).status, 'clean')
  const state = readNoteSyncState(root, indexed.notes[0].noteId)
  assert.ok(state.tree.segments.length > 0)
  assert.equal(state.baseline.source, 'ingest-ledger')
  assert.equal(state.claims.clm_baseline_test.sectionKeys.length > 0, true, '已有断言必须挂到对应段落')
  const counter = { calls: 0 }
  const results = await syncDirtyNotes(wiki, syncOptions(counter))
  assert.equal(results.length, 0)
  assert.equal(counter.calls, 0, '已补基线的未改笔记不得调用模型')
})

test('真实 openVault：补基线后真实修改的笔记仍会进入模型增量同步', async (t) => {
  const { root, wiki, record, notePath } = temporaryVault(t)
  ledgerAppend(root, 'source_ingested', {
    src: record.path,
    hash: buildDocumentTree(INITIAL).sourceHash.replace(/^sha256:/, ''),
    claimsWritten: 1,
  })
  assert.equal((await adoptIngestedNoteBaselines(wiki)).adopted, 1)
  assert.equal(getNote(root, record.noteId).status, 'clean')

  fs.writeFileSync(notePath, UPDATED, 'utf8')
  reconcileNotesIndex(root, null, { notesRoot: path.join(root, 'notes') })
  assert.equal(getNote(root, record.noteId).status, 'dirty')
  assert.equal((await adoptIngestedNoteBaselines(wiki)).adopted, 0, '已有 sync.json 的笔记不得被重新补基线')

  const counter = { calls: 0 }
  const results = await syncDirtyNotes(wiki, syncOptions(counter, { options: { cache: false } }))
  assert.equal(results.length, 1)
  assert.equal(results[0].status, 'ok')
  assert.ok(counter.calls > 0, '真实内容变化仍需调用模型处理')
})
