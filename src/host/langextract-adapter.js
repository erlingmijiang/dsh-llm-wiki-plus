// 可选 LangExtract 对齐器：Node 负责调用方契约，Python 只负责 quote 对齐。
// 不接入默认流程；调用方捕获错误后应回退到现有 Node evidence-alignment。

import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const WORKER_PATH = fileURLToPath(new URL('./langextract-worker.py', import.meta.url))
const WORKER_CWD = dirname(WORKER_PATH)
const DEFAULT_TIMEOUT_MS = 15_000
const MAX_TIMEOUT_MS = 120_000
const MAX_STDOUT_BYTES = 8 * 1024 * 1024
const MAX_STDERR_BYTES = 64 * 1024
const ACTIVE_STATUSES = new Set(['exact', 'fuzzy'])

function clampRange(textLength, range) {
  if (!Number.isInteger(range?.start) || !Number.isInteger(range?.end)) return { start: 0, end: 0 }
  const start = Math.max(0, Math.min(textLength, range.start))
  const end = Math.max(0, Math.min(textLength, range.end))
  return end > start ? { start, end } : { start: 0, end: 0 }
}

// 与现有 evidence-alignment.js 一致：指定了无效 chunk id 时退回全文；
// 一旦找到 chunk，则严格限制在它的全局 UTF-16 范围内。
function claimRanges(claim, textLength, chunks) {
  const ids = Array.isArray(claim?._chunks) && claim._chunks.length
    ? claim._chunks
    : (claim?._chunk !== undefined ? [claim._chunk] : [])
  const ranges = ids
    .map((id) => chunks.find((chunk) => chunk.index === id))
    .filter(Boolean)
    .map((chunk) => clampRange(textLength, chunk))
  return ranges.length ? ranges : [{ start: 0, end: textLength }]
}

function buildOffsetMaps(text) {
  const utf16ToCodePoint = new Array(text.length + 1)
  const codePointToUtf16 = [0]
  let codePoint = 0
  for (let index = 0; index < text.length;) {
    const width = String.fromCodePoint(text.codePointAt(index)).length
    utf16ToCodePoint[index] = codePoint
    if (width === 2) utf16ToCodePoint[index + 1] = null
    index += width
    codePoint += 1
    utf16ToCodePoint[index] = codePoint
    codePointToUtf16[codePoint] = index
  }
  return { utf16ToCodePoint, codePointToUtf16 }
}

function codePointOffset(offsetMaps, utf16Offset) {
  const mapped = offsetMaps.utf16ToCodePoint[utf16Offset]
  if (!Number.isInteger(mapped)) throw new RangeError(`UTF-16 offset ${utf16Offset} splits a surrogate pair`)
  return mapped
}

function utf16Range(offsetMaps, start, end) {
  if (!Number.isInteger(start) || !Number.isInteger(end)
    || start < 0 || end <= start || end >= offsetMaps.codePointToUtf16.length) {
    throw new Error(`Invalid Python codepoint range: ${start}-${end}`)
  }
  return { start: offsetMaps.codePointToUtf16[start], end: offsetMaps.codePointToUtf16[end] }
}

function readCollected(reader) {
  return reader?.readFrom ? reader.readFrom(0) : { text: '', lossy: false }
}

async function resolvePython(ctx, env, signal) {
  const configured = String(process.env.DSH_LLM_WIKI_PYTHON ?? '').trim()
  if (configured) return ctx.subprocess.resolveExecutable(configured, env, signal)
  const commands = process.platform === 'win32' ? ['python', 'python3'] : ['python3', 'python']
  let lastError
  for (const command of commands) {
    try {
      return await ctx.subprocess.resolveExecutable(command, env, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      lastError = error
    }
  }
  throw new Error(`Python executable not found (tried ${commands.join(', ')})`, { cause: lastError })
}

function resultKey(claimIndex, evidenceIndex) {
  return `${claimIndex}:${evidenceIndex}`
}

function clearAlignmentFields(evidence) {
  const next = { ...evidence }
  for (const key of [
    'alignment', 'alignment_reason', 'alignment_candidates', 'alignment_score',
    'char_start', 'char_end', 'char_loc',
  ]) delete next[key]
  return next
}

function applyResult(evidence, result, sourceText, offsetMaps) {
  const next = clearAlignmentFields(evidence)
  next.alignment = result.status
  if (result.reason) next.alignment_reason = result.reason
  if (Array.isArray(result.candidates) && result.candidates.length) {
    next.alignment_candidates = result.candidates.slice(0, 5).map((candidate) => (
      utf16Range(offsetMaps, candidate.start, candidate.end)
    ))
  }
  if (!ACTIVE_STATUSES.has(result.status)) return next

  const range = utf16Range(offsetMaps, result.start, result.end)
  if (result.status === 'exact' && sourceText.slice(range.start, range.end) !== evidence.quote) {
    throw new Error('Worker returned an exact range that does not match the quote')
  }
  next.char_start = range.start
  next.char_end = range.end
  next.char_loc = `char:${range.start}-${range.end}`
  return next
}

function finishClaims(claims, resultMap, sourceText, offsetMaps) {
  return claims.map((claim, claimIndex) => {
    let fuzzy = 0
    let failed = 0
    let ambiguous = 0
    const inputEvidence = Array.isArray(claim?.ev) ? claim.ev : []
    const ev = inputEvidence.map((evidence, evidenceIndex) => {
      if (typeof evidence?.quote !== 'string' || !evidence.quote.trim()) return { ...evidence }
      const result = resultMap.get(resultKey(claimIndex, evidenceIndex))
      if (!result) throw new Error(`Worker omitted evidence ${claimIndex}:${evidenceIndex}`)
      const next = applyResult(evidence, result, sourceText, offsetMaps)
      if (next.alignment === 'fuzzy') fuzzy += 1
      if (next.alignment === 'failed') failed += 1
      if (next.alignment === 'ambiguous') ambiguous += 1
      return next
    })
    return {
      ...claim,
      ...(fuzzy ? { conf: Math.min(claim.conf ?? 0.7, 0.6) } : {}),
      ev,
      grounding: {
        total: ev.length,
        exact: ev.filter((item) => item.alignment === 'exact' || item.alignment === 'normalized_exact').length,
        fuzzy,
        failed,
        ambiguous,
      },
    }
  })
}

/**
 * 用可选 Python LangExtract worker 批量对齐断言引文。
 * 返回新 claims，不修改输入；任何进程、超时、协议或输出错误都会抛出，
 * 由调用方决定回退到现有 Node 对齐器。quote_hash 可由主线程按现有逻辑补齐。
 */
export async function alignWithLangExtract(ctx, { text, claims, chunks = [], timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!ctx?.subprocess) throw new Error('ctx.subprocess 不可用：请在 inject 里声明 subprocess')
  const sourceText = String(text ?? '')
  if (!Array.isArray(claims)) throw new TypeError('claims must be an array')
  if (!Array.isArray(chunks)) throw new TypeError('chunks must be an array')
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) {
    throw new RangeError(`timeoutMs must be an integer in [1, ${MAX_TIMEOUT_MS}]`)
  }

  const offsetMaps = buildOffsetMaps(sourceText)
  const items = []
  for (let claimIndex = 0; claimIndex < claims.length; claimIndex += 1) {
    const claim = claims[claimIndex]
    const evidenceList = Array.isArray(claim?.ev) ? claim.ev : []
    for (let evidenceIndex = 0; evidenceIndex < evidenceList.length; evidenceIndex += 1) {
      const quote = evidenceList[evidenceIndex]?.quote
      if (typeof quote !== 'string' || !quote.trim()) continue
      const rangesUtf16 = claimRanges(claim, sourceText.length, chunks)
      const ranges = rangesUtf16.map((range) => ({
        start: codePointOffset(offsetMaps, range.start),
        end: codePointOffset(offsetMaps, range.end),
      }))
      items.push({ claim_index: claimIndex, evidence_index: evidenceIndex, quote, ranges })
    }
  }
  if (!items.length) return finishClaims(claims, new Map(), sourceText, offsetMaps)

  const env = { PYTHONUTF8: '1', PYTHONDONTWRITEBYTECODE: '1' }
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`LangExtract worker timed out after ${timeoutMs} ms`))
  }, timeoutMs)
  timer.unref?.()
  let handle
  try {
    const executable = await resolvePython(ctx, env, controller.signal)
    handle = ctx.subprocess.spawn({
      argv: [executable, WORKER_PATH],
      cwd: WORKER_CWD,
      stdio: {
        stdin: { data: JSON.stringify({ text: sourceText, items }) },
        stdout: { maxBytes: MAX_STDOUT_BYTES },
        stderr: { maxBytes: MAX_STDERR_BYTES },
      },
      env,
      graceMs: Math.min(2_000, timeoutMs),
      signal: controller.signal,
    })
    const outcome = await handle.done
    await handle.waitForExit()
    const stdout = readCollected(handle.collected.stdout)
    const stderr = readCollected(handle.collected.stderr)
    if (outcome.exitCode !== 0 || outcome.signal) {
      throw new Error(`Worker exited with code ${outcome.exitCode}, signal ${outcome.signal ?? 'none'}: ${stderr.text.trim().slice(0, 4_000)}`)
    }
    if (stdout.lossy) throw new Error(`Worker stdout exceeded ${MAX_STDOUT_BYTES} bytes`)

    let payload
    try { payload = JSON.parse(stdout.text) } catch (error) {
      throw new Error('Worker returned invalid JSON', { cause: error })
    }
    if (!payload || !Array.isArray(payload.results) || payload.results.length !== items.length) {
      throw new Error('Worker returned an invalid result list')
    }

    const resultMap = new Map()
    const expected = new Set(items.map((item) => resultKey(item.claim_index, item.evidence_index)))
    for (const result of payload.results) {
      if (!result || !Number.isInteger(result.claim_index) || !Number.isInteger(result.evidence_index)
        || !['exact', 'fuzzy', 'ambiguous', 'failed'].includes(result.status)) {
        throw new Error('Worker returned a malformed result')
      }
      const key = resultKey(result.claim_index, result.evidence_index)
      if (!expected.has(key) || resultMap.has(key)) throw new Error(`Worker returned an unexpected or duplicate result ${key}`)
      resultMap.set(key, result)
    }
    return finishClaims(claims, resultMap, sourceText, offsetMaps)
  } catch (error) {
    try { handle?.terminate() } catch { /* 保留原始错误 */ }
    if (timedOut) throw new Error(`LangExtract worker timed out after ${timeoutMs} ms`, { cause: error })
    throw new Error(`LangExtract worker failed: ${error?.message ?? String(error)}`, { cause: error })
  } finally {
    clearTimeout(timer)
  }
}
