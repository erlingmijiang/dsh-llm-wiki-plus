// 插件内部检索层：优先用 DSH 自带 web 能力（自适应 deepseek 官方搜索 / Tavily 等），
// 再按「有没有配 key」降级到外部引擎；不注册成 DSH web provider（用户选择 B）。
// 所有结果一律标记 untrusted，只作研究线索，不自动成为断言。
import { createHash } from 'node:crypto'
import { readSecret } from '../core/key-store.js'

export const DEFAULT_ORDER = Object.freeze(['dsh', 'metaso', 'brave', 'bocha', 'searxng', 'firecrawl', 'felo'])
export const MAX_RESULTS_CAP = 20
export const DEFAULT_TIMEOUT_MS = 15000

/** 凭据引用名（DSH credentials：引用一半，可用环境变量兜底）。 */
export const CREDENTIAL_REFS = Object.freeze({
  searxngUrl: 'DSH_WIKI_SEARXNG_URL',
  brave: 'DSH_WIKI_BRAVE_API_KEY',
  bocha: 'DSH_WIKI_BOCHA_API_KEY',
  metaso: 'DSH_WIKI_METASO_API_KEY',
  firecrawl: 'DSH_WIKI_FIRECRAWL_API_KEY',
  felo: 'DSH_WIKI_FELO_API_KEY',
  unifuncs: 'DSH_WIKI_UNIFUNCS_API_KEY',
})

export const PROVIDER_LABELS = Object.freeze({
  dsh: 'DSH 自带检索',
  searxng: 'SearXNG',
  brave: 'Brave Search',
  bocha: '博查 Bocha',
  metaso: '秘塔搜索',
  firecrawl: 'Firecrawl',
  felo: 'Felo',
})

/** 服务访问：优先用注入后的 ctx.<name>，再退回 ctx.get（两者在不同运行方式下可用性不同）。 */
function webService(ctx) {
  try { return ctx?.web ?? ctx?.get?.('web') ?? null } catch { return null }
}

function credentialService(ctx) {
  try { return ctx?.credentials ?? ctx?.get?.('credentials') ?? null } catch { return null }
}

function toolsService(ctx) {
  try { return ctx?.tools ?? null } catch { return null }
}

/** 调一个已注册的工具定义（Host 插件上下文没有 ctx.web，只能借道 DSH 已装的检索工具）。 */
async function callTool(ctx, name, args, timeoutMs = DEFAULT_TIMEOUT_MS) {
  const tools = toolsService(ctx)
  const def = tools?.get?.(name)
  if (!def?.execute) throw new Error(`工具 ${name} 不可用`)
  return def.execute(args, {
    callId: `wiki-${Date.now()}-${Math.random().toString(16).slice(2, 8)}`,
    name,
    arguments: args,
    signal: timeoutSignal(timeoutMs),
  })
}

/** DSH 侧可用检索工具：优先 web_search，其次已安装的 tavily_search。 */
function dshSearchToolName(ctx) {
  const tools = toolsService(ctx)
  for (const name of ['web_search', 'tavily_search']) {
    try { if (tools?.get?.(name)?.execute) return name } catch { /* 继续找 */ }
  }
  return null
}

function nowIso() { return new Date().toISOString() }

function hashUrl(url) {
  return createHash('sha256').update(String(url)).digest('hex').slice(0, 16)
}

function cleanText(value, limit = 400) {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > limit ? `${text.slice(0, limit)}…` : text
}

/** 统一来源形状；provider/时间/不可信标记由这里唯一决定。 */
export function normalizeSource(raw, provider) {
  const url = String(raw?.url ?? raw?.link ?? '').trim()
  if (!/^https?:\/\//i.test(url)) return null
  return {
    url,
    title: cleanText(raw?.title ?? raw?.name ?? url, 200),
    snippet: cleanText(raw?.snippet ?? raw?.summary ?? raw?.description ?? raw?.content ?? raw?.markdown ?? '', 400),
    publishedAt: raw?.publishedAt ?? raw?.published_at ?? raw?.age ?? null,
    provider,
    retrievedAt: nowIso(),
    untrusted: true,
  }
}

/** 去重（按 url 哈希）并按 provider 顺序保留首个；上限截断。 */
export function dedupeSources(list, maxResults) {
  const seen = new Set()
  const out = []
  for (const item of list ?? []) {
    if (!item?.url) continue
    const key = hashUrl(item.url)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(item)
    if (out.length >= maxResults) break
  }
  return out
}

function timeoutSignal(ms) {
  if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') return AbortSignal.timeout(ms)
  const controller = new AbortController()
  setTimeout(() => controller.abort(new Error('检索超时')), ms).unref?.()
  return controller.signal
}

async function readJson(response) {
  const text = await response.text()
  if (!response.ok) {
    throw new Error(`HTTP ${response.status}：${text.slice(0, 200)}`)
  }
  try { return JSON.parse(text) } catch { throw new Error('响应不是合法 JSON') }
}

/** 解析一个凭据引用；每次调用现解析，不缓存。服务不可用时回退本地 0600 密钥文件/环境变量。 */
export async function resolveCredential(ctx, ref) {
  try {
    const service = credentialService(ctx)
    if (service?.resolve) {
      const resolved = await service.resolve(ref)
      if (resolved?.value) return resolved.value
    }
  } catch { /* 回退本地 */ }
  return readSecret(ref)
}

/** 某个 provider 当前是否可用 + 原因（供 UI 和降级判断）。 */
export async function providerAvailability(ctx, fetchImpl = globalThis.fetch) {
  const list = []
  const web = webService(ctx)
  const toolName = dshSearchToolName(ctx)
  const dshReady = Boolean((web && typeof web.search === 'function') || toolName)
  list.push({ id: 'dsh', label: PROVIDER_LABELS.dsh, available: dshReady, reason: dshReady ? (web ? null : `经 DSH 已装工具 ${toolName}`) : 'DSH 没有可用的检索工具（web/tavily）' })

  const searxngUrl = await resolveCredential(ctx, CREDENTIAL_REFS.searxngUrl)
  list.push({ id: 'searxng', label: PROVIDER_LABELS.searxng, available: Boolean(searxngUrl && fetchImpl), reason: searxngUrl ? null : `未配置 ${CREDENTIAL_REFS.searxngUrl}` })

  for (const [id, ref] of [['metaso', CREDENTIAL_REFS.metaso], ['brave', CREDENTIAL_REFS.brave], ['bocha', CREDENTIAL_REFS.bocha], ['firecrawl', CREDENTIAL_REFS.firecrawl]]) {
    const key = await resolveCredential(ctx, ref)
    list.push({ id, label: PROVIDER_LABELS[id], available: Boolean(key && fetchImpl), reason: key ? null : `未配置 ${ref}` })
  }
  list.push({ id: 'felo', label: PROVIDER_LABELS.felo, available: false, reason: 'Felo API 文档当前不可达，待接入（CLI 安装另行确认）' })
  return list
}

async function searchDsh(ctx, query, maxResults, timeoutMs) {
  const web = webService(ctx)
  if (web?.search) {
    const result = await web.search({ query, maxResults })
    const rows = (result?.sources ?? []).map((item) => normalizeSource(item, 'dsh')).filter(Boolean)
    if (rows.length) return rows
  }
  // Host 插件上下文通常没有 ctx.web：借道 DSH 已注册的检索工具（web_search / tavily_search）。
  const toolName = dshSearchToolName(ctx)
  if (!toolName) throw new Error('DSH 没有可用的检索工具（web/tavily）')
  const args = toolName === 'web_search'
    ? { queries: [query], maxResults }
    : { query, max_results: maxResults, include_answer: false }
  const value = await callTool(ctx, toolName, args, timeoutMs)
  const rows = (value?.results ?? value?.sources ?? []).map((item) => normalizeSource({
    url: item.url,
    title: item.title,
    snippet: item.content ?? item.snippet ?? item.summary,
    publishedAt: item.publishedAt,
  }, 'dsh')).filter(Boolean)
  if (!rows.length) throw new Error(`工具 ${toolName} 没有返回结果`)
  return rows
}

async function searchSearxng(ctx, query, maxResults, timeoutMs, fetchImpl) {
  const base = await resolveCredential(ctx, CREDENTIAL_REFS.searxngUrl)
  if (!base) throw new Error(`未配置 ${CREDENTIAL_REFS.searxngUrl}`)
  const url = new URL('/search', base.endsWith('/') ? base : `${base}/`)
  url.searchParams.set('q', query)
  url.searchParams.set('format', 'json')
  url.searchParams.set('count', String(maxResults))
  const response = await fetchImpl(url, { signal: timeoutSignal(timeoutMs) })
  const json = await readJson(response)
  return (json.results ?? []).map((item) => normalizeSource({ url: item.url, title: item.title, snippet: item.content, publishedAt: item.publishedDate }, 'searxng')).filter(Boolean)
}

async function searchBrave(ctx, query, maxResults, timeoutMs, fetchImpl) {
  const key = await resolveCredential(ctx, CREDENTIAL_REFS.brave)
  if (!key) throw new Error(`未配置 ${CREDENTIAL_REFS.brave}`)
  const url = new URL('https://api.search.brave.com/res/v1/web/search')
  url.searchParams.set('q', query)
  url.searchParams.set('count', String(maxResults))
  const response = await fetchImpl(url, { headers: { accept: 'application/json', 'X-Subscription-Token': key }, signal: timeoutSignal(timeoutMs) })
  const json = await readJson(response)
  return (json.web?.results ?? []).map((item) => normalizeSource({ url: item.url, title: item.title, snippet: item.description, publishedAt: item.age }, 'brave')).filter(Boolean)
}

async function searchBocha(ctx, query, maxResults, timeoutMs, fetchImpl) {
  const key = await resolveCredential(ctx, CREDENTIAL_REFS.bocha)
  if (!key) throw new Error(`未配置 ${CREDENTIAL_REFS.bocha}`)
  const response = await fetchImpl('https://api.bochaai.com/v1/web-search', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, count: maxResults, summary: true }),
    signal: timeoutSignal(timeoutMs),
  })
  const json = await readJson(response)
  const rows = json?.data?.webPages?.value ?? json?.data?.webPages ?? []
  return rows.map((item) => normalizeSource({ url: item.url ?? item.link, title: item.name ?? item.title, snippet: item.summary ?? item.snippet, publishedAt: item.datePublished }, 'bocha')).filter(Boolean)
}

async function searchMetaso(ctx, query, maxResults, timeoutMs, fetchImpl) {
  const key = await resolveCredential(ctx, CREDENTIAL_REFS.metaso)
  if (!key) throw new Error(`未配置 ${CREDENTIAL_REFS.metaso}`)
  const response = await fetchImpl('https://metaso.cn/api/v1/search', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'content-type': 'application/json' },
    body: JSON.stringify({ q: query, scope: 'webpage', size: String(maxResults), conciseSnippet: false, includeSummary: true, includeRawContent: false }),
    signal: timeoutSignal(timeoutMs),
  })
  const json = await readJson(response)
  const rows = json?.data?.list ?? json?.data ?? json?.results ?? []
  return (Array.isArray(rows) ? rows : []).map((item) => normalizeSource({
    url: item.url ?? item.link ?? item.sourceUrl,
    title: item.title ?? item.name,
    snippet: item.snippet ?? item.summary ?? item.content,
    publishedAt: item.publishDate ?? item.publishedAt,
  }, 'metaso')).filter(Boolean)
}

async function searchFirecrawl(ctx, query, maxResults, timeoutMs, fetchImpl) {
  const key = await resolveCredential(ctx, CREDENTIAL_REFS.firecrawl)
  if (!key) throw new Error(`未配置 ${CREDENTIAL_REFS.firecrawl}`)
  const response = await fetchImpl('https://api.firecrawl.dev/v1/search', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: JSON.stringify({ query, limit: maxResults }),
    signal: timeoutSignal(timeoutMs),
  })
  const json = await readJson(response)
  const rows = json?.data ?? []
  return (Array.isArray(rows) ? rows : []).map((item) => normalizeSource({ url: item.url, title: item.title, snippet: item.description ?? item.markdown }, 'firecrawl')).filter(Boolean)
}

const SEARCHERS = {
  dsh: searchDsh,
  searxng: searchSearxng,
  brave: searchBrave,
  bocha: searchBocha,
  metaso: searchMetaso,
  firecrawl: searchFirecrawl,
  felo: async () => { throw new Error('Felo 尚未接入：API 文档当前不可达，待补充后启用') },
}

/**
 * 自适应检索：provider='auto' 时按 order（默认 DEFAULT_ORDER）逐个尝试，
 * 第一个有结果的 provider 胜出；失败原因全部带回，不静默。
 * @returns {Promise<{ok:boolean, provider:string|null, results:Array, failures:Array<{provider,reason}>, untrusted:boolean}>}
 */
export async function searchWeb(ctx, { query, provider = 'auto', maxResults = 10, order = DEFAULT_ORDER, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  const q = String(query ?? '').trim()
  if (!q) throw new Error('检索需要 query')
  const limit = Math.max(1, Math.min(MAX_RESULTS_CAP, Number(maxResults) || 10))
  const chain = provider && provider !== 'auto' ? [provider] : order
  const failures = []
  for (const id of chain) {
    const searcher = SEARCHERS[id]
    if (!searcher) { failures.push({ provider: id, reason: '未知 provider' }); continue }
    try {
      const raw = await searcher(ctx, q, limit, timeoutMs, fetchImpl)
      const results = dedupeSources(raw, limit)
      if (!results.length) { failures.push({ provider: id, reason: '无结果' }); continue }
      return { ok: true, provider: id, results, failures, untrusted: true }
    } catch (error) {
      failures.push({ provider: id, reason: cleanText(error?.message ?? error, 200) })
    }
  }
  return { ok: false, provider: null, results: [], failures, untrusted: true, error: '所有检索源均不可用或没有结果' }
}

/** DSH 侧可用抓取工具：目前借 tavily_extract。 */
function dshFetchToolName(ctx) {
  const tools = toolsService(ctx)
  try { if (tools?.get?.('tavily_extract')?.execute) return 'tavily_extract' } catch { /* 忽略 */ }
  return null
}

/** 抓取网页正文：DSH web.fetch 优先，失败再试 DSH 的 tavily_extract / 秘塔 reader / Firecrawl scrape。 */
export async function fetchUrl(ctx, { url, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = globalThis.fetch } = {}) {
  const target = String(url ?? '').trim()
  if (!/^https?:\/\//i.test(target)) throw new Error('fetch 需要 http(s) URL')
  const failures = []
  const web = webService(ctx)
  if (web?.fetch) {
    try {
      const result = await web.fetch({ url: target })
      return { ok: true, provider: 'dsh', url: target, statusCode: result?.statusCode ?? 0, text: cleanText(result?.body?.content ?? '', 20000), truncated: Boolean(result?.truncated), untrusted: true }
    } catch (error) { failures.push({ provider: 'dsh', reason: error.message }) }
  }
  const fetchTool = dshFetchToolName(ctx)
  if (fetchTool) {
    try {
      const value = await callTool(ctx, fetchTool, { urls: [target], format: 'markdown', extract_depth: 'basic' }, timeoutMs)
      const page = (value?.results ?? [])[0]
      const text = String(page?.content ?? page?.rawContent ?? '')
      if (text) return { ok: true, provider: fetchTool, url: target, statusCode: 200, text: cleanText(text, 20000), truncated: text.length > 20000, untrusted: true }
      throw new Error('没有返回正文')
    } catch (error) { failures.push({ provider: fetchTool, reason: error.message }) }
  }
  const metasoKey = await resolveCredential(ctx, CREDENTIAL_REFS.metaso)
  if (metasoKey && fetchImpl) {
    try {
      const result = await fetchImpl('https://metaso.cn/api/v1/reader', {
        method: 'POST',
        headers: { authorization: `Bearer ${metasoKey}`, accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ url: target }),
        signal: timeoutSignal(timeoutMs),
      })
      const json = await readJson(result)
      const text = String(json?.data?.content ?? json?.data?.markdown ?? json?.content ?? '')
      return { ok: true, provider: 'metaso', url: target, statusCode: 200, text: cleanText(text, 20000), truncated: text.length > 20000, untrusted: true }
    } catch (error) { failures.push({ provider: 'metaso', reason: error.message }) }
  }
  const firecrawlKey = await resolveCredential(ctx, CREDENTIAL_REFS.firecrawl)
  if (firecrawlKey && fetchImpl) {
    try {
      const result = await fetchImpl('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: { authorization: `Bearer ${firecrawlKey}`, 'content-type': 'application/json' },
        body: JSON.stringify({ url: target, formats: ['markdown'] }),
        signal: timeoutSignal(timeoutMs),
      })
      const json = await readJson(result)
      const text = String(json?.data?.markdown ?? '')
      return { ok: true, provider: 'firecrawl', url: target, statusCode: 200, text: cleanText(text, 20000), truncated: text.length > 20000, untrusted: true }
    } catch (error) { failures.push({ provider: 'firecrawl', reason: error.message }) }
  }
  return { ok: false, url: target, text: '', failures, error: '所有抓取源均不可用' }
}
