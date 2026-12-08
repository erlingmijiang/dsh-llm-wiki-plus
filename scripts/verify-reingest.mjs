// 验证 bug2 修复：重跑一个此前 0 条断言被跳过的源，确认现在真正调用模型并写入。
import fs from 'node:fs'
import path from 'node:path'

const origin = process.argv[2] || 'http://127.0.0.1:59547'
const vault = process.argv[3] || 'D:/桌面/test111'
const source = process.argv[4] || 'notes/【大模型】与模型微调/“通用数据集”构建的不可行性分析.md'
const provider = process.argv[5] || undefined
const model = process.argv[6] || undefined
const base = origin.replace(/\/$/, '')

async function api(action, payload = {}) {
  const r = await fetch(base + '/__dsh-llm-wiki/api-v1', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, payload }) })
  const b = await r.json()
  if (!b.ok) throw new Error(b.error)
  return b.result
}
const cfg = await api('getConfig')
const token = new URL(cfg.studioIngestUrl).searchParams.get('token')
const endpoint = base + '/__dsh-llm-wiki/studio-ingest'

const started = await fetch(endpoint, {
  method: 'POST',
  headers: { 'content-type': 'application/json', 'x-wiki-studio-token': token, origin: new URL(base).origin },
  body: JSON.stringify({ action: 'start', payload: { sources: [source], provider, model } }),
}).then((r) => r.json())
if (!started.ok) throw new Error(started.error)
const jobId = started.result.actionResult.id

let job = null
for (let i = 0; i < 240; i++) {
  await new Promise((r) => setTimeout(r, 500))
  const jb = await fetch(endpoint + '?view=jobs&token=' + encodeURIComponent(token)).then((r) => r.json())
  job = jb.result.jobs.find((j) => j.id === jobId)
  if (job && ['completed', 'completed_with_errors', 'failed', 'cancelled'].includes(job.status)) break
}
const item = job?.items?.[0]
const claimsFiles = []
const walk = (d) => { if (!fs.existsSync(d)) return; for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name.endsWith('.jsonl')) claimsFiles.push(f) } }
walk(path.join(vault, '.wiki', 'claims'))
const entityPages = fs.existsSync(path.join(vault, 'wiki', 'entities')) ? fs.readdirSync(path.join(vault, 'wiki', 'entities')) : []
console.log(JSON.stringify({
  jobId, jobStatus: job?.status,
  item: item && { status: item.status, claims: item.claims, parsed: item.parsed, writeErrors: item.writeErrors, llmCalls: item.llmCalls, warning: item.warning, phase: item.phase },
  claimShardFiles: claimsFiles.length,
  entityPages: entityPages.length,
}, null, 2))
