// P3 熵指标测试：比例口径 / 空库安全 / 窗口边界 / 周趋势。
// 全部 os.tmpdir() 临时 vault；不写死本机绝对路径。
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../lib.js'
import { computeEntropy, entropyTrend } from '../entropy.js'

function makeVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-entropy-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const wiki = openVault(root, { autoInit: true })
  return { wiki, root }
}

test('熵快照：stale/重复比例与周变更量口径正确', async (t) => {
  const { wiki, root } = makeVault(t)
  wiki.upsertEntity({ id: 'ent_a', type: 'Concept', canonical: '甲' })
  wiki.upsertEntity({ id: 'ent_b', type: 'Concept', canonical: '乙' })
  wiki.upsertEntity({ id: 'ent_iso', type: 'Concept', canonical: '孤岛' })
  // 归一化重名：upsert 有 canonical 冲突闸门，直接追加模拟旧库遗留重复实体
  fs.appendFileSync(path.join(root, '.wiki', 'entities.jsonl'), JSON.stringify({ id: 'ent_a2', type: 'Concept', canonical: '甲' }) + '\n', 'utf8')
  const base = { ev: [{ src: 'sources/s.md', hash: 'h1' }], conf: 0.8 }
  // 2 条 active：1 条 stale（verify_after 过期）、1 条 fresh
  await wiki.assert({ ...base, s: 'ent_a', p: 'related_to', o: 'ent_b', t: { asserted_at: '2026-05-30T00:00:00.000Z', verify_after: '2020-01-01T00:00:00.000Z' } })
  await wiki.assert({ ...base, s: 'ent_b', p: 'related_to', o: 'ent_a', t: { asserted_at: '2026-05-30T00:00:00.000Z', verify_after: '2099-01-01T00:00:00.000Z' } })
  const e = await computeEntropy(wiki)
  assert.equal(e.counts.activeClaims, 2)
  assert.equal(e.counts.staleClaims, 1)
  assert.equal(e.staleRatio, 0.5)
  assert.equal(e.counts.entities, 4)
  assert.equal(e.counts.duplicateEntities, 2)
  assert.equal(e.counts.duplicateGroups, 1)
  assert.equal(e.duplicateEntityRate, 0.5)
  // 未渲染页面时 pages=0，孤儿页率安全记 0
  assert.equal(e.counts.pages, 0)
  assert.equal(e.orphanPageRate, 0)
  assert.ok(e.weeklyChanges >= 1, '近期断言写入产生 changeset')
})

test('空库：全零不抛', async (t) => {
  const { wiki } = makeVault(t)
  const e = await computeEntropy(wiki)
  assert.equal(e.staleRatio, 0)
  assert.equal(e.duplicateEntityRate, 0)
  assert.equal(e.orphanPageRate, 0)
  assert.equal(e.weeklyChanges, 0)
})

test('窗口边界：窗口外的 changeset 不计入周变更量', async (t) => {
  const { wiki, root } = makeVault(t)
  wiki.upsertEntity({ id: 'ent_a', type: 'Concept', canonical: '甲' })
  await wiki.assert({ s: 'ent_a', p: 'related_to', o: '甲', conf: 0.8, ev: [{ src: 'sources/s.md', hash: 'h1' }], t: { asserted_at: '2026-05-30T00:00:00.000Z' } })
  const inWindow = await computeEntropy(wiki)
  assert.ok(inWindow.weeklyChanges >= 1, '刚产生的 changeset 在 7 天窗口内')
  const outWindow = await computeEntropy(wiki, { now: Date.now() + 30 * 86400000 })
  assert.equal(outWindow.weeklyChanges, 0, '一个月后的窗口不含当前 changeset')
  const trend = await entropyTrend(root, { weeks: 4 })
  assert.equal(trend.weeks.length, 4)
  const total = trend.weeks.reduce((s, w) => s + w.changesets, 0)
  assert.ok(total >= inWindow.weeklyChanges, '趋势总量不小于窗口内数量')
  assert.ok(trend.note.includes('不可重建'), '说明历史熵不可重建')
  assert.ok(trend.current && typeof trend.current.staleRatio === 'number', '趋势附当前快照')
})

test('周趋势桶按时间升序覆盖最近 N 周', async (t) => {
  const { root } = makeVault(t)
  const trend = await entropyTrend(root, { weeks: 3, now: '2026-06-01T00:00:00.000Z' })
  assert.equal(trend.weeks.length, 3)
  assert.ok(Date.parse(trend.weeks[0].from) < Date.parse(trend.weeks[1].from))
  assert.ok(Date.parse(trend.weeks[2].to) <= Date.parse('2026-06-01T00:00:00.000Z'))
})