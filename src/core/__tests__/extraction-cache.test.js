import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  INGEST_PROMPT_VERSION,
  ExtractionCache,
  extractionCacheKey,
  stableStringify,
} from '../extraction-cache.js'

function temporaryVault(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wiki-extraction-cache-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return root
}

test('稳定序列化递归排序对象键、保留数组顺序并拒绝循环引用', (t) => {
  const left = { z: 1, a: { d: 4, c: 3 }, list: [{ b: 2, a: 1 }] }
  const right = { list: [{ a: 1, b: 2 }], a: { c: 3, d: 4 }, z: 1 }
  assert.equal(
    stableStringify(left),
    '{"a":{"c":3,"d":4},"list":[{"a":1,"b":2}],"z":1}',
  )
  assert.equal(stableStringify(left), stableStringify(right))

  const shared = { b: 2, a: 1 }
  assert.equal(stableStringify({ x: shared, y: shared }), '{"x":{"a":1,"b":2},"y":{"a":1,"b":2}}')

  const circular = { name: 'loop' }
  circular.self = circular
  assert.throws(() => stableStringify(circular), /circular reference/i)
})

test('缓存键是规范化输入的 sha256，任一键字段变化都 miss', (t) => {
  assert.equal(INGEST_PROMPT_VERSION, '2026-12-03.p16.1')
  assert.match(extractionCacheKey({ b: 2, a: 1 }), /^[a-f0-9]{64}$/)
  assert.equal(
    extractionCacheKey({ b: 2, a: 1 }),
    crypto.createHash('sha256').update('{"a":1,"b":2,"schema":1}', 'utf8').digest('hex'),
  )

  const input = {
    source: 'sources/a.md',
    contentHash: 'hash-a',
    promptVersion: INGEST_PROMPT_VERSION,
    options: { model: 'model-a', chunk: 1 },
  }
  const cache = new ExtractionCache(temporaryVault(t))
  const written = cache.set(input, { outline: '第一章' }, { kind: 'outline' })
  const hit = cache.get(input, { kind: 'outline' })
  assert.deepEqual(hit, { hit: true, key: written.key, value: { outline: '第一章' } })

  const changedInputs = [
    { ...input, source: 'sources/b.md' },
    { ...input, contentHash: 'hash-b' },
    { ...input, promptVersion: 'another-version' },
    { ...input, options: { ...input.options, model: 'model-b' } },
    { ...input, options: { ...input.options, chunk: 2 } },
    { ...input, additionalField: true },
  ]
  for (const changed of changedInputs) {
    const miss = cache.get(changed, { kind: 'outline' })
    assert.equal(miss.hit, false)
    assert.equal(miss.reason, 'not_found')
    assert.notEqual(miss.key, written.key)
    assert.ok(miss.reason)
  }
})

test('outline、extract、consolidate 与未知 kind 都校验缓存值形状', (t) => {
  const cache = new ExtractionCache(temporaryVault(t))
  const cases = [
    ['outline', { outline: '大纲' }, { outline: 42 }],
    ['extract', { claims: [] }, { claims: 'not-an-array' }],
    ['consolidate', { claims: [], digest: 'digest' }, { claims: [] }],
    ['future-kind', { arbitrary: true }, []],
  ]

  for (const [index, [kind, valid, invalid]] of cases.entries()) {
    const input = { case: index }
    const { key } = cache.set(input, valid, { kind })
    assert.deepEqual(cache.get(input, { kind }), { hit: true, key, value: valid })
    assert.throws(() => cache.set({ invalid: index }, invalid, { kind }), TypeError)
  }

  assert.throws(() => cache.set({}, undefined, { kind: 'unknown' }), /cannot be cached/)
  assert.throws(() => cache.set({}, () => {}, { kind: 'unknown' }), /cannot be cached/)
  assert.throws(() => cache.set({}, new Error('no'), { kind: 'unknown' }), /cannot be cached/)
  assert.throws(() => cache.set({}, { nested: undefined }, { kind: 'unknown' }), /undefined/)
  assert.throws(() => cache.set({}, { nested: () => {} }, { kind: 'unknown' }), /function/)
  assert.throws(() => cache.set({}, { nested: new Error('no') }, { kind: 'unknown' }), /Error/)
})

test('损坏 JSON、错误文件形状与错误 key 均降级为 miss', (t) => {
  const cache = new ExtractionCache(temporaryVault(t))
  const input = { sourceHash: 'abc', stage: 'outline' }
  const { key, path: filePath } = cache.set(input, { outline: '大纲' }, { kind: 'outline' })

  fs.writeFileSync(filePath, '{broken json', 'utf8')
  assert.deepEqual(cache.get(input, { kind: 'outline' }), {
    hit: false,
    key,
    reason: 'invalid_json',
  })

  fs.writeFileSync(filePath, JSON.stringify({ schema: 1, key, kind: 'outline' }), 'utf8')
  assert.deepEqual(cache.get(input, { kind: 'outline' }), {
    hit: false,
    key,
    reason: 'invalid_shape',
  })

  const record = {
    schema: 1,
    key: '0'.repeat(64),
    kind: 'outline',
    createdAt: new Date().toISOString(),
    value: { outline: '大纲' },
  }
  fs.writeFileSync(filePath, JSON.stringify(record), 'utf8')
  assert.deepEqual(cache.get(input, { kind: 'outline' }), {
    hit: false,
    key,
    reason: 'key_mismatch',
  })

  record.key = key
  record.value = { outline: 7 }
  fs.writeFileSync(filePath, JSON.stringify(record), 'utf8')
  assert.deepEqual(cache.get(input, { kind: 'outline' }), {
    hit: false,
    key,
    reason: 'invalid_value',
  })
})

test('磁盘读取失败降级为 miss，不向上抛出', (t) => {
  const cache = new ExtractionCache(temporaryVault(t))
  const input = { sourceHash: 'read-failure' }
  const { key, path: filePath } = cache.set(input, { claims: [] }, { kind: 'extract' })
  fs.rmSync(filePath)
  fs.mkdirSync(filePath)

  assert.deepEqual(cache.get(input, { kind: 'extract' }), {
    hit: false,
    key,
    reason: 'read_failed',
  })
})

test('set 原子写且重复写后没有临时文件残留', (t) => {
  const cache = new ExtractionCache(temporaryVault(t))
  const input = { content: 'same-content', prompt: INGEST_PROMPT_VERSION }
  const first = cache.set(input, { claims: [{ text: 'one' }] }, { kind: 'extract' })
  const second = cache.set(input, { claims: [{ text: 'two' }] }, { kind: 'extract' })

  assert.equal(first.path, second.path)
  assert.deepEqual(fs.readdirSync(path.dirname(first.path)), [`${first.key}.json`])
  const record = JSON.parse(fs.readFileSync(first.path, 'utf8'))
  assert.equal(record.schema, 1)
  assert.equal(record.key, first.key)
  assert.equal(record.kind, 'extract')
  assert.equal(typeof record.createdAt, 'string')
  assert.deepEqual(record.value, { claims: [{ text: 'two' }] })
})

test('缓存路径和文件不包含源绝对路径或输入中的密钥', (t) => {
  const root = temporaryVault(t)
  const cache = new ExtractionCache(root)
  const sourcePath = path.join(root, 'private-sources', 'secret.md')
  const secret = ['sk', 'test', 'do-not-write-this-secret'].join('-')
  const input = {
    sourcePath,
    apiKey: secret,
    contentHash: 'safe-content-hash',
    promptVersion: INGEST_PROMPT_VERSION,
  }
  const { key, path: filePath } = cache.set(input, { outline: '安全的大纲' }, { kind: 'outline' })

  assert.match(path.basename(filePath), /^[a-f0-9]{64}\.json$/)
  assert.equal(path.basename(filePath), `${key}.json`)
  assert.equal(filePath.includes(sourcePath), false)
  assert.equal(filePath.includes(secret), false)
  const contents = fs.readFileSync(filePath, 'utf8')
  assert.equal(contents.includes(sourcePath), false)
  assert.equal(contents.includes(secret), false)
  assert.equal(contents.includes('private-sources'), false)
})
