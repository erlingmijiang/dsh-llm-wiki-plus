// P3 迁移轻量副本演练：在 os.tmpdir() 造旧布局副本库，跑 plan→apply→verify 全流程。
// 不触碰任何真实库；失败退出码非 0。用法：node scripts/p3-migration-rehearsal.mjs
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { planMigration, applyMigration, verifyMigration } from '../src/core/migration.js'

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-migration-rehearsal-'))
const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-migration-backup-'))
let failed = false
const check = (label, ok, detail = '') => {
  console.log(`${ok ? '✔' : '✘'} ${label}${detail ? ' — ' + detail : ''}`)
  if (!ok) failed = true
}

try {
  // 造旧布局：raw/sources 两个文本源 + 一个二进制 + 根目录散文件 + purpose.md
  fs.mkdirSync(path.join(root, 'raw', 'sources'), { recursive: true })
  fs.writeFileSync(path.join(root, 'raw', 'sources', 'a.md'), '# 旧源A\nBM25 是一种检索打分函数。\n', 'utf8')
  fs.writeFileSync(path.join(root, 'raw', 'sources', 'b.md'), '# 旧源B\nTransformer 使用自注意力。\n', 'utf8')
  fs.writeFileSync(path.join(root, 'raw', 'sources', 'img.bin'), Buffer.from([0, 1, 2, 255]))
  fs.writeFileSync(path.join(root, 'purpose.md'), '# 研究问题\n演练库。\n', 'utf8')
  fs.writeFileSync(path.join(root, '散文件.md'), '# 根目录草稿\n不应被移动。\n', 'utf8')

  const plan = planMigration(root)
  check('plan 产出复制步骤', plan.steps.filter((s) => s.op === 'copy_source').length === 3, `${plan.legacySourceCount} 个旧源`)
  check('plan 报告根目录散文件', plan.warnings.some((w) => w.includes('散文件.md')))
  check('plan 只读：raw 原件仍在', fs.existsSync(path.join(root, 'raw', 'sources', 'a.md')))

  const dry = applyMigration(root, plan, { dryRun: true })
  check('dryRun 零写入', dry.status === 'dry-run' && !fs.existsSync(path.join(root, 'sources')))

  const result = applyMigration(root, plan, { backupDir })
  check('apply 成功', result.status === 'applied', `${result.completed.length} 步`)
  check('备份存在（.wiki 机器区）', fs.existsSync(path.join(result.backupDir, '.wiki')) || fs.existsSync(result.backupDir))
  check('四层骨架建立', ['notes', 'sources', 'wiki', '.wiki'].every((d) => fs.existsSync(path.join(root, d))))
  check('复制不移动：旧源仍在原位', fs.existsSync(path.join(root, 'raw', 'sources', 'a.md')))
  check('根目录散文件未被移动', fs.existsSync(path.join(root, '散文件.md')))

  const verify = verifyMigration(root)
  check('verify 通过', verify.ok, verify.problems.join('；'))

  // 幂等：重跑 plan 应无复制步骤，apply 零失败
  const plan2 = planMigration(root)
  check('幂等：二次 plan 无复制步骤', plan2.legacySourceCount === 0)
  const again = applyMigration(root, plan2, { backupDir })
  check('幂等：二次 apply 成功', again.status === 'applied')

  // 迁移清单存在
  check('迁移清单落盘', fs.existsSync(path.join(root, '.wiki', 'migration-manifest.jsonl')))
} catch (error) {
  console.error('演练异常：', error.message)
  failed = true
} finally {
  fs.rmSync(root, { recursive: true, force: true })
  fs.rmSync(backupDir, { recursive: true, force: true })
}
console.log(failed ? '演练失败' : '演练全部通过')
process.exit(failed ? 1 : 0)