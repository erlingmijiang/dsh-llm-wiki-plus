import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { classifyNotesTree, defaultNotesPolicy, loadNotesPolicy, normalizeNotesPolicy } from '../notes-policy.js'
import {
  detachNote,
  getNote,
  hashNoteBody,
  listNotes,
  markNoteClean,
  markNoteDirty,
  noteIndexPath,
  reconcileNotesIndex,
  renameNotePath,
} from '../notes-index.js'
import { findEvidenceSource } from '../source-layout.js'

function fixture(t) {
  const vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-notes-index-'))
  t.after(() => fs.rmSync(vaultRoot, { recursive: true, force: true }))
  const notesRoot = path.join(vaultRoot, 'notes')
  fs.mkdirSync(notesRoot, { recursive: true })
  return { vaultRoot, notesRoot }
}

function write(data, relativePath, text) {
  const target = path.join(data.notesRoot, ...relativePath.split('/'))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text, 'utf8')
  return target
}

function reconcile(data) {
  const policy = loadNotesPolicy(data.vaultRoot)
  return reconcileNotesIndex(data.vaultRoot, classifyNotesTree(data.notesRoot, policy))
}

test('note_id 稳定且只写每篇索引，根文件不进入索引', (t) => {
  const data = fixture(t)
  const original = '# Agent\n\n正文\n'
  const notePath = write(data, '【Agent】智能体/a.md', original)
  write(data, 'README.md', '根文件')

  const first = reconcile(data)
  assert.equal(first.notes.length, 1)
  assert.equal(first.added.length, 1)
  assert.equal(first.counts.rootFiles, 1)
  assert.equal(first.notes[0].status, 'dirty')
  assert.equal(first.notes[0].maintainer, 'agent')
  assert.match(first.notes[0].noteId, /^nte_[0-9a-z]{26}$/)
  assert.equal(first.notes[0].bodyHash, hashNoteBody(original))
  assert.ok(first.notes[0].managedHash.startsWith('sha256:'))
  assert.ok(fs.existsSync(noteIndexPath(data.vaultRoot, first.notes[0].noteId)))
  assert.equal(fs.readFileSync(notePath, 'utf8'), original)

  const id = first.notes[0].noteId
  const second = reconcile(data)
  assert.equal(second.notes.length, 1)
  assert.equal(second.notes[0].noteId, id)
  assert.equal(second.unchanged.length, 1)
  assert.equal(second.added.length, 0)
  assert.deepEqual(second.notes[0].pathHistory, ['notes/【Agent】智能体/a.md'])
  assert.equal(listNotes(data.vaultRoot)[0].noteId, id)
  assert.equal(fs.readFileSync(notePath, 'utf8'), original)
})

test('正文变化标 dirty，markClean 保留 lastSeq，显式 dirty 可附最新 hash', (t) => {
  const data = fixture(t)
  const notePath = write(data, '【Agent】智能体/a.md', '第一版\n')
  const first = reconcile(data)
  const id = first.notes[0].noteId
  const clean = markNoteClean(data.vaultRoot, id, { lastSeq: 7 })
  assert.equal(clean.status, 'clean')
  assert.equal(clean.lastSeq, 7)

  fs.writeFileSync(notePath, '第二版\n', 'utf8')
  const dirty = reconcile(data)
  assert.equal(dirty.notes[0].noteId, id)
  assert.equal(dirty.notes[0].status, 'dirty')
  assert.equal(dirty.notes[0].lastSeq, 7)
  assert.equal(dirty.notes[0].bodyHash, hashNoteBody('第二版\n'))
  assert.notEqual(dirty.notes[0].bodyHash, first.notes[0].bodyHash)

  markNoteClean(data.vaultRoot, id, { seq: 8 })
  const explicit = markNoteDirty(data.vaultRoot, id, { currentText: '第三版\n' })
  assert.equal(explicit.status, 'dirty')
  assert.equal(explicit.bodyHash, hashNoteBody('第三版\n'))
  assert.equal(explicit.lastSeq, 8)
  assert.equal(fs.readFileSync(notePath, 'utf8'), '第二版\n')
})

test('同内容改名复用 note_id 并保留 pathHistory，不产生 detached', (t) => {
  const data = fixture(t)
  const oldPath = write(data, '【Agent】智能体/old.md', '稳定正文\n')
  const first = reconcile(data)
  const id = first.notes[0].noteId
  const newPath = path.join(data.notesRoot, '= 专题笔记 = agentscope', 'new.md')
  fs.mkdirSync(path.dirname(newPath), { recursive: true })
  fs.renameSync(oldPath, newPath)

  const result = reconcile(data)
  assert.equal(result.notes.length, 1)
  assert.equal(result.notes[0].noteId, id)
  assert.equal(result.notes[0].path, 'notes/= 专题笔记 = agentscope/new.md')
  assert.equal(result.notes[0].class, 'note')
  assert.ok(result.notes[0].pathHistory.includes('notes/【Agent】智能体/old.md'))
  assert.ok(result.notes[0].pathHistory.includes('notes/= 专题笔记 = agentscope/new.md'))
  assert.equal(result.renamed.length, 1)
  assert.equal(result.renamed[0].identity, 'bodyHash')
  assert.equal(result.detached.length, 0)
  assert.equal(fs.readFileSync(newPath, 'utf8'), '稳定正文\n')
})

test('删除标 detached 且不硬删索引，同路径恢复仍复用原 note_id', (t) => {
  const data = fixture(t)
  const notePath = write(data, '【Agent】智能体/a.md', '会恢复的正文\n')
  const first = reconcile(data)
  const id = first.notes[0].noteId

  fs.unlinkSync(notePath)
  const deleted = reconcile(data)
  assert.equal(deleted.notes.length, 1)
  assert.equal(deleted.notes[0].noteId, id)
  assert.equal(deleted.notes[0].status, 'detached')
  assert.equal(deleted.detached.length, 1)
  assert.equal(deleted.counts.active, 0)
  assert.ok(fs.existsSync(noteIndexPath(data.vaultRoot, id)))
  assert.equal(getNote(data.vaultRoot, id).status, 'detached')

  write(data, '【Agent】智能体/a.md', '会恢复的正文\n')
  const restored = reconcile(data)
  assert.equal(restored.notes.length, 1)
  assert.equal(restored.notes[0].noteId, id)
  assert.equal(restored.notes[0].status, 'dirty')
  assert.equal(restored.counts.active, 1)
})

test('wiki_id 让改名并同时改正文仍保持身份', (t) => {
  const data = fixture(t)
  const embeddedId = 'nte_humanprovided123'
  const oldPath = write(data, '【Agent】智能体/old.md', `---\nwiki_id: ${embeddedId}\n---\n第一版\n`)
  const first = reconcile(data)
  assert.equal(first.notes[0].noteId, embeddedId)

  const newPath = path.join(data.notesRoot, '【Agent】智能体', 'new.md')
  fs.renameSync(oldPath, newPath)
  fs.writeFileSync(newPath, `---\nwiki_id: ${embeddedId}\n---\n改名并修改后的第二版\n`, 'utf8')
  const result = reconcile(data)
  assert.equal(result.notes.length, 1)
  assert.equal(result.notes[0].noteId, embeddedId)
  assert.equal(result.renamed[0].identity, 'wiki_id')
  assert.ok(result.notes[0].pathHistory.includes('notes/【Agent】智能体/old.md'))
  assert.ok(result.notes[0].pathHistory.includes('notes/【Agent】智能体/new.md'))
  assert.equal(result.notes[0].status, 'dirty')
})

test('改名后旧证据 src 通过 pathHistory 解析到当前文件，不改写断言', (t) => {
  const data = fixture(t)
  const oldPath = write(data, '【Agent】智能体/old.md', '原始正文\n')
  const id = reconcile(data).notes[0].noteId
  const nextPath = 'notes/【Agent】智能体/new.md'
  renameNotePath(data.vaultRoot, id, nextPath)
  fs.renameSync(oldPath, path.join(data.vaultRoot, nextPath))
  assert.equal(findEvidenceSource(data.vaultRoot, 'notes/【Agent】智能体/old.md'), nextPath)
})

test('目录规则覆盖的权威度/新鲜度写入笔记索引', (t) => {
  const data = fixture(t)
  write(data, '项目-Alpha/方案.md', '# 方案\n')
  const policy = normalizeNotesPolicy({
    ...defaultNotesPolicy(),
    default: 'note',
    rules: [{ match: '项目-*', class: 'note', authority: 0.6, freshnessDays: 365 }],
  })
  const result = reconcileNotesIndex(data.vaultRoot, null, { policy })
  const note = listNotes(data.vaultRoot)[0]
  assert.equal(result.notes.length, 1)
  assert.equal(note.class, 'note')
  assert.equal(note.authority, 0.6)
  assert.equal(note.freshnessDays, 365)
})

test('显式改名和 detach 只修改库内索引，不移动或删除真实笔记', (t) => {
  const data = fixture(t)
  const notePath = write(data, '【Agent】智能体/a.md', '人类正文\n')
  const id = reconcile(data).notes[0].noteId
  const renamed = renameNotePath(data.vaultRoot, id, 'notes/= 专题/new.md')
  assert.equal(renamed.previousPath, 'notes/【Agent】智能体/a.md')
  assert.equal(renamed.path, 'notes/= 专题/new.md')
  assert.ok(renamed.pathHistory.includes('notes/【Agent】智能体/a.md'))
  assert.ok(fs.existsSync(notePath))
  assert.equal(fs.existsSync(path.join(data.vaultRoot, 'notes/= 专题/new.md')), false)

  const detached = detachNote(data.vaultRoot, id)
  assert.equal(detached.status, 'detached')
  assert.ok(fs.existsSync(notePath))
  assert.ok(fs.existsSync(noteIndexPath(data.vaultRoot, id)))
  assert.equal(fs.readFileSync(notePath, 'utf8'), '人类正文\n')
})
