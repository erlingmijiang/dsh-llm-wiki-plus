import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { contentHash } from '../content-hash.js'
import {
  getChangeset,
  listChangesets,
  readChangeEvents,
  readVersionState,
  recordChangeset,
  revertChangeset,
} from '../changesets.js'

function fixture(t) {
  const vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-changesets-'))
  fs.mkdirSync(path.join(vaultRoot, 'notes'), { recursive: true })
  t.after(() => fs.rmSync(vaultRoot, { recursive: true, force: true }))
  return vaultRoot
}

function hash(text) {
  return `sha256:${contentHash(text)}`
}

function notePath(vaultRoot, relativePath) {
  return path.join(vaultRoot, ...relativePath.split('/'))
}

function writeNote(vaultRoot, relativePath, text) {
  const target = notePath(vaultRoot, relativePath)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text, 'utf8')
  return target
}

function operation(relativePath, before, after, op = 'edit_text') {
  return {
    op,
    path: relativePath,
    before,
    after,
    beforeHash: hash(before),
    afterHash: hash(after),
  }
}

function applied(vaultRoot, noteOps, extra = {}) {
  return recordChangeset(vaultRoot, {
    actor: 'agent:test',
    intent: '测试文本变更',
    noteOps,
    status: 'applied',
    ...extra,
  })
}

function snapshot(vaultRoot) {
  const result = {}
  const walk = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(directory, entry.name)
      const relative = path.relative(vaultRoot, full).split(path.sep).join('/')
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile()) result[relative] = fs.readFileSync(full).toString('base64')
      else result[relative] = '<non-file>'
    }
  }
  walk(vaultRoot)
  return result
}

function replay(events) {
  const statuses = new Map()
  const results = new Map()
  for (const event of events) {
    statuses.set(event.changeset, event.status)
    results.set(event.changeset, event.result)
    if (event.type === 'reversal' && event.status === 'applied') statuses.set(event.revertOf, 'reverted')
  }
  return { statuses, results, seq: events.at(-1)?.seq ?? 0 }
}

test('seq 连续递增，state 合并保留版本字段，changeset 与事件可回放', (t) => {
  const vaultRoot = fixture(t)
  assert.deepEqual(readVersionState(vaultRoot), {
    seq: 0,
    claimsHash: null,
    notesHash: null,
    renderHash: null,
    ontologyVersion: null,
  })
  assert.deepEqual(listChangesets(vaultRoot), [])
  assert.deepEqual(readChangeEvents(vaultRoot), [])

  const first = recordChangeset(vaultRoot, {
    id: 'chg_ignored',
    seq: 99,
    actor: 'human',
    intent: '提案',
    result: { votes: 1 },
    claimsHash: 'claims-1',
  })
  const second = recordChangeset(vaultRoot, {
    actor: 'agent:writer',
    status: 'applied',
    notesHash: 'notes-2',
    ontologyVersion: 3,
  })
  const third = recordChangeset(vaultRoot, {
    actor: 'agent:observer',
    status: 'observed',
    state: { renderHash: 'render-3', customClock: 'kept' },
  })

  assert.deepEqual([first.seq, second.seq, third.seq], [1, 2, 3])
  assert.notEqual(first.id, 'chg_ignored')
  assert.ok(first.id.startsWith('chg_'))
  assert.ok(Number.isFinite(Date.parse(first.created_at)))
  assert.ok(second.applied_at)
  assert.ok(third.observed_at)
  assert.deepEqual(readVersionState(vaultRoot), {
    seq: 3,
    claimsHash: 'claims-1',
    notesHash: 'notes-2',
    renderHash: 'render-3',
    ontologyVersion: 3,
    customClock: 'kept',
  })
  assert.deepEqual(listChangesets(vaultRoot).map((record) => record.id), [first.id, second.id, third.id])
  assert.deepEqual(getChangeset(vaultRoot, second.id), second)
  assert.equal(getChangeset(vaultRoot, 'chg_doesnotexist'), null)

  const events = readChangeEvents(vaultRoot)
  assert.deepEqual(events.map((event) => event.seq), [1, 2, 3])
  assert.deepEqual(events.map((event) => event.changeset), [first.id, second.id, third.id])
  const replayed = replay(events)
  assert.equal(replayed.seq, 3)
  assert.equal(replayed.statuses.get(first.id), 'proposed')
  assert.equal(replayed.statuses.get(second.id), 'applied')
  assert.equal(replayed.statuses.get(third.id), 'observed')
  assert.deepEqual(replayed.results.get(first.id), { votes: 1 })
  assert.ok(fs.existsSync(path.join(vaultRoot, '.wiki', 'changesets', `${first.id}.json`)))
})

test('损坏输入、非法状态、循环引用和坏 JSONL 均明确报错', (t) => {
  const vaultRoot = fixture(t)
  const invalidInputs = [
    null,
    [],
    { status: 'done' },
    { noteOps: {} },
    { claimOps: 'assert' },
    { ontologyOps: null },
    { actor: 42 },
    { intent: {} },
    { state: [] },
  ]
  for (const input of invalidInputs) {
    assert.throws(() => recordChangeset(vaultRoot, input), (error) => {
      assert.ok(['CHANGESET_INPUT_INVALID', 'CHANGESET_STATUS_INVALID'].includes(error.code))
      return true
    })
  }
  const circular = { actor: 'agent:test' }
  circular.result = circular
  assert.throws(() => recordChangeset(vaultRoot, circular), TypeError)
  assert.equal(fs.existsSync(path.join(vaultRoot, '.wiki')), false)

  const saved = recordChangeset(vaultRoot, { actor: 'agent:test' })
  fs.appendFileSync(path.join(vaultRoot, '.wiki', 'events.jsonl'), '{bad json}\n', 'utf8')
  assert.throws(() => readChangeEvents(vaultRoot), (error) => error.code === 'EVENT_LOG_CORRUPT' && error.line === 2)
  assert.throws(() => getChangeset(vaultRoot, '../outside'), (error) => error.code === 'CHANGESET_ID_INVALID')
  assert.equal(getChangeset(vaultRoot, saved.id).seq, 1)
})

test('claimOps 与 ontologyOps 均拒绝安全文本撤销，且整个 vault 零写入', async (t) => {
  for (const [field, expectedCode, value] of [
    ['claimOps', 'REVERT_CLAIMS_FORBIDDEN', [{ op: 'assert', claim: 'clm_a' }]],
    ['ontologyOps', 'REVERT_ONTOLOGY_FORBIDDEN', [{ op: 'add_property' }]],
  ]) {
    await t.test(field, (t) => {
      const vaultRoot = fixture(t)
      const before = '旧文本\n'
      const after = '新文本\n'
      writeNote(vaultRoot, 'notes/a.md', after)
      const original = applied(vaultRoot, [operation('notes/a.md', before, after)], { [field]: value })
      const beforeRevert = snapshot(vaultRoot)
      assert.throws(() => revertChangeset(vaultRoot, original.id, { write: true }), (error) => error.code === expectedCode)
      assert.deepEqual(snapshot(vaultRoot), beforeRevert)
      assert.equal(getChangeset(vaultRoot, original.id).status, 'applied')
      assert.equal(readChangeEvents(vaultRoot).length, 1)
    })
  }
})

test('create/delete/move、非 applied 与损坏快照拒绝撤销，零写入', async (t) => {
  for (const op of ['create', 'delete', 'move']) {
    await t.test(op, (t) => {
      const vaultRoot = fixture(t)
      writeNote(vaultRoot, 'notes/a.md', 'after')
      const original = applied(vaultRoot, [operation('a.md', 'before', 'after', op)])
      const beforeRevert = snapshot(vaultRoot)
      assert.throws(() => revertChangeset(vaultRoot, original.id, { write: true }), (error) => error.code === 'REVERT_OP_FORBIDDEN')
      assert.deepEqual(snapshot(vaultRoot), beforeRevert)
    })
  }

  await t.test('status', (t) => {
    const vaultRoot = fixture(t)
    writeNote(vaultRoot, 'notes/a.md', 'after')
    const original = recordChangeset(vaultRoot, {
      noteOps: [operation('a.md', 'before', 'after')],
      status: 'proposed',
    })
    const beforeRevert = snapshot(vaultRoot)
    assert.throws(() => revertChangeset(vaultRoot, original.id, { write: true }), (error) => error.code === 'REVERT_STATUS_INVALID')
    assert.deepEqual(snapshot(vaultRoot), beforeRevert)
  })

  await t.test('missing snapshot', (t) => {
    const vaultRoot = fixture(t)
    writeNote(vaultRoot, 'notes/a.md', 'after')
    const broken = operation('a.md', 'before', 'after')
    delete broken.before
    const original = applied(vaultRoot, [broken])
    const beforeRevert = snapshot(vaultRoot)
    assert.throws(() => revertChangeset(vaultRoot, original.id, { write: true }), (error) => error.code === 'NOTE_SNAPSHOT_INCOMPLETE')
    assert.deepEqual(snapshot(vaultRoot), beforeRevert)
  })

  await t.test('wrong snapshot hash', (t) => {
    const vaultRoot = fixture(t)
    writeNote(vaultRoot, 'notes/a.md', 'after')
    const broken = operation('a.md', 'before', 'after')
    broken.afterHash = hash('another snapshot')
    const original = applied(vaultRoot, [broken])
    const beforeRevert = snapshot(vaultRoot)
    assert.throws(() => revertChangeset(vaultRoot, original.id, { write: true }), (error) => error.code === 'NOTE_SNAPSHOT_HASH_MISMATCH')
    assert.deepEqual(snapshot(vaultRoot), beforeRevert)
  })
})

test('当前文本或 afterHash 漂移时拒绝覆盖，笔记和历史零写入', (t) => {
  const vaultRoot = fixture(t)
  const before = 'Agent 旧内容\n'
  const after = 'Agent 新内容\n'
  const target = writeNote(vaultRoot, 'notes/【Agent】智能体/a.md', after)
  const original = applied(vaultRoot, [operation('notes/【Agent】智能体/a.md', before, after, 'edit_block')])
  const drifted = `${after}人类随后新增的一行\n`
  fs.writeFileSync(target, drifted, 'utf8')
  const beforeRevert = snapshot(vaultRoot)

  assert.throws(() => revertChangeset(vaultRoot, original.id, { write: true }), (error) => {
    assert.equal(error.code, 'NOTE_DRIFT')
    assert.equal(error.expectedHash, hash(after))
    assert.equal(error.actualHash, hash(drifted))
    return true
  })
  assert.deepEqual(snapshot(vaultRoot), beforeRevert)
  assert.equal(fs.readFileSync(target, 'utf8'), drifted)
  assert.equal(getChangeset(vaultRoot, original.id).status, 'applied')
  assert.equal(readChangeEvents(vaultRoot).length, 1)
})

test('成功撤销严格恢复 before，追加 reversal/event 并保留原历史', (t) => {
  const vaultRoot = fixture(t)
  const cases = [
    ['notes/a.md', '旧 A\n', '新 A\n', 'edit_text'],
    ['notes/【Agent】智能体/b.md', '', '追加 B\n', 'append_block'],
    ['notes/c.md', '# 旧 C\n\n内容\n', '# 新 C\n\n内容\n', 'edit_block'],
  ]
  const operations = []
  for (const [relativePath, before, after, op] of cases) {
    writeNote(vaultRoot, relativePath, after)
    operations.push(operation(relativePath, before, after, op))
  }
  const original = applied(vaultRoot, operations, { notesHash: 'notes-after' })
  const beforePreview = snapshot(vaultRoot)
  const preview = revertChangeset(vaultRoot, original.id)
  assert.equal(preview.status, 'ready')
  assert.equal(preview.write, false)
  assert.equal(preview.revertOf, original.id)
  assert.deepEqual(snapshot(vaultRoot), beforePreview)

  const reversal = revertChangeset(vaultRoot, original.id, { write: true, actor: 'human' })
  assert.equal(reversal.status, 'applied')
  assert.equal(reversal.kind, 'reversal')
  assert.equal(reversal.revertOf, original.id)
  assert.equal(reversal.actor, 'human')
  assert.equal(reversal.seq, 2)
  for (const [relativePath, before] of cases) {
    assert.equal(fs.readFileSync(notePath(vaultRoot, relativePath), 'utf8'), before)
  }
  for (const noteOp of reversal.noteOps) {
    const source = operations.find((item) => item.op === noteOp.op && hash(item.before) === noteOp.afterHash)
    assert.ok(source)
    assert.equal(noteOp.before, source.after)
    assert.equal(noteOp.after, source.before)
    assert.equal(noteOp.beforeHash, source.afterHash)
    assert.equal(noteOp.afterHash, source.beforeHash)
  }

  assert.deepEqual(getChangeset(vaultRoot, reversal.id), reversal)
  const reverted = getChangeset(vaultRoot, original.id)
  assert.equal(reverted.status, 'reverted')
  assert.equal(reverted.reverted_by, reversal.id)
  assert.ok(reverted.reverted_at)
  assert.equal(fs.existsSync(path.join(vaultRoot, '.wiki', 'changesets', `${original.id}.json`)), true)
  assert.deepEqual(listChangesets(vaultRoot).map((record) => [record.seq, record.status]), [
    [1, 'reverted'],
    [2, 'applied'],
  ])
  const events = readChangeEvents(vaultRoot)
  assert.equal(events.length, 2)
  assert.equal(events[1].type, 'reversal')
  assert.equal(events[1].revertOf, original.id)
  const replayed = replay(events)
  assert.equal(replayed.statuses.get(original.id), 'reverted')
  assert.equal(replayed.statuses.get(reversal.id), 'applied')
  assert.equal(readVersionState(vaultRoot).seq, 2)
  assert.equal(readVersionState(vaultRoot).notesHash, 'notes-after')

  const afterSuccess = snapshot(vaultRoot)
  assert.throws(() => revertChangeset(vaultRoot, original.id, { write: true }), (error) => error.code === 'REVERT_STATUS_INVALID')
  assert.deepEqual(snapshot(vaultRoot), afterSuccess)
})

test('相对路径穿越与 notes 外绝对路径均被拒绝', async (t) => {
  for (const kind of ['relative', 'nested', 'absolute']) {
    await t.test(kind, (t) => {
      const vaultRoot = fixture(t)
      const outside = writeNote(vaultRoot, 'outside.md', '外部内容不动\n')
      const dangerousPath = kind === 'absolute'
        ? outside
        : kind === 'nested' ? 'notes/../../outside.md' : '../outside.md'
      const original = applied(vaultRoot, [operation(dangerousPath, '旧外部\n', '外部内容不动\n')])
      const beforeRevert = snapshot(vaultRoot)
      assert.throws(() => revertChangeset(vaultRoot, original.id, { write: true }), (error) => error.code === 'NOTE_PATH_OUTSIDE')
      assert.deepEqual(snapshot(vaultRoot), beforeRevert)
      assert.equal(fs.readFileSync(outside, 'utf8'), '外部内容不动\n')
    })
  }
})

test('第二篇原子写失败时回滚第一篇，原单保持 applied 并记录 failed reversal', (t) => {
  const vaultRoot = fixture(t)
  const firstTarget = writeNote(vaultRoot, 'notes/a.md', 'after A')
  const secondTarget = writeNote(vaultRoot, 'notes/b.md', 'after B')
  const original = applied(vaultRoot, [
    operation('a.md', 'before A', 'after A'),
    operation('b.md', 'before B', 'after B'),
  ])
  const originalRename = fs.renameSync
  fs.renameSync = function injectedRenameFailure(from, to) {
    if (path.resolve(to) === path.resolve(secondTarget)) {
      const error = new Error('注入的第二篇 rename 失败')
      error.code = 'EIO'
      throw error
    }
    return originalRename.call(fs, from, to)
  }
  t.after(() => { fs.renameSync = originalRename })

  let thrown
  try {
    assert.throws(() => revertChangeset(vaultRoot, original.id, { write: true }), (error) => {
      thrown = error
      assert.equal(error.code, 'EIO')
      assert.deepEqual(error.rollbackErrors, [])
      assert.equal(error.failedChangeset.status, 'failed')
      return true
    })
  } finally {
    fs.renameSync = originalRename
  }

  assert.ok(thrown)
  assert.equal(fs.readFileSync(firstTarget, 'utf8'), 'after A')
  assert.equal(fs.readFileSync(secondTarget, 'utf8'), 'after B')
  assert.equal(getChangeset(vaultRoot, original.id).status, 'applied')
  assert.equal(thrown.failedChangeset.revertOf, original.id)
  assert.equal(thrown.failedChangeset.result.rollback, 'restored')
  assert.equal(thrown.failedChangeset.seq, 2)
  const events = readChangeEvents(vaultRoot)
  assert.equal(events.length, 2)
  assert.equal(events[1].type, 'reversal')
  assert.equal(events[1].status, 'failed')
  assert.equal(events[1].revertOf, original.id)
  assert.equal(readVersionState(vaultRoot).seq, 2)
})
