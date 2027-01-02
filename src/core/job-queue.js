// 批量摄入任务队列：Host 后台执行，页面切走也不会停。
// 状态持久化到 .wiki/jobs/<batchId>.json；重启后 running 项标记为 interrupted。
// 并发：全局信号量（跨库、跨批次共享），默认 1，可在设置里调到 2–3，
// 目的是不让同一批模型调用叠在一起被厂商限流。

import fs from 'node:fs'
import path from 'node:path'
import { ulid } from './ulid.js'
import { vaultPaths } from './store.js'
import { Wiki } from './lib.js'
import { ingestSource } from './ingest-pipeline.js'
import { syncNoteIncremental } from './note-sync.js'
import { reconcileNotes } from './notes-watcher.js'
import { isDirectDocumentSource } from './page-source.js'

const MAX_BATCHES = 30

// ─── 全局摄入信号量 ────────────────────────────────────────────
const GLOBAL = { active: 0, activeByProvider: new Map(), waiters: [], generation: 0 }

/** 在全局并发额度内执行 fn；limit 每次出队时重新读取。
 *  可选 provider/providerLimit：同一供应商并发不超过 providerLimit，不同供应商互不阻塞。
 *  不传 provider 时归 default 通道并沿用旧行为（providerLimit 默认等于全局 limit）。 */
export function ingestSlot(limit, fn, { provider = null, providerLimit = null } = {}) {
  return new Promise((resolve, reject) => {
    const channel = provider ? String(provider) : 'default'
    GLOBAL.waiters.push({
      fn, resolve, reject, limit, channel,
      providerLimit: provider ? Math.max(1, Math.min(3, Number(providerLimit) || 1)) : null,
      generation: GLOBAL.generation,
    })
    pump()
  })
}

/** 手动恢复：模型流卡死且旧版本没有超时时，允许把占用计数归零；旧 promise 结束不会把计数减成负数。 */
export function resetIngestSlots() {
  GLOBAL.generation += 1
  const waiters = GLOBAL.waiters.splice(0)
  for (const waiter of waiters) waiter.reject(new Error('摄入队列已被手动重置，请重试'))
  GLOBAL.active = 0
  GLOBAL.activeByProvider.clear()
  pump()
}

function pump() {
  while (GLOBAL.waiters.length) {
    // 找第一个当前可执行的等待项：总并发未满，且其供应商通道未满（避免队头阻塞）。
    let picked = -1
    for (let i = 0; i < GLOBAL.waiters.length; i += 1) {
      const waiter = GLOBAL.waiters[i]
      const limit = Math.max(1, Math.min(3, Number(waiter.limit) || 1))
      if (GLOBAL.active >= limit) continue
      const active = GLOBAL.activeByProvider.get(waiter.channel) ?? 0
      const channelLimit = waiter.providerLimit ?? limit
      if (active >= channelLimit) continue
      picked = i
      break
    }
    if (picked < 0) break
    const head = GLOBAL.waiters.splice(picked, 1)[0]
    GLOBAL.active++
    GLOBAL.activeByProvider.set(head.channel, (GLOBAL.activeByProvider.get(head.channel) ?? 0) + 1)
    const generation = head.generation
    Promise.resolve()
      .then(head.fn)
      .then(head.resolve, head.reject)
      .finally(() => {
        if (generation === GLOBAL.generation) {
          GLOBAL.active--
          const next = (GLOBAL.activeByProvider.get(head.channel) ?? 1) - 1
          if (next > 0) GLOBAL.activeByProvider.set(head.channel, next)
          else GLOBAL.activeByProvider.delete(head.channel)
        }
        pump()
      })
  }
}

/** 当前并发占用（给 UI 显示排队用）。 */
export function ingestSlots() {
  const byProvider = {}
  for (const [channel, active] of GLOBAL.activeByProvider.entries()) {
    byProvider[channel] = { active, waiting: 0, limit: null }
  }
  for (const waiter of GLOBAL.waiters) {
    if (!byProvider[waiter.channel]) byProvider[waiter.channel] = { active: 0, waiting: 0, limit: null }
    byProvider[waiter.channel].waiting += 1
    byProvider[waiter.channel].limit = waiter.providerLimit ?? Math.max(1, Math.min(3, Number(waiter.limit) || 1))
  }
  for (const [channel, active] of GLOBAL.activeByProvider.entries()) {
    byProvider[channel].active = active
  }
  return { active: GLOBAL.active, waiting: GLOBAL.waiters.length, byProvider }
}

function countBy(items, status) {
  return items.filter((i) => i.status === status).length
}

/** 实时刷新批次计数：每完成一项就同步 done/skipped/failed，
 *  否则 Studio 队列卡在整批结束前一直显示 0/n（2026-12-04 修复）。 */
function refreshCounts(job) {
  job.done = countBy(job.items, 'done')
  job.skipped = countBy(job.items, 'skipped')
  job.failed = countBy(job.items, 'failed')
  return job
}

export class IngestJobQueue {
  constructor(vaultRoot, createLlm, shouldAutoRender = () => true, opts = {}) {
    this.vaultRoot = vaultRoot
    this.createLlm = createLlm
    this.shouldAutoRender = shouldAutoRender
    this.getLimit = typeof opts.getLimit === 'function' ? opts.getLimit : () => 1
    this.getProviderLimit = typeof opts.getProviderLimit === 'function' ? opts.getProviderLimit : () => 1
    this.getAlignmentBackend = typeof opts.getAlignmentBackend === 'function' ? opts.getAlignmentBackend : () => null
    // 图片随笔记：由 Host 注入解析器（attachments 保存 + 模型能力判断）；缺省不影响纯文本摄入。
    this.getMedia = typeof opts.getMedia === 'function' ? opts.getMedia : null
    // PDF 直读：由 Host 注入原 PDF 文本层/页面图准备器；缺省不影响纯文本摄入。
    this.getDocument = typeof opts.getDocument === 'function' ? opts.getDocument : null
    this.dir = path.join(vaultPaths(vaultRoot).dot, 'jobs')
    fs.mkdirSync(this.dir, { recursive: true })
    this.scheduled = new Set()
    this.recoverInterrupted()
  }

  recoverInterrupted() {
    for (const file of this.listFiles()) {
      const job = readJson(file)
      if (!job) continue
      let changed = false
      for (const item of job.items ?? []) {
        if (item.status === 'running') {
          item.status = 'interrupted'
          item.error = 'DSH 重启导致中断'
          changed = true
        }
      }
      if (job.status === 'running' || job.status === 'cancelling') {
        job.status = 'interrupted'
        job.updatedAt = new Date().toISOString()
        changed = true
      }
      if (changed) writeJson(file, job)
    }
  }

  listFiles() {
    if (!fs.existsSync(this.dir)) return []
    return fs.readdirSync(this.dir)
      .filter((f) => f.endsWith('.json'))
      .sort()
      .map((f) => path.join(this.dir, f))
  }

  list() {
    return this.listFiles()
      .map((f) => readJson(f))
      .filter(Boolean)
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, MAX_BATCHES)
  }

  get(id) {
    return readJson(path.join(this.dir, `${id}.json`))
  }

  start(sources, options = {}) {
    const normalized = (sources ?? [])
      .map((entry) => {
        if (typeof entry === 'string') return { source: entry, kind: 'source' }
        if (!entry || typeof entry !== 'object' || typeof entry.source !== 'string') return null
        // 其它复杂材料不进入该队列；PDF 由队列直接读取原文件。
        if (entry.kind === 'material') return null
        const kind = ['note', 'pdf', 'scroll'].includes(entry.kind) ? entry.kind : 'source'
        return { source: entry.source, kind }
      })
      .filter(Boolean)
    const seen = new Set()
    const unique = normalized.filter((item) => {
      const key = `${item.kind}\u0000${item.source}`
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    if (!unique.length) throw new Error('没有可摄入的源文件')
    const now = new Date().toISOString()
    const job = {
      id: `job_${ulid().toLowerCase()}`,
      createdAt: now,
      updatedAt: now,
      status: 'queued',
      sessionId: options.sessionId ?? null,
      provider: options.provider ?? null,
      model: options.model ?? null,
      total: unique.length,
      done: 0,
      failed: 0,
      skipped: 0,
      items: unique.map((source) => ({
        source: source.source,
        kind: source.kind,
        status: 'queued',
        percent: 0,
        phase: '排队中',
        claims: 0,
        llmCalls: 0,
        error: null,
      })),
    }
    this.save(job)
    this.schedule(job)
    return job
  }

  save(job) {
    // 合并磁盘上的取消请求（2026-12-21 修复）：运行中批次的内存对象不能覆盖
    // cancel() 写入的 cancelRequested——此前 onProgress 先把旧内存状态写回磁盘
    // 再读盘检查，取消标志在被读到之前就被覆盖，已取消的排队项也被复活，
    // 导致运行中批次的取消永远不生效。resume() 以 queued 状态写盘清标志，
    // 不受此合并影响；终态写盘也不合并，避免复活历史取消标志。
    if ((job.status === 'running' || job.status === 'cancelling') && !job.cancelRequested) {
      const live = this.get(job.id)
      if (live?.cancelRequested) {
        job.cancelRequested = true
        job.status = 'cancelling'
        for (const item of job.items) {
          if (item.status === 'queued') {
            item.status = 'cancelled'
            item.phase = '已取消'
          }
        }
      }
    }
    job.updatedAt = new Date().toISOString()
    writeJson(path.join(this.dir, `${job.id}.json`), job)
  }

  schedule(job) {
    if (this.scheduled.has(job.id)) return
    this.scheduled.add(job.id)
    const limit = Math.max(1, Math.min(3, Number(this.getLimit()) || 1))
    ingestSlot(limit, async () => {
      this.scheduled.delete(job.id)
      const cur = this.get(job.id)
      if (!cur || cur.status !== 'queued') return
      await this.execute(job)
    }, {
      provider: job.provider || null,
      providerLimit: job.provider ? this.getProviderLimit(job.provider) : null,
    }).catch(() => { /* execute 内部已落状态 */ })
  }

  async execute(job) {
    job.status = 'running'
    job.cancelRequested = false
    this.save(job)
    let cancelled = false
    let lastSave = 0
    try {
      for (const item of job.items) {
        const live = this.get(job.id)
        if (live?.cancelRequested) { job.cancelRequested = true; cancelled = true; break }
        if (item.status !== 'queued') continue
        item.status = 'running'
        item.phase = '准备'
        this.save(job)
        try {
          const wiki = new Wiki(this.vaultRoot)
          const llm = this.createLlm(job)
          const isNote = item.kind === 'note'
          const targetSource = item.source
          const isDocument = !isNote && (item.kind === 'pdf' || item.kind === 'scroll' || isDirectDocumentSource(targetSource))
          if (isNote) reconcileNotes(this.vaultRoot)
          let media = null
          if (!isNote && !isDocument) {
            try {
              media = this.getMedia ? await this.getMedia(targetSource, { provider: job.provider, model: job.model }) : null
            } catch (error) {
              media = { images: [], warnings: [`图片解析失败：${error.message}`] }
            }
          }
          let cancelRequested = false
          const onProgress = ({ percent, phase }) => {
            item.percent = percent
            item.phase = phase
            const now = Date.now()
            if (now - lastSave > 400) { lastSave = now; this.save(job) }
            const cur = this.get(job.id)
            if (cur?.cancelRequested) {
              cancelRequested = true
              if (!isNote) {
                const err = new Error('已取消')
                err.code = 'INGEST_CANCELLED'
                throw err
              }
            }
          }
          let result
          if (isNote) {
            try {
              result = await syncNoteIncremental(wiki, targetSource, {
                llm,
                provider: job.provider,
                model: job.model,
                alignmentBackend: this.getAlignmentBackend(),
                ingestProgress: onProgress,
              })
            } catch (error) {
              if (error?.code !== 'NOTE_NOT_FOUND') throw error
              const fallbackMedia = this.getMedia ? await this.getMedia(targetSource, { provider: job.provider, model: job.model }).catch(() => null) : null
              result = await ingestSource(wiki, targetSource, {
                llm,
                resume: true,
                images: fallbackMedia?.images ?? [],
                mediaWarnings: fallbackMedia?.warnings ?? [],
                alignmentBackend: this.getAlignmentBackend(),
                provider: job.provider,
                model: job.model,
                onProgress,
              })
            }
          } else if (isDocument) {
            if (typeof this.getDocument !== 'function') throw new Error('未配置直读文档准备器')
            onProgress({ percent: 2, phase: item.kind === 'scroll' ? '读取 Scrollcase 内嵌数据' : '读取 PDF 原文件' })
            const document = await this.getDocument(targetSource, { provider: job.provider, model: job.model })
            result = await ingestSource(wiki, targetSource, {
              llm,
              resume: true,
              text: document.text,
              identity: document.identity,
              pageMap: document.pageMap,
              images: document.images ?? [],
              mediaWarnings: document.mediaWarnings ?? [],
              alignmentBackend: this.getAlignmentBackend(),
              provider: job.provider,
              model: job.model,
              onProgress,
            })
          } else {
            result = await ingestSource(wiki, targetSource, {
              llm,
              resume: true,
              images: media?.images ?? [],
              mediaWarnings: media?.warnings ?? [],
              alignmentBackend: this.getAlignmentBackend(),
              provider: job.provider,
              model: job.model,
              onProgress,
            })
          }
          if (cancelRequested) {
            const err = new Error('已取消')
            err.code = 'INGEST_CANCELLED'
            throw err
          }
          item.percent = 100
          if (isNote) {
            if (result?.status === 'failed') throw new Error(result.error || '笔记同步失败')
            item.claims = result.claimIds?.length ?? result.claims ?? 0
            item.llmCalls = result.llmCalls ?? 0
            item.parsed = item.claims
            item.warning = result.zeroClaimWarning ?? null
            const skippedStatus = ['clean', 'renamed', 'throttled', 'detached', 'missing', 'cancelled']
            item.status = skippedStatus.includes(result.status) ? 'skipped' : 'done'
            item.phase = skippedStatus.includes(result.status)
              ? (result.status === 'clean' || result.status === 'renamed' ? '内容未变，已跳过' : `已完成（${result.status}）`)
              : (item.claims === 0 ? '完成（0 条断言）' : '完成')
          } else {
            item.claims = result.claims ?? 0
            item.llmCalls = result.llmCalls ?? 0
            item.parsed = result.parsed ?? 0
            item.writeErrors = (result.writeErrors ?? []).length
            item.warning = result.zeroClaimWarning ?? null
            item.diagnostics = result.extractDiagnostics ?? null
            item.mediaWarnings = result.media?.warnings ?? []
            item.mediaImages = result.media?.images ?? 0
            item.status = result.status === 'skipped' ? 'skipped' : 'done'
            item.phase = result.status === 'skipped'
              ? '内容未变，已跳过'
              : (item.claims === 0 ? '完成（0 条断言）' : '完成')
          }
        } catch (err) {
          if (err.code === 'INGEST_CANCELLED') {
            job.cancelRequested = true
            cancelled = true
            item.status = 'cancelled'
            item.phase = '已取消'
            break
          }
          item.status = 'failed'
          item.error = err.message
          item.phase = '失败'
        }
        refreshCounts(job)
        this.save(job)
      }
      for (const item of job.items) {
        if (item.status === 'queued') {
          item.status = 'cancelled'
          item.phase = '已取消'
        }
        if (item.status === 'running' && cancelled) {
          item.status = 'cancelled'
          item.phase = '已取消'
        }
      }
      refreshCounts(job)
      if (cancelled) {
        job.status = 'cancelled'
      } else {
        job.status = job.failed > 0 ? 'completed_with_errors' : 'completed'
        if (job.done > 0 && this.shouldAutoRender()) {
          try {
            const { afterIngest } = await import('./hooks.js')
            await afterIngest(new Wiki(this.vaultRoot), { status: 'ok' })
            job.rendered = true
          } catch (err) {
            job.renderError = err.message
          }
        }
      }
    } catch (err) {
      job.status = 'failed'
      job.error = err.message
    } finally {
      this.save(job)
    }
  }

  cancel(id) {
    const job = this.get(id)
    if (!job) throw new Error('任务不存在')
    if (job.status === 'running' || job.status === 'queued') {
      job.cancelRequested = true
      job.status = job.status === 'running' ? 'cancelling' : 'cancelled'
      for (const item of job.items) {
        if (item.status === 'queued') {
          item.status = 'cancelled'
          item.phase = '已取消'
        }
      }
    } else {
      throw new Error('任务已经结束，不能取消：' + job.status)
    }
    this.save(job)
    return job
  }

  /** 重试失败项：只为 failed 的源新建一个批次。 */
  retry(id) {
    const job = this.get(id)
    if (!job) throw new Error('任务不存在')
    const sources = job.items.filter((i) => i.status === 'failed').map((i) => ({ source: i.source, kind: i.kind ?? 'source' }))
    if (!sources.length) throw new Error('这个任务没有失败项')
    return this.start(sources, { sessionId: job.sessionId, provider: job.provider, model: job.model })
  }

  /** 续跑中断/取消/部分失败的批次：未完成项重新排队，已完成项不动。 */
  resume(id) {
    const job = this.get(id)
    if (!job) throw new Error('任务不存在')
    if (job.status === 'running' || job.status === 'queued') throw new Error('任务正在运行或排队中')
    let requeued = 0
    for (const item of job.items) {
      if (['interrupted', 'failed', 'cancelled', 'queued'].includes(item.status)) {
        item.status = 'queued'
        item.percent = 0
        item.phase = '排队中'
        item.error = null
        requeued++
      }
    }
    if (!requeued) throw new Error('没有未完成的项可以续跑')
    job.cancelRequested = false
    refreshCounts(job)
    job.failed = 0
    job.status = 'queued'
    this.save(job)
    this.schedule(job)
    return job
  }

  clearFinished() {
    for (const job of this.list()) {
      if (['completed', 'completed_with_errors', 'cancelled', 'interrupted', 'failed'].includes(job.status)) {
        try { fs.unlinkSync(path.join(this.dir, `${job.id}.json`)) } catch { /* ignore */ }
      }
    }
    return this.list()
  }
}

const TERMINAL_STATUSES = new Set(['done', 'skipped', 'failed', 'cancelled', 'interrupted'])

/** 给 Agent/子代理用的紧凑进度摘要：按 groupSize（默认 10）分组，避免返回整份 item 列表。 */
export function summarizeJob(job, { groupSize = 10 } = {}) {
  if (!job) return null
  const items = Array.isArray(job.items) ? job.items : []
  const size = Math.max(1, Number(groupSize) || 10)
  const count = (status) => items.filter((item) => item.status === status).length
  const groups = []
  for (let start = 0; start < items.length; start += size) {
    const slice = items.slice(start, start + size)
    const statusCount = (status) => slice.filter((item) => item.status === status).length
    groups.push({
      index: groups.length + 1,
      from: start + 1,
      to: start + slice.length,
      total: slice.length,
      done: statusCount('done'),
      skipped: statusCount('skipped'),
      failed: statusCount('failed'),
      running: statusCount('running'),
      queued: statusCount('queued'),
      cancelled: statusCount('cancelled'),
      claims: slice.reduce((sum, item) => sum + (Number(item.claims) || 0), 0),
      complete: slice.every((item) => TERMINAL_STATUSES.has(item.status)),
      firstSource: slice[0]?.source ?? null,
      lastSource: slice[slice.length - 1]?.source ?? null,
    })
  }
  const currentItem = items.find((item) => item.status === 'running') ?? null
  const finished = items.filter((item) => TERMINAL_STATUSES.has(item.status)).length
  return {
    id: job.id,
    status: job.status,
    total: items.length,
    done: count('done'),
    skipped: count('skipped'),
    failed: count('failed'),
    cancelled: count('cancelled'),
    interrupted: count('interrupted'),
    running: count('running'),
    queued: count('queued'),
    finished,
    percent: items.length ? Math.round((finished / items.length) * 100) : 0,
    current: currentItem ? { source: currentItem.source, kind: currentItem.kind ?? 'source', phase: currentItem.phase, percent: currentItem.percent } : null,
    counts: {
      source: items.filter((item) => (item.kind ?? 'source') === 'source').length,
      note: items.filter((item) => item.kind === 'note').length,
      pdf: items.filter((item) => item.kind === 'pdf').length,
      scroll: items.filter((item) => item.kind === 'scroll').length,
      material: items.filter((item) => item.kind === 'material').length,
    },
    groups,
    createdAt: job.createdAt ?? null,
    updatedAt: job.updatedAt ?? null,
    sessionId: job.sessionId ?? null,
    provider: job.provider ?? null,
    model: job.model ?? null,
    error: job.error ?? null,
  }
}

/** 等待任务到终态或超时（供 wiki_jobs wait / 子代理轮询使用）；不改变任务状态。 */
export async function waitForJob(queue, id, { timeoutMs = 30000, pollMs = 500, groupSize = 10 } = {}) {
  const deadline = Date.now() + Math.max(1000, Math.min(300000, Number(timeoutMs) || 30000))
  let job = queue.get(id)
  if (!job) throw new Error('任务不存在：' + id)
  const terminal = new Set(['completed', 'completed_with_errors', 'cancelled', 'interrupted', 'failed'])
  while (!terminal.has(job.status) && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, Math.min(pollMs, Math.max(100, deadline - Date.now()))))
    job = queue.get(id)
    if (!job) throw new Error('任务不存在：' + id)
  }
  return { job, summary: summarizeJob(job, { groupSize }), timedOut: !terminal.has(job.status) }
}

function readJson(file) {
  try {
    if (!fs.existsSync(file)) return null
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch { return null }
}

function writeJson(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, null, 2), 'utf8')
}
