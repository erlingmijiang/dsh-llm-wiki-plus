import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { NotesWatcher, reconcileNotes } from '../notes-watcher.js'
import {
  getNote,
  hashNoteBody,
  listNotes,
  markNoteClean,
  noteIndexPath,
} from '../notes-index.js'
import { defaultNotesPolicy } from '../notes-policy.js'

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function fixture(t, { createNotes = true } = {}) {
  const vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-notes-watcher-'))
  const notesRoot = path.join(vaultRoot, 'notes')
  if (createNotes) fs.mkdirSync(notesRoot, { recursive: true })
  let watcher = null
  t.after(async () => {
    if (watcher) await watcher.stop()
    fs.rmSync(vaultRoot, { recursive: true, force: true })
  })
  return {
    vaultRoot,
    notesRoot,
    createWatcher(options = {}) {
      watcher = new NotesWatcher(vaultRoot, {
        notesRoot,
        policy: defaultNotesPolicy(),
        ...options,
      })
      return watcher
    },
  }
}

function writeNote(notesRoot, relativePath, text) {
  const target = path.join(notesRoot, ...relativePath.split('/'))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text, 'utf8')
  return target
}

function noteFiles(notesRoot) {
  if (!fs.existsSync(notesRoot)) return []
  const files = []
  const walk = (directory, prefix = '') => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      if (entry.isDirectory()) walk(path.join(directory, entry.name), relative)
      else if (entry.isFile()) files.push(relative)
    }
  }
  walk(notesRoot)
  return files.sort()
}

async function waitFor(check, message, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = check()
    if (value) return value
    await delay(20)
  }
  assert.fail(message)
}

test('watcher 生命周期：编辑 dirty、改名保 id、删除 detached、stop 后静默且零 LLM', async (t) => {
  const data = fixture(t)
  const original = '# 第一篇\n\n原始正文\n'
  const edited = '# 第一篇\n\n测试自身编辑后的正文\n'
  const notePath = writeNote(data.notesRoot, '【Agent】智能体/a.md', original)
  const changes = []
  const errors = []
  let llmCalls = 0
  const watcher = data.createWatcher({
    debounceMs: 50,
    onChange: (summary) => changes.push(summary),
    onError: (error) => errors.push(error),
  })

  const initial = await watcher.start()
  assert.equal(initial.reason, 'initial')
  assert.equal(initial.added.length, 1)
  const id = initial.notes[0].noteId
  assert.equal(initial.notes[0].status, 'dirty')
  assert.equal(fs.readFileSync(notePath, 'utf8'), original)
  assert.deepEqual(noteFiles(data.notesRoot), ['【Agent】智能体/a.md'])
  assert.equal(watcher.status.watching, true)
  assert.equal(watcher.status.watchState, 'recursive')

  await watcher.start()
  assert.equal(changes.length, 1, '重复 start 不得重复初始扫描')
  markNoteClean(data.vaultRoot, id, { lastSeq: 9 })
  assert.equal(getNote(data.vaultRoot, id).status, 'clean')

  const beforeEdit = changes.length
  fs.writeFileSync(notePath, edited, 'utf8')
  const dirty = await waitFor(
    () => changes.slice(beforeEdit).find((summary) =>
      summary.notes.some((note) => note.noteId === id && note.status === 'dirty' && note.bodyHash === hashNoteBody(edited))),
    '编辑后未收到 dirty 对账摘要',
  )
  assert.equal(dirty.reason, 'change')
  assert.equal(dirty.notes[0].lastSeq, 9)
  assert.equal(fs.readFileSync(notePath, 'utf8'), edited)
  assert.deepEqual(noteFiles(data.notesRoot), ['【Agent】智能体/a.md'])

  const renamedPath = path.join(data.notesRoot, '【Agent】智能体', 'renamed.md')
  const beforeRename = changes.length
  fs.renameSync(notePath, renamedPath)
  const renamed = await waitFor(
    () => changes.slice(beforeRename).find((summary) =>
      summary.renamed.some((entry) => entry.noteId === id && entry.to === 'notes/【Agent】智能体/renamed.md')),
    '改名后未收到保留 note_id 的对账摘要',
  )
  assert.equal(renamed.notes.length, 1)
  assert.equal(renamed.notes[0].noteId, id)
  assert.equal(renamed.notes[0].path, 'notes/【Agent】智能体/renamed.md')
  assert.ok(renamed.notes[0].pathHistory.includes('notes/【Agent】智能体/a.md'))
  assert.equal(renamed.detached.length, 0)
  assert.equal(fs.readFileSync(renamedPath, 'utf8'), edited)
  assert.deepEqual(noteFiles(data.notesRoot), ['【Agent】智能体/renamed.md'])

  const beforeDelete = changes.length
  fs.unlinkSync(renamedPath)
  const detached = await waitFor(
    () => changes.slice(beforeDelete).find((summary) => summary.detached.some((note) => note.noteId === id)),
    '删除后未收到 detached 对账摘要',
  )
  assert.equal(detached.notes[0].status, 'detached')
  assert.equal(detached.counts.active, 0)
  assert.equal(getNote(data.vaultRoot, id).status, 'detached')
  assert.ok(fs.existsSync(noteIndexPath(data.vaultRoot, id)), 'detached 不得硬删机器索引')
  assert.deepEqual(noteFiles(data.notesRoot), [])

  await watcher.stop()
  await watcher.stop()
  const stoppedChanges = changes.length
  const stoppedScans = watcher.status.scans
  const afterStop = writeNote(data.notesRoot, '【Agent】智能体/after-stop.md', 'stop 后由测试创建\n')
  await delay(250)
  assert.equal(changes.length, stoppedChanges)
  assert.equal(watcher.status.scans, stoppedScans)
  assert.equal(watcher.status.watching, false)
  assert.equal(watcher.status.debouncePending, false)
  assert.equal(watcher.status.watchState, 'stopped')
  assert.equal(fs.readFileSync(afterStop, 'utf8'), 'stop 后由测试创建\n')
  assert.deepEqual(noteFiles(data.notesRoot), ['【Agent】智能体/after-stop.md'])
  assert.equal(listNotes(data.vaultRoot)[0].status, 'detached', 'stop 后的新文件不得触发对账')

  assert.equal(llmCalls, 0)
  assert.deepEqual(errors, [])
})

test('notes 目录缺失时清晰降级，手动 scan 可用并在目录出现后恢复 watch', async (t) => {
  const data = fixture(t, { createNotes: false })
  const errors = []
  const watcher = data.createWatcher({
    debounceMs: 20,
    onError: (error, context) => errors.push({ error, context }),
  })

  const missing = await watcher.start()
  assert.equal(missing.classification.missing, true)
  assert.ok(missing.warnings.some((warning) => warning.code === 'NOTES_ROOT_MISSING'))
  assert.equal(watcher.status.started, true)
  assert.equal(watcher.status.watching, false)
  assert.equal(watcher.status.watchState, 'missing-root')
  assert.equal(watcher.status.watchError.code, 'NOTES_ROOT_MISSING')
  assert.ok(errors.some(({ error, context }) => error.code === 'NOTES_ROOT_MISSING' && context.scanAvailable))

  const notePath = writeNote(data.notesRoot, '= 专题/manual.md', '手动扫描正文\n')
  const scanned = await watcher.scan('root-created')
  assert.equal(scanned.reason, 'root-created')
  assert.equal(scanned.added.length, 1)
  assert.equal(scanned.notes[0].path, 'notes/= 专题/manual.md')
  assert.equal(watcher.status.watching, true)
  assert.equal(watcher.status.watchState, 'recursive')
  assert.equal(fs.readFileSync(notePath, 'utf8'), '手动扫描正文\n')
  await watcher.stop()
})

test('显式 scan 与异步 onChange 串行，纯 reconcileNotes 不需要 watcher 或 LLM', async (t) => {
  const data = fixture(t)
  writeNote(data.notesRoot, '(反思)/entry.md', '反思正文\n')
  const direct = reconcileNotes(data.vaultRoot, {
    notesRoot: data.notesRoot,
    policy: defaultNotesPolicy(),
  })
  assert.equal(direct.notes.length, 1)
  assert.equal(direct.notes[0].class, 'reflection')

  let active = 0
  let maximumActive = 0
  const reasons = []
  const watcher = data.createWatcher({
    onChange: async (summary) => {
      active += 1
      maximumActive = Math.max(maximumActive, active)
      reasons.push(summary.reason)
      await delay(15)
      active -= 1
    },
  })
  await watcher.start()
  await Promise.all([watcher.scan('first'), watcher.scan('second'), watcher.scan('third')])
  assert.deepEqual(reasons, ['initial', 'first', 'second', 'third'])
  assert.equal(maximumActive, 1)
  assert.equal(watcher.status.scanning, false)
  assert.equal(watcher.status.queuedScans, 0)
  await watcher.stop()
})
