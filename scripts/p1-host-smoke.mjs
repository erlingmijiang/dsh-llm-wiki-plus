// 对正在运行的 DSH Host 做 P1 冒烟：临时切到轻量库，结束后恢复原 activeVault。
// 用法：node scripts/p1-host-smoke.mjs http://127.0.0.1:<port> <轻量测试库>
import assert from 'node:assert/strict'

const [origin, rehearsalVault] = process.argv.slice(2)
if (!origin || !rehearsalVault) throw new Error('必须提供 DSH origin 和轻量测试库路径')
const api = async (action, payload = {}) => {
  const response = await fetch(origin.replace(/\/$/, '') + '/__dsh-llm-wiki/api-v1', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ action, payload }),
  })
  const body = await response.json()
  if (!body.ok) throw new Error(`${action}: ${body.error}`)
  return body.result
}

const previous = (await api('getConfig')).activeVault
let restored = false
try {
  await api('setActiveVault', { path: rehearsalVault })
  const before = await api('getStudioSummary')
  const scanned = await api('scanNotes')
  assert.ok(scanned.notes.index.total > 0)
  assert.equal(scanned.notes.rootFiles.length, 4)
  assert.ok(scanned.notes.unmatched.includes('Foo'))
  assert.equal(scanned.notes.counts.literature, 1)
  assert.equal(scanned.notes.counts.reflection, 1)

  const config = await api('getConfig')
  const studioResponse = await fetch(config.studioUrl, { cache: 'no-store' })
  const studioHtml = await studioResponse.text()
  assert.equal(studioResponse.status, 200)
  assert.ok(studioHtml.includes('笔记与分类') && studioHtml.includes('同步健康'))

  const dataUrl = config.studioUrl.replace('/studio?', '/studio-data?')
  const dataResponse = await fetch(dataUrl, { cache: 'no-store' })
  const dataBody = await dataResponse.json()
  assert.equal(dataResponse.status, 200)
  assert.equal(dataBody.ok, true)
  assert.equal(dataBody.result.notes.index.total, scanned.notes.index.total)
  const denied = await fetch(origin.replace(/\/$/, '') + '/__dsh-llm-wiki/studio-data', { cache: 'no-store' })
  assert.equal(denied.status, 403)

  console.log(JSON.stringify({
    ok: true,
    origin,
    rehearsalVault,
    before: { legacy: before.legacy, indexed: before.notes.index.total },
    after: {
      index: scanned.notes.index,
      counts: scanned.notes.counts,
      rootFiles: scanned.notes.rootFiles.length,
      unmatched: scanned.notes.unmatched,
    },
    studioHtmlStatus: studioResponse.status,
    studioDataStatus: dataResponse.status,
    missingTokenStatus: denied.status,
    restoredVault: previous,
  }, null, 2))
} finally {
  if (previous) {
    await api('setActiveVault', { path: previous })
    restored = true
  }
  if (!restored) console.error('警告：activeVault 尚未恢复，请手工检查')
}
