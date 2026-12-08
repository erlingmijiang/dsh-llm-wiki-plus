import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { parseClaimsFromText } from '../../host/llm-adapter.js'
import { openVault } from '../lib.js'
import { ingestSource } from '../ingest-pipeline.js'
import { sourceIdentity } from '../content-hash.js'
import { ledgerAppend, LEDGER_OPS } from '../ingest-ledger.js'

const src = { rel: 'sources/incoming/a.md' }

test('解析器：纯 JSONL 行', () => {
  const claims = parseClaimsFromText('{"s":"A","p":"uses","o":"B","conf":0.9}\n{"s":"B","p":"uses","o":"C"}\n', src)
  assert.equal(claims.length, 2)
})

test('解析器：markdown 代码块包裹也能解析', () => {
  const text = '好的，以下是断言：\n```json\n{"s":"A","p":"uses","o":"B","conf":0.9}\n{"s":"B","p":"uses","o":"C"}\n```\n希望有帮助。'
  const claims = parseClaimsFromText(text, src)
  assert.equal(claims.length, 2)
})

test('解析器：散文包裹 / 一行多条 / 嵌套 ev 也能解析并去重', () => {
  const text = '分析如下 {"s":"A","p":"uses","o":"B","ev":[{"src":"x","loc":"chunk:0"}]} 以及 {"s":"A","p":"uses","o":"B"} 重复应去掉'
  const claims = parseClaimsFromText(text, src)
  assert.equal(claims.length, 1)
  assert.equal(claims[0].ev.length, 1)
})

test('解析器：ev.quote 原样透传给引文对齐', () => {
  const claims = parseClaimsFromText('{"s":"A","p":"uses","o":"B","ev":[{"src":"x","loc":"chunk:0","quote":"A 使用 B。"}]}', src)
  assert.equal(claims[0].ev[0].quote, 'A 使用 B。')
})

test('解析器：无有效断言返回空', () => {
  assert.deepEqual(parseClaimsFromText('这是一段没有 JSON 的散文。', src), [])
})

function makeVault() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-parse-'))
  const wiki = openVault(dir, { autoInit: true })
  const rel = 'sources/incoming/a.md'
  fs.mkdirSync(path.join(dir, 'sources', 'incoming'), { recursive: true })
  fs.writeFileSync(path.join(dir, rel), '# 标题\nAlpha 使用 Beta。\n')
  return { dir, wiki, rel, hash: sourceIdentity(fs.readFileSync(path.join(dir, rel), 'utf8')).hash }
}

const fakeLlm = async ({ phase }) => phase === 'outline'
  ? { outline: '大纲', promptTokens: 1, completionTokens: 1 }
  : { claims: [{ s: 'Alpha', p: 'uses', o: 'Beta', conf: 0.9 }], raw: '{"s":"Alpha","p":"uses","o":"Beta"}', promptTokens: 1, completionTokens: 1 }

test('0 条断言的历史记录不算完成：重跑会真正调用模型并写入', async () => {
  const { dir, wiki, rel, hash } = makeVault()
  ledgerAppend(dir, LEDGER_OPS.SOURCE_INGESTED, { src: rel, hash, claimsWritten: 0, llmCalls: 2 })
  const result = await ingestSource(wiki, rel, { llm: fakeLlm, resume: false })
  assert.equal(result.status, 'ok')
  assert.ok(result.claims >= 1, '应写入断言而非跳过')
})

test('写过断言且哈希一致才跳过', async () => {
  const { dir, wiki, rel, hash } = makeVault()
  ledgerAppend(dir, LEDGER_OPS.CLAIM_LINKED, { src: rel, claim: 'clm_x', chunk: 0 })
  ledgerAppend(dir, LEDGER_OPS.SOURCE_INGESTED, { src: rel, hash, claimsWritten: 1, llmCalls: 2 })
  const result = await ingestSource(wiki, rel, { llm: fakeLlm, resume: false })
  assert.equal(result.status, 'skipped')
})
