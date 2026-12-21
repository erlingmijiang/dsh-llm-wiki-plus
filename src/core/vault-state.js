// 共享增量状态：每个 vault 在宿主进程内只加载一次 claim/实体真相，
// 后续写入与读取走内存索引 write-through，避免逐条重读全部分片。
// JSONL 仍是唯一真相；重启/重载从磁盘重建；外部直接 append 会触发失效。

import path from 'node:path'
import fs from 'node:fs'
import {
  vaultPaths,
  listClaimShards,
  readJsonl,
  appendJsonlRaw,
  claimShardPath,
  readEntities,
  appendEntity,
  addFileMutationListener,
} from './store.js'

const ACTIVE_STATUSES = new Set(['asserted', 'contested'])
const states = new Map()

function normalizeRoot(vaultRoot) {
  return path.resolve(String(vaultRoot ?? ''))
}

function dedupKeyOf(claim) {
  return `${claim.s}\u0000${claim.p}\u0000${JSON.stringify(claim.o ?? null)}\u0000${JSON.stringify(claim.q ?? null)}`
}

function spKeyOf(claim) {
  return `${claim.s}\u0000${claim.p}`
}

function spoKeyOf(claim) {
  return `${claim.s}\u0000${claim.p}\u0000${JSON.stringify(claim.o ?? null)}`
}

function canonicalKeyOf(value) {
  return String(value ?? '').normalize('NFKC').trim().toLowerCase()
}

function normalizeEntityKey(value) {
  return String(value ?? '')
    .toLowerCase()
    .replace(/[\s_\-–—·.,，。、/\\()（）[\]【】:：;；'"“”‘’]+/g, '')
    .trim()
}

function entityKeys(entity) {
  return [entity?.canonical, ...(entity?.aliases ?? [])]
    .map((value) => canonicalKeyOf(value))
    .filter(Boolean)
}

function findFirstIndexed(map, keys) {
  for (const key of keys) {
    const id = map.get(key)
    if (id) return id
  }
  return null
}

class EntityState {
  constructor(vaultRoot) {
    this.vaultRoot = vaultRoot
    this.refresh()
  }

  refresh() {
    const list = readEntities(this.vaultRoot)
    this.list = list
    this.byId = new Map()
    this.objects = {}
    for (const entity of list) {
      if (!entity?.id) continue
      this.byId.set(entity.id, entity)
      this.objects[entity.id] = entity
    }
    this.rebuildIndexes()
  }

  rebuildIndexes() {
    this.lowerIndex = new Map()
    this.normIndex = new Map()
    this.nameOwners = new Map()
    for (const entity of this.byId.values()) {
      this.addIndexes(entity)
    }
  }

  addIndexes(entity) {
    const id = entity.id
    const canonicalLower = String(entity.canonical ?? '').toLowerCase()
    if (canonicalLower && !this.lowerIndex.has(canonicalLower)) this.lowerIndex.set(canonicalLower, id)
    const canonicalNorm = normalizeEntityKey(entity.canonical)
    if (canonicalNorm && !this.normIndex.has(canonicalNorm)) this.normIndex.set(canonicalNorm, id)
    for (const alias of entity.aliases ?? []) {
      const lower = String(alias ?? '').toLowerCase()
      if (lower && !this.lowerIndex.has(lower)) this.lowerIndex.set(lower, id)
      const norm = normalizeEntityKey(alias)
      if (norm && !this.normIndex.has(norm)) this.normIndex.set(norm, id)
    }
    for (const key of entityKeys(entity)) {
      if (!this.nameOwners.has(key)) this.nameOwners.set(key, new Set())
      this.nameOwners.get(key).add(id)
    }
  }

  removeIndexes(entity) {
    const id = entity.id
    const removeIfOwned = (map, key) => {
      if (map.get(key) === id) map.delete(key)
    }
    const canonicalLower = String(entity.canonical ?? '').toLowerCase()
    removeIfOwned(this.lowerIndex, canonicalLower)
    removeIfOwned(this.normIndex, normalizeEntityKey(entity.canonical))
    for (const alias of entity.aliases ?? []) {
      removeIfOwned(this.lowerIndex, String(alias ?? '').toLowerCase())
      removeIfOwned(this.normIndex, normalizeEntityKey(alias))
    }
    for (const key of entityKeys(entity)) {
      const owners = this.nameOwners.get(key)
      if (!owners) continue
      owners.delete(id)
      if (!owners.size) this.nameOwners.delete(key)
    }
  }

  find(ref) {
    if (typeof ref !== 'string' || !ref.trim()) return null
    if (this.byId.has(ref)) return ref
    const canonical = (ref.startsWith('ent_') ? ref.slice(4).replace(/[_-]+/g, ' ') : ref).trim() || ref
    const lower = canonical.toLowerCase()
    const norm = normalizeEntityKey(canonical)
    if (this.lowerIndex.has(lower)) return this.lowerIndex.get(lower)
    if (norm && this.normIndex.has(norm)) return this.normIndex.get(norm)
    return null
  }

  upsert(entity, { skipUniqueness = false } = {}) {
    if (!entity?.id || !entity?.canonical || !entity?.type) {
      throw new Error('实体必须有 id / canonical / type')
    }
    const old = this.byId.get(entity.id) ?? null
    const next = {
      aliases: [],
      disambig: [],
      created: new Date().toISOString().slice(0, 10),
      ...entity,
    }
    const newKeys = entityKeys(next)
    const conflicts = []
    if (!skipUniqueness) {
      for (const key of newKeys) {
        const owners = this.nameOwners.get(key)
        if (!owners) continue
        for (const ownerId of owners) {
          if (ownerId === next.id) continue
          conflicts.push(`canonical/alias "${key}" 同时映射到 ${ownerId} 与 ${next.id}`)
        }
      }
    }
    if (conflicts.length) {
      const err = new Error(`canonical 冲突：${conflicts.join('；')}`)
      err.code = 'CANONICAL'
      throw err
    }
    if (old) this.removeIndexes(old)
    appendEntity(this.vaultRoot, next)
    this.list = readEntities(this.vaultRoot)
    this.byId.set(next.id, next)
    this.objects[next.id] = next
    this.addIndexes(next)
    return next
  }

  sync() {
    const latest = readEntities(this.vaultRoot)
    if (latest === this.list) return
    this.refresh()
  }
}

export class VaultState {
  constructor(vaultRoot) {
    this.root = normalizeRoot(vaultRoot)
    this.P = vaultPaths(this.root)
    this.entityState = null
    this.claimsLoaded = false
    this.loadingClaims = null
    this.claimsById = new Map()
    this.shardFileById = new Map()
    this.assertedBySP = new Map()
    this.assertedBySPO = new Map()
    this.assertedGroups = new Map()
    this.activeBySPOQ = new Map()
    this.claimsList = null
    this.dirtyEntities = new Set()
    this.mutex = Promise.resolve()
    this.pageHashes = new Map()
    this.renderedOnce = false
    this.claimsFingerprint = null
  }

  entities() {
    if (!this.entityState) this.entityState = new EntityState(this.root)
    else this.entityState.sync()
    return this.entityState.objects
  }

  entityList() {
    if (!this.entityState) this.entityState = new EntityState(this.root)
    else this.entityState.sync()
    return this.entityState.list
  }

  findEntityRef(ref) {
    if (!this.entityState) this.entityState = new EntityState(this.root)
    else this.entityState.sync()
    return this.entityState.find(ref)
  }

  upsertEntity(entity, options = {}) {
    if (!this.entityState) this.entityState = new EntityState(this.root)
    else this.entityState.sync()
    const saved = this.entityState.upsert(entity, options)
    this.dirtyEntities.add(saved.id)
    return saved
  }

  async ensureClaimsLoaded() {
    if (this.claimsLoaded) {
      // 外部直接写入新分片会改变目录 mtime：检测到后重建缓存（插件自身写入后已刷新指纹）。
      if (this.claimsFingerprint === this.directoryFingerprint()) return this
      this.claimsLoaded = false
      this.claimsList = null
      this.claimsById.clear()
      this.shardFileById.clear()
      this.assertedBySP.clear()
      this.assertedBySPO.clear()
      this.activeBySPOQ.clear()
    }
    if (!this.loadingClaims) {
      this.loadingClaims = this.loadClaims().finally(() => { this.loadingClaims = null })
    }
    await this.loadingClaims
    return this
  }

  async loadClaims() {
    this.claimsById.clear()
    this.shardFileById.clear()
    this.assertedBySP.clear()
    this.assertedBySPO.clear()
    this.assertedGroups.clear()
    this.activeBySPOQ.clear()
    this.claimsList = null
    const shards = listClaimShards(this.root)
    for (const file of shards) {
      await readJsonl(file, (rec) => {
        if (!rec?.id) return
        const prev = this.claimsById.get(rec.id)
        if (!prev || String(rec.t?.asserted_at) > String(prev.t?.asserted_at)) {
          this.claimsById.set(rec.id, rec)
          this.shardFileById.set(rec.id, file)
        }
      })
    }
    for (const rec of this.claimsById.values()) this.indexClaim(rec)
    this.claimsLoaded = true
    this.claimsFingerprint = this.directoryFingerprint()
  }

  directoryFingerprint() {
    const base = this.P.claims
    const rows = []
    const walk = (dir) => {
      let stat
      try { stat = fs.statSync(dir) } catch { return }
      rows.push(`${dir}:${stat.mtimeMs}`)
      if (!stat.isDirectory()) return
      let entries = []
      try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
      for (const entry of entries) {
        if (entry.isDirectory()) walk(path.join(dir, entry.name))
      }
    }
    walk(base)
    return rows.join('|')
  }

  async withLock(fn) {
    const prev = this.mutex
    let release
    this.mutex = new Promise((resolve) => { release = resolve })
    await prev
    try { return await fn() } finally { release() }
  }

  indexClaim(claim) {
    if (!claim) return
    if (claim.status === 'asserted') {
      const key = spKeyOf(claim)
      if (!this.assertedBySP.has(key)) this.assertedBySP.set(key, new Set())
      this.assertedBySP.get(key).add(claim.id)
      const spo = spoKeyOf(claim)
      if (!this.assertedBySPO.has(spo)) this.assertedBySPO.set(spo, new Set())
      this.assertedBySPO.get(spo).add(claim.id)
      const groupKey = spKeyOf(claim)
      if (!this.assertedGroups.has(groupKey)) this.assertedGroups.set(groupKey, new Map())
      const groups = this.assertedGroups.get(groupKey)
      const objectKey = JSON.stringify(claim.o ?? null)
      if (!groups.has(objectKey)) groups.set(objectKey, new Set())
      groups.get(objectKey).add(claim.id)
    }
    if (ACTIVE_STATUSES.has(claim.status)) {
      const key = dedupKeyOf(claim)
      if (!this.activeBySPOQ.has(key)) this.activeBySPOQ.set(key, new Set())
      this.activeBySPOQ.get(key).add(claim.id)
    }
  }

  unindexClaim(claim) {
    if (!claim) return
    const sp = spKeyOf(claim)
    const spSet = this.assertedBySP.get(sp)
    if (spSet) {
      spSet.delete(claim.id)
      if (!spSet.size) this.assertedBySP.delete(sp)
    }
    const spo = spoKeyOf(claim)
    const spoSet = this.assertedBySPO.get(spo)
    if (spoSet) {
      spoSet.delete(claim.id)
      if (!spoSet.size) this.assertedBySPO.delete(spo)
    }
    const groups = this.assertedGroups.get(sp)
    if (groups) {
      const objectKey = JSON.stringify(claim.o ?? null)
      const objectSet = groups.get(objectKey)
      if (objectSet) {
        objectSet.delete(claim.id)
        if (!objectSet.size) groups.delete(objectKey)
      }
      if (!groups.size) this.assertedGroups.delete(sp)
    }
    const dk = dedupKeyOf(claim)
    const dkSet = this.activeBySPOQ.get(dk)
    if (dkSet) {
      dkSet.delete(claim.id)
      if (!dkSet.size) this.activeBySPOQ.delete(dk)
    }
  }

  setClaim(claim, { file = null, markDirty = true } = {}) {
    const old = this.claimsById.get(claim.id)
    if (old) this.unindexClaim(old)
    this.claimsById.set(claim.id, claim)
    if (file) this.shardFileById.set(claim.id, file)
    this.indexClaim(claim)
    this.claimsList = null
    if (markDirty) {
      for (const rec of [old, claim]) {
        if (!rec) continue
        if (typeof rec.s === 'string' && rec.s.startsWith('ent_')) this.dirtyEntities.add(rec.s)
        if (typeof rec.o === 'string' && rec.o.startsWith('ent_')) this.dirtyEntities.add(rec.o)
      }
    }
    return claim
  }

  writeClaim(record, { file = null, markDirty = true } = {}) {
    const targetFile = file
      ?? this.shardFileById.get(record.id)
      ?? claimShardPath(this.root, record.id, record.t?.asserted_at)
    appendJsonlRaw(targetFile, record)
    this.setClaim(record, { file: targetFile, markDirty })
    this.claimsFingerprint = this.directoryFingerprint()
    return record
  }

  markDirtyEntity(id) {
    if (typeof id === 'string' && id) this.dirtyEntities.add(id)
  }

  consumeDirtyEntities() {
    const ids = [...this.dirtyEntities]
    this.dirtyEntities.clear()
    return ids
  }

  getClaim(id) {
    return this.claimsById.get(id) ?? null
  }

  getShardFile(id) {
    return this.shardFileById.get(id) ?? null
  }

  allClaims() {
    if (!this.claimsLoaded) return null
    if (!this.claimsList) this.claimsList = [...this.claimsById.values()]
    return this.claimsList
  }

  async loadAllClaims() {
    await this.ensureClaimsLoaded()
    return this.allClaims()
  }

  assertedForSP(s, p) {
    const set = this.assertedBySP.get(`${s}\u0000${p}`)
    if (!set || !set.size) return []
    const out = []
    for (const id of set) {
      const claim = this.claimsById.get(id)
      if (claim && claim.status === 'asserted') out.push(claim)
    }
    return out
  }

  assertedForSPO(claim) {
    const set = this.assertedBySPO.get(spoKeyOf(claim))
    if (!set || !set.size) return []
    const out = []
    for (const id of set) {
      const rec = this.claimsById.get(id)
      if (rec && rec.status === 'asserted') out.push(rec)
    }
    return out
  }

  /** 只返回同 (s,p) 但宾语不同的 asserted 断言集合（冲突检测 O(不同宾语组数)）。 */
  conflictingAsserted(claim) {
    const groups = this.assertedGroups.get(`${claim.s}\u0000${claim.p}`)
    if (!groups || !groups.size) return []
    const objectKey = JSON.stringify(claim.o ?? null)
    if (groups.size === 1 && groups.has(objectKey)) return []
    const out = []
    for (const [key, set] of groups) {
      if (key === objectKey) continue
      for (const id of set) {
        const rec = this.claimsById.get(id)
        if (rec && rec.status === 'asserted') out.push(rec)
      }
    }
    return out
  }

  activeForSPOQ(claim) {
    const set = this.activeBySPOQ.get(dedupKeyOf(claim))
    if (!set || !set.size) return []
    const out = []
    for (const id of set) {
      const rec = this.claimsById.get(id)
      if (rec && ACTIVE_STATUSES.has(rec.status)) out.push(rec)
    }
    return out
  }

  activeDedupFor(claim) {
    return this.activeForSPOQ(claim)[0] ?? null
  }

  liveClaims() {
    if (!this.claimsLoaded) return []
    return this.allClaims().filter((claim) => ACTIVE_STATUSES.has(claim.status))
  }
}

export function getVaultState(vaultRoot) {
  const root = normalizeRoot(vaultRoot)
  let state = states.get(root)
  if (!state) {
    state = new VaultState(root)
    states.set(root, state)
  }
  return state
}

export function invalidateVaultState(vaultRoot) {
  const root = normalizeRoot(vaultRoot)
  states.delete(root)
}

export function invalidateAllVaultStates() {
  states.clear()
}

// 外部代码绕过状态直接 append claim 文件时，自动丢弃缓存，下一次调用重新从盘上加载。
addFileMutationListener((filePath) => {
  const full = path.resolve(String(filePath ?? ''))
  if (full.endsWith(`${path.sep}.wiki${path.sep}entities.jsonl`)) {
    const marker = `${path.sep}.wiki${path.sep}entities.jsonl`
    const index = full.indexOf(marker)
    if (index >= 0) invalidateVaultState(full.slice(0, index))
    return
  }
  const marker = `${path.sep}.wiki${path.sep}claims${path.sep}`
  const index = full.indexOf(marker)
  if (index < 0) return
  invalidateVaultState(full.slice(0, index))
})
