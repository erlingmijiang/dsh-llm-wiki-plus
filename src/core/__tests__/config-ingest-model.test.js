// ingestModel 设置字段回归（v0.1.25）：
// 摄入默认模型 {provider,model}|null；显式单次传参优先；非法形状归一为 null。
import test from 'node:test'
import assert from 'node:assert/strict'

import { DEFAULT_SETTINGS, normalizeSettings, sanitizeSettingsPatch } from '../config-repair.js'

test('ingestModel：合法对象保留、非法形状归一 null、白名单接受', () => {
  assert.equal(DEFAULT_SETTINGS.ingestModel, null)
  const ok = normalizeSettings({ ingestModel: { provider: 'aliyun', model: 'qwen4-max' } })
  assert.deepEqual(ok.settings.ingestModel, { provider: 'aliyun', model: 'qwen4-max' })
  assert.deepEqual(normalizeSettings({ ingestModel: { provider: 'x' } }).settings.ingestModel, null)
  assert.deepEqual(normalizeSettings({ ingestModel: 'aliyun::qwen4-max' }).settings.ingestModel, null)
  assert.deepEqual(normalizeSettings({ ingestModel: { provider: ' ', model: 'm' } }).settings.ingestModel, null)
  assert.deepEqual(normalizeSettings({}).settings.ingestModel, null)
})

test('ingestModel：sanitizeSettingsPatch 白名单放行并归一', () => {
  const patch = sanitizeSettingsPatch({ ingestModel: { provider: 'aliyun', model: 'qwen4-max' }, bogusField: 1 })
  assert.deepEqual(patch.patch.ingestModel, { provider: 'aliyun', model: 'qwen4-max' })
  assert.deepEqual(patch.rejected, ['bogusField'])
  const bad = sanitizeSettingsPatch({ ingestModel: { provider: 'aliyun' } })
  assert.equal(bad.patch.ingestModel, null)
})
