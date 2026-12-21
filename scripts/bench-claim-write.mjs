#!/usr/bin/env node
// 合成写入基准：验证热态写入不再随历史断言数线性膨胀。
// 用法：node scripts/bench-claim-write.mjs [sizes...]（默认 1000 5000）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openVault } from '../src/core/lib.js'

const sizes = process.argv.slice(2).map((x) => Number(x)).filter((n) => Number.isFinite(n) && n > 0)
const targets = sizes.length ? sizes : [1000, 5000]
const ev = [{ src: 'sources/bench.md', hash: 'bench000000000000' }]

for (const target of targets) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), `wiki-bench-${target}-`))
  try {
    const wiki = openVault(root, { autoInit: true })
    wiki.upsertEntity({ id: 'ent_a', canonical: '基准甲', type: 'Concept' })
    wiki.upsertEntity({ id: 'ent_b', canonical: '基准乙', type: 'Concept' })
    const mk = (i) => ({
      s: 'ent_a', p: 'related_to', o: 'ent_b', q: { n: i }, conf: 0.8, ev,
      t: { asserted_at: new Date(Date.now() + i).toISOString() },
    })
    const seedStarted = Date.now()
    const batchSize = 250
    for (let i = 0; i < target; i += batchSize) {
      const count = Math.min(batchSize, target - i)
      const batch = Array.from({ length: count }, (_, k) => mk(i + k))
      const res = await wiki.assertMany(batch, { audit: false })
      if (res.errors.length) throw new Error(`seed failed: ${res.errors[0].error.message}`)
    }
    const seedMs = Date.now() - seedStarted
    // 热态：库已加载，写入 100 条新断言（批次审计一次，模拟一次摄入落库）。
    const writeCount = 100
    const writeBatch = Array.from({ length: writeCount }, (_, k) => mk(target + 100000 + k))
    const writeStarted = Date.now()
    const result = await wiki.assertMany(writeBatch, { audit: true })
    const writeMs = Date.now() - writeStarted
    if (result.errors.length) throw new Error(`write failed: ${result.errors[0].error.message}`)
    console.log(JSON.stringify({
      claims: target,
      seedMs,
      writeCount,
      writeMs,
      msPerClaim: Number((writeMs / writeCount).toFixed(2)),
      changeset: result.changeset?.id ?? null,
    }))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
}
