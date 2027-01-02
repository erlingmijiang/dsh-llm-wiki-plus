import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'

const root = path.resolve(import.meta.dirname, '..', '..', '..')

test('client 注册不再把 topTools 列为必需注入（DSH 0.3.0-rc.5 可激活）', () => {
  const client = fs.readFileSync(path.join(root, 'client.js'), 'utf8')
  const block = client.match(/name:\s*'dsh-llm-wiki-plus',([\s\S]*?)apply:/)
  assert.ok(block, '未找到 client 注册块')
  const inject = block[1].match(/inject:\s*\[([^\]]*)\]/)
  assert.ok(inject, '未找到 inject 声明')
  const deps = inject[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, '')).filter(Boolean)
  assert.deepEqual(deps, ['slots'])
  assert.ok(!deps.includes('topTools'))
  // 宿主提供 topTools 时仍能注册顶栏入口
  assert.match(client, /ctx\.get\('topTools'\)/)
  assert.match(client, /topTools\.register\(/)
})
