// 库根目录布局 + JSONL 读写。
// 不引入任何外部依赖；只读写文件系统，不做校验（校验在 ontology/claim 里）。

import fs from 'node:fs'
import path from 'node:path'
import readline from 'node:readline'
import { createReadStream } from 'node:fs'

export const VAULT_DIRS = Object.freeze({
  NOTES: 'notes',
  SOURCES: 'sources',
  WIKI: 'wiki',
  DOT: '.wiki',
  CLAIMS: '.wiki/claims',
  PROPOSALS: '.wiki/ontology-proposals',
  INGEST_PROGRESS: '.wiki/ingest-progress',
  REVIEW: '.wiki/review',
  HISTORY: '.wiki/history',
})

export function vaultPaths(vaultRoot) {
  return {
    root: vaultRoot,
    purpose: path.join(vaultRoot, 'purpose.md'),
    schema: path.join(vaultRoot, 'schema.md'),
    notes: path.join(vaultRoot, 'notes'),
    sources: path.join(vaultRoot, 'sources'),
    // 旧版路径只用于兼容读取；ensureVault 不再创建 raw/ 与 raw/assets。
    raw: path.join(vaultRoot, 'raw'),
    rawSources: path.join(vaultRoot, 'raw/sources'),
    rawAssets: path.join(vaultRoot, 'raw/assets'),
    wiki: path.join(vaultRoot, 'wiki'),
    dot: path.join(vaultRoot, '.wiki'),
    ontology: path.join(vaultRoot, '.wiki/ontology.yaml'),
    ontologyProposals: path.join(vaultRoot, '.wiki/ontology-proposals'),
    claims: path.join(vaultRoot, '.wiki/claims'),
    entities: path.join(vaultRoot, '.wiki/entities.jsonl'),
    indexDb: path.join(vaultRoot, '.wiki/index.sqlite'),
    ingestProgress: path.join(vaultRoot, '.wiki/ingest-progress'),
    review: path.join(vaultRoot, '.wiki/review'),
    history: path.join(vaultRoot, '.wiki/history'),
    config: path.join(vaultRoot, '.wiki/config.json'),
  }
}

/** 确保 vault 骨架存在（只创建目录，不覆盖任何已有文件）。 */
export function ensureVault(vaultRoot) {
  const P = vaultPaths(vaultRoot)
  for (const rel of Object.values(VAULT_DIRS)) {
    fs.mkdirSync(path.join(vaultRoot, rel), { recursive: true })
  }
  if (!fs.existsSync(P.entities)) fs.writeFileSync(P.entities, '')
  return P
}

/** 以「年/月」分片写断言：.wiki/claims/YYYY/MM/<id>.jsonl */
export function claimShardPath(vaultRoot, claimId, isoTime) {
  const d = new Date(isoTime || Date.now())
  const yyyy = d.getUTCFullYear()
  const mm = String(d.getUTCMonth() + 1).padStart(2, '0')
  return path.join(vaultRoot, '.wiki', 'claims', String(yyyy), mm, `${claimId}.jsonl`)
}

/** 追加一行 JSONL（不会读旧文件；目录不存在则创建）。 */
export function appendJsonl(filePath, record) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true })
  fs.appendFileSync(filePath, JSON.stringify(record) + '\n', 'utf8')
}

/** 流式读 JSONL（逐行回调），跳过空行。 */
export async function readJsonl(filePath, onRecord) {
  if (!fs.existsSync(filePath)) return
  const rl = readline.createInterface({
    input: createReadStream(filePath, { encoding: 'utf8' }),
    crlfDelay: Infinity,
  })
  let lineNo = 0
  for await (const line of rl) {
    lineNo++
    const trimmed = line.trim()
    if (!trimmed) continue
    try {
      const obj = JSON.parse(trimmed)
      await onRecord(obj, lineNo)
    } catch (err) {
      err.message = `${filePath}:${lineNo} JSON 解析失败：${err.message}`
      throw err
    }
  }
}

/** 遍历 .wiki/claims 下所有 .jsonl 文件（按路径字典序）。 */
export function listClaimShards(vaultRoot) {
  const base = path.join(vaultRoot, '.wiki', 'claims')
  if (!fs.existsSync(base)) return []
  const out = []
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) walk(full)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) out.push(full)
    }
  }
  walk(base)
  out.sort()
  return out
}

/** 读 entities.jsonl（同步，全量；M0 规模够用）。 */
export function readEntities(vaultRoot) {
  const P = vaultPaths(vaultRoot)
  if (!fs.existsSync(P.entities)) return []
  const text = fs.readFileSync(P.entities, 'utf8')
  return text.split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
}

/** 以覆盖方式重写 entities.jsonl（M0 阶段：小库全量；后续改增量）。 */
export function writeEntities(vaultRoot, entities) {
  const P = vaultPaths(vaultRoot)
  fs.mkdirSync(path.dirname(P.entities), { recursive: true })
  const body = entities.map((e) => JSON.stringify(e)).join('\n') + (entities.length ? '\n' : '')
  fs.writeFileSync(P.entities, body, 'utf8')
}

/** 读取库级配置；不存在返回空对象。 */
export function readVaultConfig(vaultRoot) {
  const P = vaultPaths(vaultRoot)
  if (!fs.existsSync(P.config)) return {}
  return JSON.parse(fs.readFileSync(P.config, 'utf8'))
}

/** 写库级配置（合并）。 */
export function writeVaultConfig(vaultRoot, patch) {
  const P = vaultPaths(vaultRoot)
  const cur = readVaultConfig(vaultRoot)
  const next = { ...cur, ...patch }
  fs.mkdirSync(path.dirname(P.config), { recursive: true })
  fs.writeFileSync(P.config, JSON.stringify(next, null, 2), 'utf8')
  return next
}
