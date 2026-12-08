// P3 迁移工具测试：plan 只读 / 备份 / 复制不移动 / 幂等 / dryRun 零写入 / 失败即停 / verify。
// 全部 os.tmpdir() 临时 vault；不写死本机绝对路径。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { planMigration, applyMigration, verifyMigration } from '../migration.js'
import { listChangesets } from '../changesets.js'

function makeOldVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-migration-'))
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-migration-bak-'))
  t.after(() => {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(backupDir, { recursive: true, force: true })
  })
  fs.mkdirSync(path.join(root, 'raw', 'sources'), { recursive: true })
  fs.writeFileSync(path.join(root, 'raw', 'sources', 'a.md'), '# A\n内容甲。\n', 'utf8')
  fs.writeFileSync(path.join(root, 'raw', 'sources', 'b.md'), '# B\n内容乙。\n', 'utf8')
  fs.writeFileSync(path.join(root, 'purpose.md'), '# 目的\n', 'utf8')
  return { root, backupDir }
}

test('plan 只读零写入，产出复制步骤与散文件告警', (t) => {
  const { root } = makeOldVault(t)
  fs.writeFileSync(path.join(root, '草稿.md'), '# 草稿\n', 'utf8')
  const before = fs.readdirSync(root).sort()
  const plan = planMigration(root)
  assert.deepEqual(fs.readdirSync(root).sort(), before, 'plan 不得写盘')
  assert.equal(plan.legacySourceCount, 2)
  assert.ok(plan.backupRequired)
  assert.ok(plan.warnings.some((w) => w.includes('草稿.md')))
})

test('apply：先备份、复制不移动、四层建立、changeset 落盘、verify 通过', (t) => {
  const { root, backupDir } = makeOldVault(t)
  const plan = planMigration(root)
  const r = applyMigration(root, plan, { backupDir })
  assert.equal(r.status, 'applied')
  assert.equal(r.completed.length, plan.steps.length)
  assert.ok(fs.existsSync(r.backupDir), '备份目录存在')
  assert.ok(fs.existsSync(path.join(r.backupDir, 'raw', 'sources', 'a.md')), '旧源已备份')
  assert.ok(fs.existsSync(path.join(root, 'raw', 'sources', 'a.md')), '原件保留（复制不移动）')
  for (const d of ['notes', 'sources', 'wiki', '.wiki']) assert.ok(fs.existsSync(path.join(root, d)))
  assert.ok(listChangesets(root).length >= plan.steps.length, '每步 changeset')
  assert.ok(fs.existsSync(path.join(root, '.wiki', 'migration-manifest.jsonl')))
  const v = verifyMigration(root)
  assert.equal(v.ok, true, v.problems.join('；'))
})

test('dryRun 零写入；缺 backupDir 拒绝执行', (t) => {
  const { root, backupDir } = makeOldVault(t)
  const plan = planMigration(root)
  const dry = applyMigration(root, plan, { dryRun: true })
  assert.equal(dry.status, 'dry-run')
  assert.ok(!fs.existsSync(path.join(root, 'sources')))
  assert.throws(() => applyMigration(root, plan, {}), /backupDir/)
  assert.ok(applyMigration(root, plan, { backupDir }).status === 'applied')
})

test('幂等：二次 plan 无复制步骤，二次 apply 成功且不覆盖', (t) => {
  const { root, backupDir } = makeOldVault(t)
  applyMigration(root, planMigration(root), { backupDir })
  const plan2 = planMigration(root)
  assert.equal(plan2.legacySourceCount, 0)
  const r2 = applyMigration(root, plan2, { backupDir })
  assert.equal(r2.status, 'applied')
  assert.equal(verifyMigration(root).ok, true)
})

test('失败即停：目标内容不一致拒绝覆盖，已完成步骤保留', (t) => {
  const { root, backupDir } = makeOldVault(t)
  const plan = planMigration(root)
  // 预先在第一个目标位置放不同内容，制造冲突
  const first = plan.steps.find((s) => s.op === 'copy_source')
  const target = path.join(root, first.to)
  fs.mkdirSync(path.dirname(target), { recursive: true })
  fs.writeFileSync(target, '# 冲突内容\n', 'utf8')
  const r = applyMigration(root, plan, { backupDir })
  assert.equal(r.status, 'failed')
  assert.ok(r.error.includes('拒绝覆盖') || r.error.includes('不一致'))
  assert.ok(fs.existsSync(r.backupDir))
  // 冲突目标未被覆盖
  assert.equal(fs.readFileSync(target, 'utf8'), '# 冲突内容\n')
})

test('verify 能检出未迁移与内容漂移', (t) => {
  const { root, backupDir } = makeOldVault(t)
  let v = verifyMigration(root)
  assert.equal(v.ok, false, '未迁移应报问题')
  applyMigration(root, planMigration(root), { backupDir })
  assert.equal(verifyMigration(root).ok, true)
  // 篡改新副本 → verify 报内容不一致
  const plan = planMigration(root)
  const copied = fs.readdirSync(path.join(root, 'sources'), { withFileTypes: true })
  const hashDir = copied.find((e) => e.isDirectory())
  const file = fs.readdirSync(path.join(root, 'sources', hashDir.name))[0]
  fs.writeFileSync(path.join(root, 'sources', hashDir.name, file), '# 被篡改\n', 'utf8')
  v = verifyMigration(root)
  assert.equal(v.ok, false)
  assert.ok(v.problems.some((p) => p.includes('不一致') || p.includes('未迁移')))
})