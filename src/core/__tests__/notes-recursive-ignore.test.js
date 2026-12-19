import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

import { openVault } from '../lib.js'
import { classifyNotesTree, defaultNotesPolicy, matchesNotesPathGlob, normalizeNotesPolicy, saveNotesPolicy } from '../notes-policy.js'
import { listIntakeCandidates } from '../intake-candidates.js'
import { planNoteIngestBatch } from '../ingest-batch-plan.js'
import { listNotes, reconcileNotesIndex } from '../notes-index.js'

function write(notes, rel, text = '# x\n') {
  const target = path.join(notes, ...rel.split('/'))
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, text, 'utf8')
}

test('递归目录规则：子目录继承 + 任意层通配忽略 + 自定义类别按笔记处理', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-notes-recursive-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  openVault(root, { autoInit: true })
  const notes = path.join(root, 'notes')
  write(notes, '项目/子目录/说明.md')
  write(notes, '项目/子目录/data.json', '{}')
  write(notes, '项目/scripts/run.py', 'print(1)')
  write(notes, '项目/temp/cache.md')
  write(notes, '其他/data.json', '{}')
  write(notes, '其他/正文.md')

  assert.equal(matchesNotesPathGlob('项目/子目录/data.json', '**/*.json'), true)
  assert.equal(matchesNotesPathGlob('项目/子目录/说明.md', '项目/**'), true)
  assert.equal(matchesNotesPathGlob('项目/子目录/说明.md', '*.json'), false)

  const policy = normalizeNotesPolicy({
    ...defaultNotesPolicy(),
    default: 'note',
    rules: [
      { match: '项目/', class: 'project', reason: 'project-folder' },
      { match: '项目/temp/', class: 'excluded', reason: 'project-temp' },
      { match: '**/*.json', class: 'excluded', reason: 'ignore-json' },
      { match: '*.py', class: 'excluded', reason: 'ignore-python' },
    ],
  })
  assert.equal(policy.classes.project.authority, 1, '自定义类别应自动补一份基础定义')
  saveNotesPolicy(root, policy)
  const result = classifyNotesTree(notes, policy)
  const byPath = new Map(result.files.map((file) => [file.path, file]))
  assert.equal(result.entries.find((entry) => entry.path === '项目').class, 'project')
  assert.equal(byPath.get('项目/子目录/说明.md').class, 'project')
  assert.equal(byPath.get('项目/子目录/说明.md').note, true)
  assert.equal(byPath.get('项目/子目录/data.json').class, 'excluded')
  assert.equal(byPath.get('项目/子目录/data.json').note, false)
  assert.equal(byPath.get('项目/scripts/run.py').class, 'excluded')
  assert.equal(byPath.get('其他/data.json').class, 'excluded')
  assert.equal(byPath.get('其他/正文.md').note, true)
  assert.equal(byPath.has('项目/temp/cache.md'), false, '被规则排除的嵌套目录不再扫描')
  assert.ok(result.skipped.some((item) => item.path === '项目/temp'))

  const listed = listIntakeCandidates(root)
  const candidatePaths = listed.candidates.map((item) => item.path)
  assert.ok(candidatePaths.includes('notes/项目/子目录/说明.md'))
  assert.ok(candidatePaths.includes('notes/其他/正文.md'))
  assert.ok(!candidatePaths.some((item) => item.endsWith('.json') || item.endsWith('.py')))
  assert.ok(!listed.needsProcessing.some((item) => item.path.endsWith('.json') || item.path.endsWith('.py')))

  const planned = planNoteIngestBatch(root, [path.join(notes, '项目')])
  assert.deepEqual(planned.items, [{ source: 'notes/项目/子目录/说明.md', kind: 'note' }])
  reconcileNotesIndex(root, null, { notesRoot: notes })
  assert.ok(listNotes(root).some((note) => note.path === 'notes/项目/子目录/说明.md' && note.class === 'project'))
})
