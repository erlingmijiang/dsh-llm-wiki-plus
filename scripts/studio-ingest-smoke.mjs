// Studio 摄入冒烟：用已登记内容哈希让两个测试源安全跳过，验证真实队列启动且不调用模型。
// 用法：node scripts/studio-ingest-smoke.mjs http://127.0.0.1:<port> <轻量测试库>
import fs from 'node:fs'
import path from 'node:path'
import assert from 'node:assert/strict'
import { sourceIdentity } from '../src/core/content-hash.js'
import { ledgerAppend, LEDGER_OPS } from '../src/core/ingest-ledger.js'

const [origin, vault] = process.argv.slice(2)
if (!origin || !vault) throw new Error('必须提供 DSH origin 和轻量测试库')
const base = origin.replace(/\/$/, '')

async function api(action, payload = {}) {
  const response = await fetch(base + '/__dsh-llm-wiki/api-v1', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, payload }),
  })
  const body = await response.json()
  if (!body.ok) throw new Error(`${action}: ${body.error}`)
  return body.result
}

const config = await api('getConfig')
const previousVault = config.activeVault
const token = new URL(config.studioIngestUrl).searchParams.get('token')
const endpoint = base + '/__dsh-llm-wiki/studio-ingest'
const originHeader = new URL(base).origin

async function post(action, payload, extraHeaders = {}) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wiki-studio-token': token, origin: originHeader, ...extraHeaders },
    body: JSON.stringify({ action, payload }),
  })
  return { response, body: await response.json() }
}

const sourceRel = 'sources/incoming/smoke.md'
const noteRel = 'notes/【Agent】智能体/p1-block.md'
for (const [rel, text] of [[sourceRel, '# Studio 摄入冒烟\n'], [noteRel, '# 块协议演练\n\n人类正文\n']]) {
  const full = path.join(vault, ...rel.split('/'))
  fs.mkdirSync(path.dirname(full), { recursive: true })
  fs.writeFileSync(full, text, 'utf8')
  ledgerAppend(vault, LEDGER_OPS.SOURCE_INGESTED, { src: rel, hash: sourceIdentity(text).hash, claims: 0 })
}

try {
  await api('setActiveVault', { path: vault })
  const missingToken = await fetch(endpoint)
  assert.equal(missingToken.status, 403)
  const wrongOrigin = await post('start', { sources: [sourceRel] }, { origin: 'https://example.invalid' })
  assert.equal(wrongOrigin.response.status, 403)
  const invalid = await post('start', { sources: ['../outside.md'] })
  assert.equal(invalid.body.ok, false)
  assert.equal(invalid.body.code, 'INTAKE_SOURCE_INVALID')

  const scan = await fetch(endpoint + '?token=' + encodeURIComponent(token))
  const scanBody = await scan.json()
  assert.equal(scanBody.ok, true)
  assert.ok(scanBody.result.candidates.some((item) => item.path === sourceRel))
  assert.ok(scanBody.result.candidates.some((item) => item.path === noteRel && item.origin === 'notes'))
  assert.ok(scanBody.result.models.length > 0)

  const started = await post('start', { sources: [sourceRel, noteRel] })
  assert.equal(started.body.ok, true)
  const jobId = started.body.result.actionResult.id
  let job = null
  for (let i = 0; i < 40; i++) {
    await new Promise((resolve) => setTimeout(resolve, 250))
    const jobsResponse = await fetch(endpoint + '?view=jobs&token=' + encodeURIComponent(token))
    const jobsBody = await jobsResponse.json()
    job = jobsBody.result.jobs.find((item) => item.id === jobId)
    if (job?.status === 'completed') break
    if (['failed', 'completed_with_errors'].includes(job?.status)) throw new Error(JSON.stringify(job))
  }
  assert.equal(job?.status, 'completed')
  assert.equal(job.skipped, 2)
  assert.equal(job.done, 0)

  console.log(JSON.stringify({
    ok: true,
    jobId,
    status: job.status,
    skipped: job.skipped,
    sources: job.items.map((item) => ({ source: item.source, status: item.status, llmCalls: item.llmCalls })),
    missingTokenStatus: missingToken.status,
    wrongOriginStatus: wrongOrigin.response.status,
    restoredVault: previousVault,
  }, null, 2))
} finally {
  if (previousVault) await api('setActiveVault', { path: previousVault })
}
