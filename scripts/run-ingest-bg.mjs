// 后台批量摄入 runner：脱离 DSH 宿主直接调用插件核心管线，
// LLM 走 DSH 已配置的 OpenAI 兼容 provider（默认 company / deepseek/deepseek-flash）。
// 用法：node scripts/run-ingest-bg.mjs --vault <vault> --scope <notes 相对目录>
//        [--provider company] [--model deepseek/deepseek-flash]
//        [--concurrency 1] [--group-size 10] [--shutdown] [--max N]
import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'

import { openVault } from '../src/core/lib.js'
import { listIntakeCandidates } from '../src/core/intake-candidates.js'
import { ingestSource } from '../src/core/ingest-pipeline.js'
import { afterIngest } from '../src/core/hooks.js'
import { profilePromptContext } from '../src/core/profile.js'
import { buildMessages, buildRepairMessages, detectClaimsOutput } from '../src/host/llm-adapter.js'

function arg(name, def) {
  const i = process.argv.indexOf('--' + name)
  if (i < 0) return def
  const v = process.argv[i + 1]
  return v && !v.startsWith('--') ? v : true
}
const vaultRoot = path.resolve(String(arg('vault', process.cwd())))
const scope = String(arg('scope', 'notes'))
if (!scope.startsWith('notes/')) throw new Error('scope 必须是 notes/ 下的相对目录')
const provider = String(arg('provider', 'company'))
const model = String(arg('model', 'deepseek/deepseek-flash'))
const concurrency = Math.max(1, Number(arg('concurrency', 1)) || 1)
const groupSize = Math.max(1, Number(arg('group-size', 10)) || 10)
const maxNotes = Number(arg('max', 0)) || 0
const doShutdown = arg('shutdown', false) === true
const dshHome = process.env.DSH_HOME || 'D:/.dsh'

function readProvider() {
  const patchText = fs.readFileSync(path.join(dshHome, 'profiles', 'desktop', 'cordis.patch.yml'), 'utf8')
  const pm = patchText.match(/apiKeyEnv:\s*COMPANY_API_KEY[\s\S]{0,300}?baseURL:\s*(\S+)/)
  if (!pm) throw new Error('找不到 company provider baseURL')
  const credText = fs.readFileSync(path.join(dshHome, '.credentials.yaml'), 'utf8')
  const km = credText.match(/^\s*COMPANY_API_KEY:\s*(.+)$/m)
  if (!km) throw new Error('找不到 COMPANY_API_KEY')
  let apiKey = km[1].trim()
  if ((apiKey.startsWith('"') && apiKey.endsWith('"')) || (apiKey.startsWith("'") && apiKey.endsWith("'"))) apiKey = apiKey.slice(1, -1)
  return { baseURL: pm[1].replace(/\/+$/, ''), apiKey }
}
const cfg = readProvider()
const logDir = path.join(vaultRoot, '.wiki', 'logs')
fs.mkdirSync(logDir, { recursive: true })
const stamp = new Date().toISOString().replace(/[:.]/g, '-')
const logPath = path.join(logDir, `ingest-bg-${stamp}.log`)
const statePath = path.join(logDir, `ingest-bg-${stamp}.state.json`)
function log(line) {
  const s = `[${new Date().toISOString()}] ${line}`
  try { fs.appendFileSync(logPath, s + '\n', 'utf8') } catch { /* ignore */ }
  console.log(s)
}
let state = {
  startedAt: new Date().toISOString(), vaultRoot, scope, provider, model, concurrency, groupSize,
  total: 0, done: 0, ok: 0, failed: 0, skipped: 0, zeroClaim: 0,
  groups: [], items: [], finished: false, error: null,
  logPath, statePath,
}
function saveState() {
  try { fs.writeFileSync(statePath, JSON.stringify(state, null, 2), 'utf8') } catch { /* ignore */ }
}

function flattenMessages(msgs) {
  return (msgs ?? []).map((m) => {
    let content = m?.content
    if (Array.isArray(content)) content = content.map((p) => (typeof p === 'string' ? p : p?.text ?? '')).join('\n')
    return { role: m?.role ?? 'user', content: String(content ?? '') }
  })
}

async function callChat(messages, maxTokens) {
  const body = { model, messages: flattenMessages(messages), max_tokens: maxTokens, stream: false }
  let lastErr = null
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`${cfg.baseURL}/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${cfg.apiKey}` },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(240000),
      })
      if (!res.ok) {
        const t = await res.text().catch(() => '')
        const err = new Error(`LLM HTTP ${res.status}: ${t.slice(0, 300)}`)
        err.status = res.status
        if ((res.status === 429 || res.status >= 500) && attempt < 3) {
          lastErr = err
          await new Promise((r) => setTimeout(r, 2000 * attempt))
          continue
        }
        throw err
      }
      const j = await res.json()
      const choice = j?.choices?.[0]
      const msg = choice?.message ?? {}
      let text = msg.content
      if (Array.isArray(text)) text = text.map((x) => (typeof x === 'string' ? x : x?.text ?? '')).join('')
      return {
        text: String(text ?? ''),
        reasoningChars: String(msg.reasoning_content ?? msg.reasoning ?? '').length,
        finishReason: choice?.finish_reason ?? '',
        promptTokens: j?.usage?.prompt_tokens ?? 0,
        completionTokens: j?.usage?.completion_tokens ?? 0,
      }
    } catch (err) {
      lastErr = err
      if (attempt >= 3 || (err?.status && err.status < 500 && err.status !== 429)) throw err
      await new Promise((r) => setTimeout(r, 1500 * attempt))
    }
  }
  throw lastErr ?? new Error('LLM 调用失败')
}

function firstConsolidateObj(text) {
  const cleaned = String(text ?? '').replace(/```[a-zA-Z]*\r?\n?/g, '\n').replace(/```/g, '\n')
  // 按花括号配平找 JSON 对象
  for (let start = cleaned.indexOf('{'); start >= 0; start = cleaned.indexOf('{', start + 1)) {
    let depth = 0, inStr = false, esc = false
    for (let i = start; i < cleaned.length; i++) {
      const ch = cleaned[i]
      if (inStr) {
        if (esc) esc = false
        else if (ch === '\\') esc = true
        else if (ch === '"') inStr = false
        continue
      }
      if (ch === '"') { inStr = true; continue }
      if (ch === '{') depth++
      else if (ch === '}') {
        depth--
        if (depth === 0) {
          try {
            const obj = JSON.parse(cleaned.slice(start, i + 1))
            if (obj && Array.isArray(obj.claims)) return obj
          } catch { /* try next */ }
          break
        }
      }
    }
  }
  return null
}

function makeLlm(profileContext) {
  return async function llm({ phase, source, chunk, outline, priorClaims, classes }) {
    const profile = profileContext
    if (phase === 'outline') {
      const r = await callChat(buildMessages({ phase, source, profile }), 2048)
      return { outline: r.text.trim(), promptTokens: r.promptTokens, completionTokens: r.completionTokens }
    }
    if (phase === 'consolidate') {
      const r = await callChat(buildMessages({ phase, source, priorClaims, outline, profile }), 8192)
      const parsed = firstConsolidateObj(r.text)
      return {
        claims: parsed?.claims ?? [], digest: String(parsed?.digest ?? ''), raw: r.text,
        promptTokens: r.promptTokens, completionTokens: r.completionTokens,
        diagnostics: { finishReason: r.finishReason, attempts: 1 },
      }
    }
    // extract
    let r = await callChat(buildMessages({ phase, source, chunk, outline, priorClaims, classes, profile }), 8192)
    let det = detectClaimsOutput(r.text, source)
    let attempts = 1
    if (det.claims.length === 0 && !det.declaredEmpty && r.text.trim()) {
      try {
        const rep = await callChat(buildRepairMessages({ source, chunk, previous: r.text, profile }), 8192)
        const d2 = detectClaimsOutput(rep.text, source)
        attempts++
        if (d2.claims.length > 0 || d2.declaredEmpty) {
          r = { ...rep, promptTokens: r.promptTokens + rep.promptTokens, completionTokens: r.completionTokens + rep.completionTokens }
          det = d2
        }
      } catch { /* 修复失败则保留首轮结果 */ }
    }
    return {
      claims: det.claims, raw: r.text,
      promptTokens: r.promptTokens, completionTokens: r.completionTokens,
      seenTypes: null,
      diagnostics: { finishReason: r.finishReason, textChars: r.text.length, reasoningChars: r.reasoningChars, attempts, outputKind: det.kind, declaredEmpty: det.declaredEmpty },
    }
  }
}

async function main() {
  const vault = openVault(vaultRoot)
  const listed = listIntakeCandidates(vaultRoot)
  const ignored = new Set()
  try {
    const p = path.join(vaultRoot, '.wiki', 'ingest-ignore.json')
    if (fs.existsSync(p)) for (const row of JSON.parse(fs.readFileSync(p, 'utf8'))) ignored.add(row.path)
  } catch { /* ignore */ }
  const attempted = new Set()
  let ordinal = 0
  let fatal = null
  function ensureGroup(gi) {
    while (state.groups.length <= gi) {
      state.groups.push({ index: state.groups.length + 1, total: 0, ok: 0, failed: 0, skipped: 0, zeroClaim: 0, claims: 0, complete: false })
    }
  }
  function hasUncachedMaterials() {
    const root = path.join(vaultRoot, ...scope.split('/'))
    let pending = 0
    const walk = (dir) => {
      let ents = []
      try { ents = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const ent of ents) {
        if (ent.isDirectory()) {
          if (ent.name !== 'temp' && !ent.name.startsWith('.')) walk(path.join(dir, ent.name))
          continue
        }
        const low = ent.name.toLowerCase()
        if (!(low.endsWith('.pdf') || low.endsWith('.epub') || low.endsWith('.scroll.html'))) continue
        const stem = low.endsWith('.scroll.html') ? ent.name.slice(0, -'.scroll.html'.length) : ent.name.replace(/\.[^.]+$/, '')
        const md = path.join(dir, 'temp', ent.name, stem + '.md')
        if (!fs.existsSync(md) || fs.statSync(md).size === 0) pending++
      }
    }
    walk(root)
    return pending
  }
  async function processOne(source, seq) {
    const gi = Math.floor(seq / groupSize)
    ensureGroup(gi)
    const group = state.groups[gi]
    group.total++
    const t0 = Date.now()
    const rec = { source, index: seq, status: 'failed', claims: 0, error: null }
    try {
      const wiki = openVault(vaultRoot)
      const llm = makeLlm(profilePromptContext(vaultRoot))
      const result = await ingestSource(wiki, source, {
        llm,
        resume: true,
        provider,
        model,
        onProgress: () => {},
      })
      rec.claims = result.claims ?? 0
      rec.llmCalls = result.llmCalls ?? 0
      rec.parsed = result.parsed ?? 0
      rec.writeErrors = (result.writeErrors ?? []).length
      rec.warning = result.zeroClaimWarning ?? null
      rec.status = result.status === 'skipped' ? 'skipped' : (rec.claims > 0 ? 'ok' : 'zero')
      if (rec.status === 'skipped') { state.skipped++; group.skipped++ }
      else if (rec.status === 'ok') { state.ok++; group.ok++ }
      else { state.zeroClaim++; group.zeroClaim++ }
      group.claims += rec.claims
    } catch (err) {
      state.failed++
      group.failed++
      rec.status = 'failed'
      rec.error = String(err?.message ?? err).slice(0, 500)
    }
    rec.sec = Math.round((Date.now() - t0) / 100) / 10
    state.done++
    state.items.push(rec)
    if (group.total >= groupSize) {
      group.complete = true
      log(`GROUP ${group.index} ok=${group.ok} zero=${group.zeroClaim} failed=${group.failed} skipped=${group.skipped} claims=${group.claims}`)
    }
    log(`ITEM ${state.done}/${state.total} ${rec.status} ${rec.claims}claims ${rec.sec}s ${path.basename(source)}${rec.error ? ' | ' + rec.error : ''}`)
    saveState()
  }

  log(`START provider=${provider} model=${model} concurrency=${concurrency} scope=${scope}`)
  let waitRounds = 0
  for (let round = 0; round < 500; round++) {
    const listedNow = listIntakeCandidates(vaultRoot)
    const candidates = (listedNow.candidates ?? [])
      .filter((c) => c.origin === 'notes' && c.path.startsWith(scope) && !c.processed && !ignored.has(c.path) && !attempted.has(c.path))
      .sort((a, b) => a.path.localeCompare(b.path))
      .slice(0, maxNotes > 0 ? maxNotes : undefined)
    if (!candidates.length) {
      if (waitRounds < 60 && hasUncachedMaterials()) {
        waitRounds++
        if (waitRounds === 1) log('WAIT 仍有材料未生成缓存，等待转换完成...')
        await new Promise((r) => setTimeout(r, 15000))
        continue
      }
      break
    }
    waitRounds = 0
    for (const c of candidates) attempted.add(c.path)
    state.total += candidates.length
    saveState()
    log(`ROUND ${round + 1} candidates=${candidates.length} total=${state.total}`)
    let cursor = 0
    async function worker() {
      while (true) {
        const idx = cursor++
        if (idx >= candidates.length) return
        const seq = ordinal++
        try { await processOne(candidates[idx].path, seq) }
        catch (err) { fatal = err; return }
      }
    }
    await Promise.all(Array.from({ length: concurrency }, () => worker()))
    if (fatal) break
    if (maxNotes > 0) break
    await new Promise((r) => setTimeout(r, 1500))
  }
  if (fatal) {
    state.error = String(fatal?.message ?? fatal)
    log('FATAL ' + state.error)
    saveState()
    return
  }
  log(`INGEST_DONE ok=${state.ok} zero=${state.zeroClaim} failed=${state.failed} skipped=${state.skipped}`)
  try {
    const wiki = openVault(vaultRoot)
    const r = await afterIngest(wiki, { status: 'ok' })
    log('AFTER_INGEST ' + JSON.stringify(r?.summary ?? r))
  } catch (err) {
    log('AFTER_INGEST_ERROR ' + String(err?.message ?? err))
  }
  state.finished = true
  saveState()
  if (doShutdown) {
    log('SHUTDOWN scheduling 300s')
    spawnSync('shutdown', ['-s', '-f', '-t', '300'], { stdio: 'ignore', shell: false })
  }
}

main().catch((err) => {
  state.error = String(err?.stack ?? err)
  try { log('CRASH ' + state.error) } catch { /* ignore */ }
  saveState()
  process.exitCode = 1
})
