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
  revertChangeset,
} from '../changesets.js'
import {
  applyBlockEdit,
  blockRegistryPath,
  handoffBlockToAgent,
  hashBlockContent,
  managedContentHash,
  parseBlockDocument,
  parseBlocks,
  reconcileBlockOwnership,
} from '../blocks.js'

function fixture(t) {
  const vaultRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-blocks-'))
  t.after(() => fs.rmSync(vaultRoot, { recursive: true, force: true }))
  const noteId = 'nte_testblocks'
  const notePath = path.join(vaultRoot, 'notes/【Agent】智能体/test.md')
  fs.mkdirSync(path.dirname(notePath), { recursive: true })
  return { vaultRoot, noteId, notePath }
}

function markedBlock(id, owner, content, kind = 'summary') {
  const body = content.endsWith('\n') ? content : `${content}\n`
  return `<!-- wiki:block:start id="${id}" owner="${owner}" kind="${kind}" base="${hashBlockContent(body)}" -->\n${body}<!-- wiki:block:end -->\n`
}

function save(fixtureData, text) {
  fs.writeFileSync(fixtureData.notePath, text, 'utf8')
}

test('parseBlocks 区分人类正文与 Agent 块，managedHash 只跟受管内容变化', () => {
  const first = markedBlock('blk_a', 'agent:researcher', '摘要甲')
  const second = markedBlock('blk_b', 'agent:writer', '问题乙', 'questions')
  const text = `# 标题\n\n人类正文\n${first}中间人类文字\n${second}结尾\n`
  const document = parseBlockDocument(text)
  assert.equal(document.errors.length, 0)
  assert.equal(document.blocks.length, 2)
  assert.equal(document.segments.filter((segment) => segment.owner === 'human').length, 3)
  const blocks = parseBlocks(text)
  assert.equal(blocks[0].id, 'blk_a')
  assert.equal(blocks[0].owner, 'agent:researcher')
  assert.equal(blocks[1].kind, 'questions')
  assert.equal(blocks[0].base, hashBlockContent(blocks[0].content))

  const humanOnlyEdit = text.replace('人类正文', '人类改正文')
  assert.equal(managedContentHash(humanOnlyEdit), managedContentHash(text))
  assert.notEqual(managedContentHash(text.replace('摘要甲', '摘要丙')), managedContentHash(text))
})

test('Agent 在自己的块内直接原子写，其他 Agent 与人类正文不变', (t) => {
  const data = fixture(t)
  const researcher = markedBlock('blk_a', 'agent:researcher', '旧摘要')
  const writer = markedBlock('blk_b', 'agent:writer', '其他 Agent 内容', 'review')
  const original = `人类开头\n${researcher}人类中间\n${writer}人类结尾\n`
  save(data, original)

  const result = applyBlockEdit({
    ...data,
    blockId: 'blk_a',
    owner: 'agent:researcher',
    content: '新摘要\n第二行',
    seq: 12,
  })
  assert.equal(result.written, true)
  assert.equal(result.block.owner, 'agent:researcher')
  assert.equal(result.block.content, '新摘要\n第二行\n')
  assert.equal(result.registry.maintainer, 'agent')
  assert.equal(result.registryBlock.baseHash, hashBlockContent('新摘要\n第二行\n'))
  assert.equal(result.registryBlock.updatedSeq, 12)

  const disk = fs.readFileSync(data.notePath, 'utf8')
  assert.ok(disk.startsWith('人类开头\n'))
  assert.ok(disk.includes('人类中间\n'))
  assert.ok(disk.includes('其他 Agent 内容\n'))
  assert.ok(disk.endsWith('人类结尾\n'))
  assert.equal(parseBlocks(disk)[1].content, '其他 Agent 内容\n')
  assert.equal(result.baseHash, parseBlocks(disk)[0].base)
  assert.ok(fs.existsSync(blockRegistryPath(data.vaultRoot, data.noteId)))
  assert.ok(!fs.readdirSync(path.dirname(data.notePath)).some((name) => name.includes('.tmp-')))
})

test('多 Agent owner 隔离，越权写入不改变文件', (t) => {
  const data = fixture(t)
  const original = markedBlock('blk_a', 'agent:researcher', '研究员内容')
  save(data, original)

  assert.throws(() => applyBlockEdit(
    data.vaultRoot,
    data.noteId,
    'blk_a',
    'agent:writer',
    '越权内容',
    { notePath: data.notePath },
  ), (error) => error.code === 'BLOCK_OWNER_MISMATCH')
  assert.equal(fs.readFileSync(data.notePath, 'utf8'), original)
  assert.equal(fs.existsSync(blockRegistryPath(data.vaultRoot, data.noteId)), false)
})

test('base 冲突抛 BLOCK_BASE_MISMATCH，不覆盖人类修改也不改 registry', (t) => {
  const data = fixture(t)
  const original = `人类正文不动\n${markedBlock('blk_a', 'agent:researcher', 'Agent 原内容')}`
  save(data, original)
  reconcileBlockOwnership(data.vaultRoot, data.noteId, original, { notePath: data.notePath, write: false })
  const registryBefore = fs.readFileSync(blockRegistryPath(data.vaultRoot, data.noteId), 'utf8')

  const humanEdited = original.replace('Agent 原内容', '人类同时修改')
  save(data, humanEdited)
  assert.throws(() => applyBlockEdit({
    ...data,
    blockId: 'blk_a',
    owner: 'agent:researcher',
    content: 'Agent 试图覆盖',
  }), (error) => {
    assert.equal(error.code, 'BLOCK_BASE_MISMATCH')
    assert.equal(error.blockId, 'blk_a')
    assert.ok(error.expected)
    assert.ok(error.actual)
    return true
  })
  assert.equal(fs.readFileSync(data.notePath, 'utf8'), humanEdited)
  assert.equal(fs.readFileSync(blockRegistryPath(data.vaultRoot, data.noteId), 'utf8'), registryBefore)
})

test('reconcileBlockOwnership 只转移被人类编辑的块，删除不复活且不影响其他 Agent', (t) => {
  const data = fixture(t)
  const blockA = markedBlock('blk_a', 'agent:researcher', '研究员摘要')
  const blockB = markedBlock('blk_b', 'agent:writer', 'Writer 摘要')
  const blockC = markedBlock('blk_c', 'agent:researcher', '将被删除', 'gap')
  save(data, `人类开头\n${blockA}${blockB}${blockC}人类结尾\n`)
  reconcileBlockOwnership(data.vaultRoot, data.noteId, { notePath: data.notePath })

  const before = fs.readFileSync(data.notePath, 'utf8')
  const humanVersion = before
    .replace('研究员摘要', '人类改过的摘要')
    .replace('人类开头', '人类自由改正文')
    .replace(blockC, '')
  save(data, humanVersion)

  const reconciled = reconcileBlockOwnership(data.vaultRoot, data.noteId, { notePath: data.notePath, seq: 20 })
  assert.deepEqual(reconciled.transferred, ['blk_a'])
  assert.deepEqual(reconciled.deleted, ['blk_c'])
  assert.equal(reconciled.maintainer, 'agent')
  assert.equal(reconciled.registry.maintainer, 'agent')
  assert.equal(reconciled.blocks.find((block) => block.id === 'blk_a').owner, 'human')
  assert.equal(reconciled.blocks.find((block) => block.id === 'blk_b').owner, 'agent:writer')
  assert.ok(reconciled.text.includes('人类改过的摘要'))
  assert.ok(reconciled.text.includes('人类自由改正文'))
  assert.ok(!reconciled.text.includes('blk_c'))

  const tombstone = reconciled.registry.blocks.find((block) => block.id === 'blk_c')
  assert.equal(tombstone.status, 'deleted')
  assert.equal(tombstone.deleted, true)
  const again = reconcileBlockOwnership(data.vaultRoot, data.noteId, { notePath: data.notePath })
  assert.ok(!again.text.includes('blk_c'))
  assert.equal(again.blocks.length, 2)

  assert.throws(() => applyBlockEdit({ ...data, blockId: 'blk_a', owner: 'agent:researcher', content: '不应写入' }),
    (error) => error.code === 'BLOCK_OWNER_MISMATCH')
  const other = applyBlockEdit({ ...data, blockId: 'blk_b', owner: 'agent:writer', content: 'Writer 新摘要' })
  assert.equal(other.block.content, 'Writer 新摘要\n')
  assert.ok(other.text.includes('人类改过的摘要'))
})

test('显式 handoffBlockToAgent 以人类当前版本为新 base 并恢复维护权', (t) => {
  const data = fixture(t)
  save(data, markedBlock('blk_a', 'agent:researcher', '初始摘要'))
  reconcileBlockOwnership(data.vaultRoot, data.noteId, { notePath: data.notePath })
  save(data, fs.readFileSync(data.notePath, 'utf8').replace('初始摘要', '人类修订摘要'))
  reconcileBlockOwnership(data.vaultRoot, data.noteId, { notePath: data.notePath })
  assert.equal(parseBlocks(fs.readFileSync(data.notePath, 'utf8'))[0].owner, 'human')

  const handoff = handoffBlockToAgent(data.vaultRoot, data.noteId, 'blk_a', 'agent:researcher', {
    notePath: data.notePath,
    seq: 30,
  })
  assert.equal(handoff.block.owner, 'agent:researcher')
  assert.equal(handoff.block.content, '人类修订摘要\n')
  assert.equal(handoff.baseHash, hashBlockContent('人类修订摘要\n'))
  assert.equal(handoff.registryBlock.updatedSeq, 30)
  assert.equal(handoff.maintainer, 'agent')

  const edited = applyBlockEdit(data.vaultRoot, data.noteId, 'blk_a', 'agent:researcher', '交还后的 Agent 摘要', {
    notePath: data.notePath,
  })
  assert.equal(edited.block.content, '交还后的 Agent 摘要\n')
  assert.equal(edited.registry.maintainer, 'agent')
})

test('applyBlockEdit 默认记录完整文本 changeset，可由 revertChangeset 安全恢复原笔记', (t) => {
  const data = fixture(t)
  const original = `人类正文不动\n${markedBlock('blk_a', 'agent:researcher', '旧摘要')}`
  save(data, original)

  const edited = applyBlockEdit({
    ...data,
    blockId: 'blk_a',
    owner: 'agent:researcher',
    actor: 'agent:blocks-test',
    content: '新摘要\n第二行',
  })
  assert.equal(edited.written, true)
  assert.ok(edited.changesetId.startsWith('chg_'))
  assert.equal(edited.seq, 1)
  assert.equal(edited.auditError, undefined)

  const changeset = getChangeset(data.vaultRoot, edited.changesetId)
  assert.equal(changeset.status, 'applied')
  assert.equal(changeset.actor, 'agent:blocks-test')
  assert.equal(changeset.seq, edited.seq)
  assert.equal(changeset.noteOps.length, 1)
  const noteOp = changeset.noteOps[0]
  assert.equal(noteOp.op, 'edit_block')
  assert.equal(noteOp.note, data.noteId)
  assert.equal(noteOp.path, data.notePath)
  assert.equal(noteOp.block, 'blk_a')
  assert.equal(noteOp.base, hashBlockContent('旧摘要\n'))
  assert.equal(noteOp.before, original)
  assert.equal(noteOp.after, edited.text)
  assert.equal(noteOp.beforeHash, `sha256:${contentHash(original)}`)
  assert.equal(noteOp.afterHash, `sha256:${contentHash(edited.text)}`)

  const reversal = revertChangeset(data.vaultRoot, edited.changesetId, { write: true })
  assert.equal(reversal.revertOf, edited.changesetId)
  assert.equal(reversal.seq, 2)
  assert.equal(fs.readFileSync(data.notePath, 'utf8'), original)
  assert.equal(getChangeset(data.vaultRoot, edited.changesetId).status, 'reverted')
  assert.equal(readVersionState(data.vaultRoot).seq, 2)
})

test('正文写入后被外部再编辑，撤销拒绝且不覆盖外部内容或原 changeset', (t) => {
  const data = fixture(t)
  const original = markedBlock('blk_a', 'agent:researcher', '旧摘要')
  save(data, original)
  const edited = applyBlockEdit({
    ...data,
    blockId: 'blk_a',
    owner: 'agent:researcher',
    content: 'Agent 新摘要',
  })
  const external = `${edited.text}人类随后增加的内容\n`
  save(data, external)
  const eventsBefore = fs.readFileSync(path.join(data.vaultRoot, '.wiki', 'events.jsonl'), 'utf8')

  assert.throws(
    () => revertChangeset(data.vaultRoot, edited.changesetId, { write: true }),
    (error) => error.code === 'NOTE_DRIFT',
  )
  assert.equal(fs.readFileSync(data.notePath, 'utf8'), external)
  assert.equal(getChangeset(data.vaultRoot, edited.changesetId).status, 'applied')
  assert.equal(fs.readFileSync(path.join(data.vaultRoot, '.wiki', 'events.jsonl'), 'utf8'), eventsBefore)
  assert.equal(readVersionState(data.vaultRoot).seq, 1)
})

test('audit:false、write:false 与无正文变化均不产生 changeset', async (t) => {
  await t.test('audit:false 保留正文写入但关闭审计', (t) => {
    const data = fixture(t)
    save(data, markedBlock('blk_a', 'agent:researcher', '旧摘要'))
    const edited = applyBlockEdit({
      ...data,
      blockId: 'blk_a',
      owner: 'agent:researcher',
      content: '新摘要',
      audit: false,
    })
    assert.equal(edited.written, true)
    assert.equal(edited.changesetId, undefined)
    assert.equal(edited.seq, undefined)
    assert.equal(edited.auditError, undefined)
    assert.deepEqual(listChangesets(data.vaultRoot), [])
    assert.deepEqual(readChangeEvents(data.vaultRoot), [])
  })

  await t.test('write:false 只计算并更新 registry，不审计', (t) => {
    const data = fixture(t)
    const original = markedBlock('blk_a', 'agent:researcher', '旧摘要')
    save(data, original)
    const edited = applyBlockEdit({
      ...data,
      blockId: 'blk_a',
      owner: 'agent:researcher',
      content: '仅预览的新摘要',
      write: false,
    })
    assert.equal(edited.written, false)
    assert.equal(edited.changesetId, undefined)
    assert.equal(fs.readFileSync(data.notePath, 'utf8'), original)
    assert.deepEqual(listChangesets(data.vaultRoot), [])
  })

  await t.test('相同内容没有实际 persist，不审计', (t) => {
    const data = fixture(t)
    const original = markedBlock('blk_a', 'agent:researcher', '相同摘要')
    save(data, original)
    const edited = applyBlockEdit({
      ...data,
      blockId: 'blk_a',
      owner: 'agent:researcher',
      content: '相同摘要',
    })
    assert.equal(edited.written, false)
    assert.equal(edited.changesetId, undefined)
    assert.deepEqual(listChangesets(data.vaultRoot), [])
  })
})

test('审计记录失败不覆盖已写正文和 registry，结果显式返回 auditError', (t) => {
  const data = fixture(t)
  save(data, markedBlock('blk_a', 'agent:researcher', '旧摘要'))
  fs.mkdirSync(path.join(data.vaultRoot, '.wiki'), { recursive: true })
  fs.writeFileSync(path.join(data.vaultRoot, '.wiki', 'state.json'), '{损坏的状态', 'utf8')

  const edited = applyBlockEdit({
    ...data,
    blockId: 'blk_a',
    owner: 'agent:researcher',
    content: '正文仍然成功',
  })
  assert.equal(edited.written, true)
  assert.equal(edited.block.content, '正文仍然成功\n')
  assert.equal(edited.registryBlock.baseHash, hashBlockContent('正文仍然成功\n'))
  assert.match(edited.auditError, /JSON 记录损坏/)
  assert.equal(edited.changesetId, undefined)
  assert.equal(edited.seq, undefined)
  assert.equal(fs.readFileSync(data.notePath, 'utf8'), edited.text)
  assert.equal(parseBlocks(fs.readFileSync(data.notePath, 'utf8'))[0].content, '正文仍然成功\n')
  assert.equal(fs.existsSync(path.join(data.vaultRoot, '.wiki', 'changesets')), false)
})

test('reconcile 与 handoff 只在实际写正文时审计，并共享连续版本时钟', (t) => {
  const data = fixture(t)
  save(data, markedBlock('blk_a', 'agent:researcher', '初始摘要'))

  const unchanged = reconcileBlockOwnership(data.vaultRoot, data.noteId, { notePath: data.notePath })
  assert.equal(unchanged.written, false)
  assert.equal(unchanged.changesetId, undefined)
  assert.deepEqual(listChangesets(data.vaultRoot), [])

  const humanText = fs.readFileSync(data.notePath, 'utf8').replace('初始摘要', '人类修订摘要')
  save(data, humanText)
  const preview = reconcileBlockOwnership(data.vaultRoot, data.noteId, {
    notePath: data.notePath,
    write: false,
  })
  assert.equal(preview.changed, true)
  assert.equal(preview.written, false)
  assert.equal(preview.changesetId, undefined)
  assert.deepEqual(listChangesets(data.vaultRoot), [])

  const reconciled = reconcileBlockOwnership(data.vaultRoot, data.noteId, {
    notePath: data.notePath,
    actor: 'agent:reconcile-test',
  })
  assert.equal(reconciled.written, true)
  assert.equal(reconciled.seq, 1)
  const reconcileChangeset = getChangeset(data.vaultRoot, reconciled.changesetId)
  assert.equal(reconcileChangeset.actor, 'agent:reconcile-test')
  assert.equal(reconcileChangeset.noteOps[0].block, 'blk_a')
  assert.equal(reconcileChangeset.noteOps[0].before, humanText)
  assert.equal(reconcileChangeset.noteOps[0].after, reconciled.text)

  const handoff = handoffBlockToAgent(data.vaultRoot, data.noteId, 'blk_a', 'agent:researcher', {
    notePath: data.notePath,
  })
  assert.equal(handoff.written, true)
  assert.equal(handoff.seq, 2)
  const handoffChangeset = getChangeset(data.vaultRoot, handoff.changesetId)
  assert.equal(handoffChangeset.actor, 'agent:blocks')
  assert.equal(handoffChangeset.noteOps[0].op, 'edit_block')
  assert.equal(handoffChangeset.noteOps[0].before, reconciled.text)
  assert.equal(handoffChangeset.noteOps[0].after, handoff.text)
  assert.deepEqual(listChangesets(data.vaultRoot).map((record) => record.seq), [1, 2])
})
