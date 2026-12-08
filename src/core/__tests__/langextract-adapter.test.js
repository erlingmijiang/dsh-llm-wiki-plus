import test from 'node:test'
import assert from 'node:assert/strict'
import { alignWithLangExtract } from '../../host/langextract-adapter.js'

function fakeContext(responder) {
  const calls = { resolve: [], spawn: [], wait: 0, terminate: 0 }
  const ctx = {
    subprocess: {
      async resolveExecutable(command, env, signal) {
        calls.resolve.push({ command, env, signal })
        return `/fake/${command}`
      },
      spawn(spec) {
        calls.spawn.push(spec)
        let response = { stdout: '', stderr: '', exitCode: 0, signal: null }
        const done = (async () => {
          response = await responder(JSON.parse(spec.stdio.stdin.data), spec)
          return { exitCode: response.exitCode ?? 0, signal: response.signal ?? null }
        })()
        const reader = (stream) => ({
          readFrom() {
            const text = response[stream] ?? ''
            return {
              text,
              nextOffset: Buffer.byteLength(text),
              lossy: response[`${stream}Lossy`] === true,
            }
          },
        })
        return {
          done,
          collected: { stdout: reader('stdout'), stderr: reader('stderr') },
          async waitForExit() { calls.wait += 1; return true },
          terminate() { calls.terminate += 1 },
        }
      },
    },
  }
  return { ctx, calls }
}

function cpRange(text, start, end) {
  return {
    start: Array.from(text.slice(0, start)).length,
    end: Array.from(text.slice(0, end)).length,
  }
}

function locatedResult(item, text, sourceQuote, status = 'exact') {
  const start = text.indexOf(sourceQuote)
  const range = cpRange(text, start, start + sourceQuote.length)
  return {
    claim_index: item.claim_index,
    evidence_index: item.evidence_index,
    status,
    ...range,
  }
}

test('LangExtract 适配：按 chunk 对齐，UTF-16 全局偏移、重复和字段契约', async () => {
  const prefix = '🧪# 标题\n'
  const method = '- 方法：分层渐进抽取。\n'
  const repeatedA = '重复。\n'
  const repeatedB = '重复。'
  const text = prefix + method + repeatedA + repeatedB
  const chunks = [
    { index: 7, start: 0, end: prefix.length + method.length },
    { index: 8, start: prefix.length + method.length, end: prefix.length + method.length + repeatedA.length },
    { index: 9, start: prefix.length + method.length + repeatedA.length, end: text.length },
  ]
  const claims = [
    {
      s: '不发送的主体', p: 'uses', o: '不发送的对象', conf: 0.95, _chunk: 7,
      ev: [
        { src: 'synthetic.md', loc: 'chunk:7', quote: '分层渐进抽取' },
        { src: 'synthetic.md', loc: 'chunk:7', quote: '分层渐进式抽取' },
        { src: 'synthetic.md', loc: 'chunk:7', quote: '量子打印机' },
      ],
    },
    {
      s: '重复', _chunks: [8, 9],
      ev: [{ src: 'synthetic.md', loc: 'chunk:8', quote: '重复。' }],
    },
  ]

  const { ctx, calls } = fakeContext((request) => {
    assert.equal(request.items.length, 4)
    assert.deepEqual(request.items[0].ranges, [cpRange(text, 0, prefix.length + method.length)])
    assert.deepEqual(request.items[3].ranges, [
      cpRange(text, chunks[1].start, chunks[1].end),
      cpRange(text, chunks[2].start, chunks[2].end),
    ])
    const results = request.items.map((item) => {
      if (item.quote === '分层渐进抽取') return locatedResult(item, text, item.quote)
      if (item.quote === '分层渐进式抽取') return locatedResult(item, text, '分层渐进抽取', 'fuzzy')
      if (item.quote === '量子打印机') {
        return {
          claim_index: item.claim_index,
          evidence_index: item.evidence_index,
          status: 'failed',
          reason: 'no_grounded_match',
        }
      }
      const first = text.indexOf('重复。')
      const second = text.indexOf('重复。', first + 1)
      return {
        claim_index: item.claim_index,
        evidence_index: item.evidence_index,
        status: 'ambiguous',
        reason: 'multiple_exact_matches',
        candidates: [cpRange(text, first, first + 3), cpRange(text, second, second + 3)],
      }
    })
    return { stdout: JSON.stringify({ results }), stderr: '', exitCode: 0 }
  })

  const aligned = await alignWithLangExtract(ctx, { text, claims, chunks, timeoutMs: 1_000 })
  const [exact, fuzzy, failed] = aligned[0].ev
  assert.equal(exact.alignment, 'exact')
  assert.equal(text.slice(exact.char_start, exact.char_end), '分层渐进抽取')
  assert.equal(exact.char_loc, `char:${exact.char_start}-${exact.char_end}`)
  assert.equal(exact.loc, 'chunk:7')
  assert.equal(fuzzy.alignment, 'fuzzy')
  assert.equal(text.slice(fuzzy.char_start, fuzzy.char_end), '分层渐进抽取')
  assert.equal(fuzzy.loc, 'chunk:7')
  assert.equal(aligned[0].conf, 0.6)
  assert.equal(failed.alignment, 'failed')
  assert.equal(failed.alignment_reason, 'no_grounded_match')
  assert.equal(failed.char_start, undefined)
  assert.deepEqual(aligned[0].grounding, { total: 3, exact: 1, fuzzy: 1, failed: 1, ambiguous: 0 })

  const ambiguous = aligned[1].ev[0]
  assert.equal(ambiguous.alignment, 'ambiguous')
  assert.equal(ambiguous.alignment_reason, 'multiple_exact_matches')
  assert.equal(ambiguous.alignment_candidates.length, 2)
  for (const candidate of ambiguous.alignment_candidates) {
    assert.equal(text.slice(candidate.start, candidate.end), '重复。')
  }
  assert.equal(ambiguous.char_start, undefined)
  assert.equal(ambiguous.loc, 'chunk:8')
  assert.deepEqual(aligned[1].grounding, { total: 1, exact: 0, fuzzy: 0, failed: 0, ambiguous: 1 })
  assert.equal(claims[0].ev[0].alignment, undefined, '不修改输入 claim')

  assert.equal(calls.spawn.length, 1)
  const spec = calls.spawn[0]
  assert.match(spec.argv[1], /langextract-worker\.py$/)
  assert.equal(spec.stdio.stdout.maxBytes, 8 * 1024 * 1024)
  assert.equal(spec.stdio.stderr.maxBytes, 64 * 1024)
  assert.equal(spec.env.PYTHONUTF8, '1')
  assert.equal(spec.env.PYTHONDONTWRITEBYTECODE, '1')
  assert.ok(spec.signal instanceof AbortSignal)
  assert.ok(!spec.stdio.stdin.data.includes('不发送的主体'))
  assert.ok(!spec.stdio.stdin.data.includes('不发送的对象'))
})

test('LangExtract 适配：无有效 quote 不启动 Python，空证据保持原样', async () => {
  const { ctx, calls } = fakeContext(() => { throw new Error('不应启动') })
  const claims = [{ s: 'x', ev: [{ loc: 'chunk:0', quote: '  ' }] }]
  const aligned = await alignWithLangExtract(ctx, { text: '🧪文本', claims, timeoutMs: 100 })
  assert.equal(calls.spawn.length, 0)
  assert.equal(aligned[0].ev[0].quote, '  ')
  assert.equal(aligned[0].ev[0].alignment, undefined)
  assert.deepEqual(aligned[0].grounding, { total: 1, exact: 0, fuzzy: 0, failed: 0, ambiguous: 0 })
  assert.deepEqual(await alignWithLangExtract(ctx, { text: '', claims: [], timeoutMs: 100 }), [])
})

test('LangExtract 适配：进程非零、截断输出和非法 JSON 均抛错供主线程回退', async (t) => {
  const input = {
    text: '原文', claims: [{ ev: [{ quote: '原文' }] }], timeoutMs: 100,
  }
  await t.test('非零退出保留 stderr', async () => {
    const { ctx } = fakeContext(() => ({ stdout: '', stderr: 'missing langextract', exitCode: 2 }))
    await assert.rejects(() => alignWithLangExtract(ctx, input), /exitCode|code 2|missing langextract/)
  })
  await t.test('stdout 截断', async () => {
    const { ctx } = fakeContext(() => ({ stdout: '{}', stdoutLossy: true, stderr: '', exitCode: 0 }))
    await assert.rejects(() => alignWithLangExtract(ctx, input), /stdout exceeded/)
  })
  await t.test('非法 JSON', async () => {
    const { ctx } = fakeContext(() => ({ stdout: 'not-json', stderr: '', exitCode: 0 }))
    await assert.rejects(() => alignWithLangExtract(ctx, input), /invalid JSON/)
  })
})

test('LangExtract 适配：超时 abort 并 terminate，不等待真实 Python', async () => {
  const { ctx, calls } = fakeContext((_request, spec) => new Promise((_resolve, reject) => {
    spec.signal.addEventListener('abort', () => reject(spec.signal.reason), { once: true })
  }))
  await assert.rejects(
    () => alignWithLangExtract(ctx, {
      text: '原文', claims: [{ ev: [{ quote: '原文' }] }], timeoutMs: 5,
    }),
    /timed out after 5 ms/,
  )
  assert.equal(calls.terminate, 1)
})

test('LangExtract 适配：拒绝拆分 surrogate pair 的 chunk 边界', async () => {
  const { ctx, calls } = fakeContext(() => { throw new Error('不应启动') })
  await assert.rejects(() => alignWithLangExtract(ctx, {
    text: '🧪甲',
    claims: [{ _chunk: 0, ev: [{ quote: '甲' }] }],
    chunks: [{ index: 0, start: 1, end: 3 }],
    timeoutMs: 100,
  }), /splits a surrogate pair/)
  assert.equal(calls.spawn.length, 0)
})
