# 真实库迁移手册（P3）

> 适用：把旧布局库（`raw/sources/`、缺四层骨架）迁移到新四层布局。
> 铁律：**先备份后迁移；复制不移动；不硬删；失败即停；演练通过前不动真实库。**
> 工具：`src/core/migration.js`（plan/apply/verify）、Studio「同步健康 → 旧库迁移」、演练脚本 `scripts/p3-migration-rehearsal.mjs`。

## 0. 什么时候需要迁移

- 库里有 `raw/sources/`（旧证据目录），想统一到内容寻址的 `sources/<hash16>/`；
- 库缺 `notes/`、`sources/`、`wiki/`、`.wiki/` 四层骨架；
- 旧断言缺三层时间字段——**不需要迁移**：读取层自动补默认值，不回写历史。

不需要迁移的情况：新库（v0.4.0+ 建立）四层齐全、证据已在 `sources/`。旧 `raw/sources` 仍可被兼容读取（`findEvidenceSource` 双目录解析），迁移不是强制的。

## 1. 演练（必须先做）

```bash
node scripts/p3-migration-rehearsal.mjs
```

脚本在系统临时目录造一个旧布局副本库（文本源 + 二进制源 + 根目录散文件），跑 plan → dryRun → apply → verify → 幂等重跑全流程，逐项打印 ✔/✘，失败退出码非 0。**不触碰任何真实库。**

预期：13 项全 ✔，末行「演练全部通过」。

## 2. 真实库迁移步骤

1. **关闭摄入**：确认没有正在跑的摄入任务（`wiki_jobs list`），避免迁移与写入竞争。
2. **预览计划**（只读，零写入）：
   - Studio：同步健康 → 旧库迁移 → 「预览迁移计划」；
   - 或代码：`planMigration(vaultRoot)`。
   - 核对：复制步骤数 = 旧源文件数；告警里根目录散文件只报告不移动；`raw/assets` 按 DR-14 忽略。
3. **备份并迁移**：
   - Studio：「备份并迁移」（有确认弹窗）；
   - 或代码：`applyMigration(vaultRoot, plan, { backupDir })`。
   - 备份内容：机器区 `.wiki/`、`wiki/`、`sources/`、`raw/` + `purpose.md`/`schema.md`，复制到 `backupDir/migration-backup-<时间戳>/`。Studio 默认 `backupDir = <库根>/backups/`（Obsidian 只挂 `notes/`，不会显示）。
   - **`notes/` 是人类原件，本工具只读不动，因此不在备份范围，也不会被修改。**
   - 执行内容：补四层骨架（mkdir）；旧源**复制**进 `sources/<内容哈希16>/<原名>`（文本走规范化 contentHash，二进制走字节 sha256）；写 `.wiki/migration-manifest.jsonl`（from→to→hash）；每步 recordChangeset。
4. **核对**：Studio「核对迁移」或 `verifyMigration(vaultRoot)`。通过标准：四层齐全；每个旧源都有内容一致的新副本；原件仍在原位。
5. **重建与体检**：`wiki_index rebuild` → `wiki_lint scan` → `wiki_health`。旧断言证据路径不需要改写：`findEvidenceSource` 会解析旧路径，且 basename 兜底能命中新副本。
6. **观察一个周期**：备份保留至少一个使用周期；确认无回归后再自行清理备份（工具不自动删）。

## 3. 失败与回退

- 任一步失败即停：已完成步骤保留，返回 `{ status:'failed', completed, failed, error, backupDir }`。
- 目标已存在且内容不同：**拒绝覆盖**，报错停下（不静默丢数据）。
- 回退：把 `backupDir/migration-backup-<时间戳>/` 下的机器区目录复制回库根即可（notes 从未被改动）。迁移 changeset 是审计记录，文本撤销通道不覆盖目录级操作——回退靠备份。
- 幂等：重跑 plan 时已迁移且内容一致的源自动跳过；重复 apply 安全。

## 4. 边界与不做的事

- 不移动/删除任何原件；不写 `notes/` 人类正文；不动 `.obsidian/`。
- 不迁移 `raw/assets`（DR-14：旧库该目录为空，新库不再创建）。
- 根目录散文件只告警，由用户自己移入 `notes/` 分类目录。
- 跨 Windows 盘符的外置 notesDir 语义摄入不支持（既有边界，迁移不改变它）。
- 本工具不做「单树移入 Obsidian 库」的大规模目录搬迁（架构 §10.2 A 方案）——那由用户手工完成后再跑本工具补机器区。

## 5. 验收记录

- 单元测试：`src/core/__tests__/migration.test.js`（6 项：plan 只读 / 备份+复制不移动+changeset / dryRun 与缺备份拒绝 / 幂等 / 失败即停 / verify 检出漂移）。
- 演练脚本：13 项检查全过（临时副本，含二进制源与根目录散文件）。