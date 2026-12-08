// 插件本地的外部检索/深研凭据存储。
// 背景：DSH Host 插件上下文不暴露 credentials 服务（ctx.get/ctx.credentials 均为 undefined），
// 因此优先读环境变量，其次读本文件（0600，仅当前用户可读），且不写日志、不回显明文。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const DSH_HOME = process.env.DSH_HOME
  || (process.env.HOME ? `${process.env.HOME}/.dsh` : null)
  || `${os.homedir()}/.dsh`
const DIR = path.join(DSH_HOME, 'dsh-llm-wiki-plus')
const FILE = path.join(DIR, 'credentials.json')

export function secretFilePath() { return FILE }

export function readSecret(ref) {
  if (!ref) return undefined
  const fromEnv = process.env[ref]
  if (typeof fromEnv === 'string' && fromEnv.trim()) return fromEnv.trim()
  try {
    const data = JSON.parse(fs.readFileSync(FILE, 'utf8'))
    const value = data?.[ref]
    return typeof value === 'string' && value.trim() ? value.trim() : undefined
  } catch {
    return undefined
  }
}

export function writeSecret(ref, value) {
  if (!ref) throw new Error('缺少凭据引用名')
  let data = {}
  try { data = JSON.parse(fs.readFileSync(FILE, 'utf8')) ?? {} } catch { data = {} }
  const text = String(value ?? '').trim()
  if (text) data[ref] = text
  else delete data[ref]
  fs.mkdirSync(DIR, { recursive: true })
  fs.writeFileSync(FILE, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
  try { fs.chmodSync(FILE, 0o600) } catch { /* Windows 上 chmod 仅尽力而为 */ }
  return { configured: Boolean(text) }
}

export function secretStatus(ref) {
  const value = readSecret(ref)
  return {
    configured: Boolean(value),
    masked: value ? `••••${String(value).slice(-4)}` : null,
  }
}
