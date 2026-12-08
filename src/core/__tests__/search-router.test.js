// 检索层：DSH 优先、外部降级、凭据跳过、去重与上限。
import test from 'node:test'
import assert from 'node:assert/strict'

import {
  searchWeb,
  dedupeSources,
  normalizeSource,
  providerAvailability,
  CREDENTIAL_REFS,
} from '../../host/search-router.js'

function fakeCtx({ web = null, creds = {} } = {}) {
  const store = new Map(Object.entries(creds))
  return {
    get(name) {
      if (name === 'web') return web
      if (name === 'credentials') {
        return {
          resolve: async (ref) => (store.has(ref) ? { value: store.get(ref), source: 'test' } : undefined),
          describe: async (ref) => ({ configured: store.has(ref), writable: true, masked: store.has(ref) ? '***' : undefined }),
        }
      }
      return null
    },
  }
}

test('searchWeb：DSH 自带检索优先，结果统一标记 untrusted 并去重', async () => {
  const ctx = fakeCtx({
    web: {
      search: async ({ query, maxResults }) => ({
        sources: [
          { url: 'https://a.example/1', title: 'A', snippet: 'a' },
          { url: 'https://a.example/1', title: 'A dup', snippet: 'a2' },
          { url: 'https://b.example/2', title: 'B', snippet: 'b' },
        ],
      }),
    },
  })
  const result = await searchWeb(ctx, { query: '测试', maxResults: 5 })
  assert.equal(result.ok, true)
  assert.equal(result.provider, 'dsh')
  assert.equal(result.results.length, 2)
  assert.equal(result.results[0].untrusted, true)
  assert.equal(result.results[0].provider, 'dsh')
})

test('searchWeb：DSH 不可用时按顺序降级到秘塔（fake fetch）', async () => {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), body: init?.body })
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ data: { list: [{ title: 'T', url: 'https://m.example/x', snippet: 'M' }] } }),
    }
  }
  const ctx = fakeCtx({ web: null, creds: { [CREDENTIAL_REFS.metaso]: 'k' } })
  const result = await searchWeb(ctx, { query: '问', fetchImpl, order: ['dsh', 'metaso'] })
  assert.equal(result.ok, true)
  assert.equal(result.provider, 'metaso')
  assert.equal(result.results[0].url, 'https://m.example/x')
  assert.ok(result.failures.some((f) => f.provider === 'dsh'))
  assert.ok(calls[0].url.includes('metaso.cn/api/v1/search'))
})

test('searchWeb：显式指定未配置 key 的 provider 返回失败原因，不静默', async () => {
  const ctx = fakeCtx({})
  const result = await searchWeb(ctx, { query: 'q', provider: 'brave' })
  assert.equal(result.ok, false)
  assert.equal(result.results.length, 0)
  assert.ok(result.failures[0].reason.includes('DSH_WIKI_BRAVE_API_KEY'))
})

test('searchWeb：maxResults 上限收敛到 20；searxng 走 JSON API', async () => {
  const seen = []
  const fetchImpl = async (url) => {
    seen.push(String(url))
    const results = Array.from({ length: 30 }, (_, i) => ({ url: `https://s.example/${i}`, title: `S${i}`, content: 'c' }))
    return { ok: true, status: 200, text: async () => JSON.stringify({ results }) }
  }
  const ctx = fakeCtx({ creds: { [CREDENTIAL_REFS.searxngUrl]: 'http://searx.local' } })
  const result = await searchWeb(ctx, { query: 'q', provider: 'searxng', maxResults: 99, fetchImpl })
  assert.equal(result.results.length, 20)
  assert.ok(seen[0].includes('format=json'))
  assert.ok(seen[0].startsWith('http://searx.local/search'))
})

test('providerAvailability：缺 key 的 provider 带原因、felo 明确未接入', async () => {
  const ctx = fakeCtx({ creds: { [CREDENTIAL_REFS.metaso]: 'k' } })
  const list = await providerAvailability(ctx)
  const metaso = list.find((p) => p.id === 'metaso')
  const brave = list.find((p) => p.id === 'brave')
  const felo = list.find((p) => p.id === 'felo')
  assert.equal(metaso.available, true)
  assert.equal(brave.available, false)
  assert.match(brave.reason, /BRAVE/)
  assert.equal(felo.available, false)
})

test('normalizeSource / dedupeSources：非 http 丢弃、按 url 去重', () => {
  assert.equal(normalizeSource({ url: 'ftp://x' }, 'dsh'), null)
  const one = normalizeSource({ url: 'https://x/1', title: 't' }, 'dsh')
  const two = normalizeSource({ url: 'https://x/1', title: 't2' }, 'metaso')
  assert.equal(dedupeSources([one, two], 10).length, 1)
})

test('searchWeb：Host 无 ctx.web 时借道已注册的 tavily_search 工具', async () => {
  const calls = []
  const ctx = {
    get() { return null },
    tools: {
      get(name) {
        if (name !== 'tavily_search') return undefined
        return {
          execute: async (args) => {
            calls.push(args)
            return { results: [{ url: 'https://t.example/1', title: 'T1', content: 'snip' }] }
          },
        }
      },
    },
  }
  const result = await searchWeb(ctx, { query: 'q', maxResults: 5 })
  assert.equal(result.ok, true)
  assert.equal(result.provider, 'dsh')
  assert.equal(result.results[0].url, 'https://t.example/1')
  assert.equal(calls[0].query, 'q')
  assert.equal(calls[0].max_results, 5)
})
