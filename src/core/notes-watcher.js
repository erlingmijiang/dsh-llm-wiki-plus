// notes/ 结构监听：事件只触发全量分类与索引对账，不调用 LLM，也不写真实笔记。

import fs from 'node:fs'
import path from 'node:path'
import { reconcileNotesIndex } from './notes-index.js'
import { classifyNotesTree, loadNotesPolicy } from './notes-policy.js'

/** 供 Studio 启动/打开库时直接调用的纯结构对账（只读 notes，只写 .wiki 索引）。 */
export function reconcileNotes(vaultRoot, options = {}) {
  const notesRoot = options.notesRoot ?? path.join(vaultRoot, 'notes')
  const policy = options.policy ?? loadNotesPolicy(vaultRoot)
  const classification = classifyNotesTree(notesRoot, policy)
  return reconcileNotesIndex(vaultRoot, classification, {
    policy,
    notesRoot,
    clean: options.clean,
    seq: options.seq,
  })
}

function normalizeDebounce(value) {
  const number = Number(value)
  return Number.isFinite(number) && number >= 0 ? number : 400
}

function errorDetails(error) {
  return {
    code: error?.code ?? 'ERROR',
    message: error?.message ?? String(error),
  }
}

export class NotesWatcher {
  constructor(vaultRoot, {
    notesRoot,
    debounceMs = 400,
    onChange,
    onError,
    policy,
  } = {}) {
    if (!vaultRoot) throw new TypeError('vaultRoot 必填')
    this.vaultRoot = path.resolve(vaultRoot)
    this.notesRoot = notesRoot
      ? (path.isAbsolute(notesRoot) ? path.normalize(notesRoot) : path.resolve(this.vaultRoot, notesRoot))
      : path.join(this.vaultRoot, 'notes')
    this.debounceMs = normalizeDebounce(debounceMs)
    this.onChange = typeof onChange === 'function' ? onChange : null
    this.onError = typeof onError === 'function' ? onError : null
    this.policy = policy

    this._started = false
    this._startPromise = null
    this._watcher = null
    this._timer = null
    this._scanTail = Promise.resolve()
    this._scanning = false
    this._pendingScans = 0
    this._scanCount = 0
    this._generation = 0
    this._watchState = 'stopped'
    this._watchError = null
    this._lastReason = null
    this._lastScanAt = null
    this._lastSummary = null
  }

  get status() {
    return {
      started: this._started,
      watching: Boolean(this._watcher),
      watchState: this._watchState,
      watchError: this._watchError ? { ...this._watchError } : null,
      scanning: this._scanning,
      queuedScans: Math.max(0, this._pendingScans - (this._scanning ? 1 : 0)),
      debouncePending: Boolean(this._timer),
      scans: this._scanCount,
      lastReason: this._lastReason,
      lastScanAt: this._lastScanAt,
    }
  }

  /** 幂等启动；初次对账完成后才建立 recursive watcher。 */
  async start() {
    if (this._startPromise) return this._startPromise
    if (this._started) return this._lastSummary

    const generation = ++this._generation
    this._started = true
    this._watchState = 'starting'
    this._watchError = null
    const starting = (async () => {
      try {
        return await this._queueScan('initial', generation)
      } catch (error) {
        if (this._generation === generation) {
          this._started = false
          this._watchState = 'error'
        }
        throw error
      }
    })()
    this._startPromise = starting
    try {
      return await starting
    } finally {
      if (this._startPromise === starting) this._startPromise = null
    }
  }

  /** 手动扫描始终可用；所有扫描经同一 Promise 队列串行执行。 */
  async scan(reason = 'manual') {
    return this._queueScan(String(reason || 'manual'), null)
  }

  _queueScan(reason, generation) {
    this._pendingScans += 1
    const execute = async () => {
      this._pendingScans -= 1
      // stop 后取消尚未开始的事件扫描；显式 scan 不受 watcher 生命周期限制。
      if (generation !== null && (!this._started || generation !== this._generation)) return null
      return this._scanNow(reason, generation)
    }
    const result = this._scanTail.then(execute)
    // 队列自身始终恢复，单次失败不会阻塞后续扫描；错误仍通过 result 返回给调用方。
    this._scanTail = result.catch(() => {})
    return result
  }

  async _scanNow(reason, generation) {
    this._scanning = true
    try {
      const reconciliation = reconcileNotes(this.vaultRoot, {
        notesRoot: this.notesRoot,
        policy: this.policy,
      })
      const summary = {
        ...reconciliation,
        reason,
        scan: ++this._scanCount,
        at: new Date().toISOString(),
      }
      this._lastReason = reason
      this._lastScanAt = summary.at
      this._lastSummary = summary

      const current = generation === null || (this._started && generation === this._generation)
      if (current && this._started && !this._watcher) this._openWatcher()
      if (current && this.onChange) {
        try {
          await this.onChange(summary)
        } catch (error) {
          this._reportError(error, { phase: 'onChange', reason })
        }
      }
      return summary
    } catch (error) {
      this._reportError(error, { phase: 'scan', reason, notesRoot: this.notesRoot })
      throw error
    } finally {
      this._scanning = false
    }
  }

  _scheduleChange() {
    if (!this._started) return
    if (this._timer) clearTimeout(this._timer)
    const generation = this._generation
    this._timer = setTimeout(() => {
      this._timer = null
      if (!this._started || generation !== this._generation) return
      // 定时器路径必须接住 rejection，避免形成未处理 Promise；onError 已在扫描内调用。
      this._queueScan('change', generation).catch(() => {})
    }, this.debounceMs)
  }

  _openWatcher() {
    if (!this._started || this._watcher) return

    try {
      if (!fs.statSync(this.notesRoot).isDirectory()) {
        const error = new Error(`notes 路径不是目录，已降级为仅手动扫描：${this.notesRoot}`)
        error.code = 'NOTES_ROOT_NOT_DIRECTORY'
        this._degradeWatcher('not-directory', error)
        return
      }
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const missing = new Error(`notes 目录不存在，已降级为仅手动扫描：${this.notesRoot}`)
        missing.code = 'NOTES_ROOT_MISSING'
        this._degradeWatcher('missing-root', missing)
      } else {
        this._degradeWatcher('unavailable', error)
      }
      return
    }

    let watcher
    try {
      watcher = fs.watch(this.notesRoot, { recursive: true }, () => {
        if (!this._started || this._watcher !== watcher) return
        this._scheduleChange()
      })
      this._watcher = watcher
      this._watchState = 'recursive'
      this._watchError = null
      watcher.on('error', (error) => {
        if (this._watcher !== watcher) return
        this._closeWatcher()
        this._degradeWatcher('error', error)
      })
    } catch (error) {
      try { watcher?.close() } catch { /* 已经失败的 watcher 无需额外处理 */ }
      this._watcher = null
      this._degradeWatcher('unavailable', error)
    }
  }

  _degradeWatcher(state, error) {
    this._watchState = state
    this._watchError = errorDetails(error)
    this._reportError(error, {
      phase: 'watch',
      notesRoot: this.notesRoot,
      degraded: true,
      scanAvailable: true,
    })
  }

  _reportError(error, context) {
    if (!this.onError) return
    try { this.onError(error, context) } catch { /* 错误回调不能打断扫描队列 */ }
  }

  _closeWatcher() {
    const watcher = this._watcher
    this._watcher = null
    if (!watcher) return
    try { watcher.close() } catch { /* close 幂等清理不覆盖原错误 */ }
  }

  async stop() {
    this._started = false
    this._generation += 1
    if (this._timer) {
      clearTimeout(this._timer)
      this._timer = null
    }
    this._closeWatcher()
    this._watchState = 'stopped'
    await this._scanTail
  }
}
