// Studio 设置接口冒烟：验证认证、同源、模型保存与恢复原配置，不调用真实模型。
// 用法：node scripts/studio-settings-smoke.mjs http://127.0.0.1:<port>
import assert from 'node:assert/strict'

const origin = process.argv[2]
if (!origin) throw new Error('必须提供 DSH origin')
const base = origin.replace(/\/$/, '')
const tokenOf = (url) => new URL(url).searchParams.get('token')

async function api(action, payload = {}) {
  const response = await fetch(base + '/__dsh-llm-wiki/api-v1', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action, payload }),
  })
  const body = await response.json()
  if (!body.ok) throw new Error(`${action}: ${body.error}`)
  return body.result
}

const config = await api('getConfig')
const previous = config.settings
const settingsUrl = new URL(config.studioSettingsUrl)
assert.equal(settingsUrl.searchParams.get('view'), 'settings')
const token = tokenOf(config.studioSettingsUrl)
assert.ok(token)
const endpoint = base + '/__dsh-llm-wiki/studio-settings'

async function write(settings) {
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wiki-studio-token': token, origin: new URL(base).origin },
    body: JSON.stringify({ settings }),
  })
  const body = await response.json()
  if (!body.ok) throw new Error(body.error)
  return body.result
}

let changedTo = null
try {
  const missingToken = await fetch(endpoint)
  assert.equal(missingToken.status, 403)
  const authorized = await fetch(endpoint + '?token=' + encodeURIComponent(token))
  assert.equal(authorized.status, 200)
  const initial = await authorized.json()
  assert.equal(initial.ok, true)
  assert.ok(Array.isArray(initial.result.models))
  assert.ok(initial.result.models.length > 0, '至少应有一个 DSH 模型可供选择')

  const noTokenPost = await fetch(endpoint, { method: 'POST', headers: { 'content-type': 'application/json', origin: new URL(base).origin }, body: '{}' })
  assert.equal(noTokenPost.status, 403)
  const wrongOrigin = await fetch(endpoint, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-wiki-studio-token': token, origin: 'https://example.invalid' },
    body: '{}',
  })
  assert.equal(wrongOrigin.status, 403)
  assert.equal((await wrongOrigin.json()).code, 'STUDIO_ORIGIN')

  const current = previous.defaultModel
  const alternate = initial.result.models.find((m) => !current || m.provider !== current.provider || m.model !== current.model)
    ?? initial.result.models[0]
  changedTo = { provider: alternate.provider, model: alternate.model }
  const saved = await write({ ...previous, defaultModel: changedTo, unknownFieldMustBeIgnored: true })
  assert.deepEqual(saved.settings.defaultModel, changedTo)
  assert.equal(saved.settings.unknownFieldMustBeIgnored, undefined)
  const live = await api('getConfig')
  assert.deepEqual(live.settings.defaultModel, changedTo)

  console.log(JSON.stringify({
    ok: true,
    modelsAvailable: initial.result.models.length,
    changedFrom: current,
    changedTo,
    missingTokenStatus: missingToken.status,
    wrongOriginStatus: wrongOrigin.status,
    sharedConfigVerified: true,
  }, null, 2))
} finally {
  const restored = await write(previous)
  assert.deepEqual(restored.settings.defaultModel, previous.defaultModel ?? null)
  console.log('原设置已恢复')
}
