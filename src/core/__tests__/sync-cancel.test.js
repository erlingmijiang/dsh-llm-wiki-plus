import test from 'node:test'
import assert from 'node:assert/strict'
import { handleApi } from '../../../index.js'

test('Host API：cancelNoteSync 设置取消标记并中止当前批量同步', async () => {
  let aborted = false
  globalThis.__dshLlmWikiPlusLifecycle = {
    disposers: [],
    noteSync: {
      running: true,
      status: 'running',
      total: 3,
      done: 1,
      failed: 0,
      current: null,
      cancelRequested: false,
      controller: { abort() { aborted = true } },
    },
  }
  try {
    const cancelled = await handleApi({}, 'cancelNoteSync', {})
    assert.equal(cancelled.cancelled, true)
    assert.equal(aborted, true)
    const status = await handleApi({}, 'noteSyncStatus', {})
    assert.equal(status.cancelRequested, true)
    assert.equal(status.status, 'cancelling')
    assert.equal(status.running, true)

    globalThis.__dshLlmWikiPlusLifecycle.noteSync.running = false
    const after = await handleApi({}, 'cancelNoteSync', {})
    assert.equal(after.cancelled, false)
  } finally {
    delete globalThis.__dshLlmWikiPlusLifecycle
  }
})
