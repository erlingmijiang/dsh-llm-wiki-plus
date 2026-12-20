// 摄入模型解析优先级回归（v0.1.26）：
// 显式单次传参 > 会话实时模型 > 设置备用（ingestModel）> null（DSH 默认）。
import test from 'node:test'
import assert from 'node:assert/strict'

import { resolveIngestModel } from '../model-resolution.js'

const A = { provider: 'aliyun', model: 'qwen4-max' }
const B = { provider: 'company', model: 'minimax-m4' }
const C = { provider: 'kimi-coding', model: 'k3.1-pro' }

test('优先级：显式 > 会话 > 备用', () => {
  assert.deepEqual(resolveIngestModel(A, B, C), A)
  assert.deepEqual(resolveIngestModel(null, B, C), B)
  assert.deepEqual(resolveIngestModel(null, null, C), C)
  assert.equal(resolveIngestModel(null, null, null), null)
})

test('非法形状跳过：缺键/空串/非对象落到下一级', () => {
  assert.deepEqual(resolveIngestModel({ provider: 'x' }, B, C), B)
  assert.deepEqual(resolveIngestModel({ provider: ' ', model: 'm' }, B, C), B)
  assert.deepEqual(resolveIngestModel('aliyun::qwen4-max', B, C), B)
  assert.deepEqual(resolveIngestModel(null, { provider: 'x', model: '' }, C), C)
  assert.equal(resolveIngestModel(undefined, undefined, undefined), null)
})

test('trim：provider/model 两侧空白被规范化', () => {
  assert.deepEqual(resolveIngestModel({ provider: ' aliyun ', model: ' qwen4-max ' }, null, null), A)
})
