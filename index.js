// dsh-llm-wiki-plus — Host 半区。
// 注册 18 个 Agent 工具：search / assert / page / ontology / ingest / material / ask / review / health /
// verify / diff / compact / ingest_batch / jobs / lint / index / config / research。
// 数据面走 webServer 的本地 JSON 路由 /__dsh-llm-wiki/api，供 Client 面板使用。

import { openVault, Wiki } from './src/core/lib.js'
import { readVaultConfig, writeVaultConfig, ensureVault } from './src/core/store.js'
import { ingestSource, listInterrupted, chunkSource, ensureEntityForIngest } from './src/core/ingest-pipeline.js'
import { deepQuery, QUERY_TEMPLATES } from './src/core/query-templates.js'
import { afterWrite, afterIngest, afterSession, scheduledScan, manualHealthCheck } from './src/core/hooks.js'
import { pendingItems, accept, reject, defer, queueStats, enqueue, getItem, allItems, resumeItem, pageReviewItems, REVIEW_KINDS, REVIEW_SEVERITY } from './src/core/review-queue.js'
import { generateReviewInsight, readReviewInsight } from './src/core/review-insight.js'
import { makeIngestLlm, listAvailableModels, makeChatLlm, parseClaimsFromText } from './src/host/llm-adapter.js'
import { alignWithLangExtract } from './src/host/langextract-adapter.js'
import { IngestJobQueue, ingestSlot, ingestSlots, resetIngestSlots, summarizeJob, waitForJob } from './src/core/job-queue.js'
import { resolveIngestModel } from './src/core/model-resolution.js'
import { removeVaultEntry } from './src/core/vault-list.js'
import { planIntake, applyIntake, DEFAULT_MAX_FILES } from './src/core/source-intake.js'
import { lintVault } from './src/core/lint.js'
import { scanGaps } from './src/core/gap-scan.js'
import { scanKnowledgeHealth } from './src/core/knowledge-health.js'
import { searchRawEvidence } from './src/core/raw-search.js'
import { registerQuestion, ledgerSummary, getQuestion } from './src/core/question-ledger.js'
import {
  applyProfileBundle,
  buildProfileDraftPrompt,
  buildProfileTestPrompt,
  defaultProfile,
  exportProfileBundle,
  getProfilePreset,
  importProfileBundle,
  normalizeOntology,
  normalizeProfile,
  parseProfileJson,
  PROFILE_EDIT_CONFIRM_PHRASE,
  PROFILE_PRESETS,
  profileBundle,
  profileDiffSummary,
  profilePromptContext,
} from './src/core/profile.js'
import { classifyNotesTree, normalizeNotesPolicy, loadNotesPolicy } from './src/core/notes-policy.js'
import {
  buildUnknownMap,
  saveSemanticGapScan,
  ensureQuestionForGap,
  refreshUnknownQuestions,
  refreshQuestionsForReview,
} from './src/core/unknown-map.js'
import {
  EXPANSION_DEFAULTS,
  readExpansionOverview,
  runBoundaryExpansion,
  saveExpansionConfig,
} from './src/core/boundary-expansion.js'
import { deriveRelations } from './src/core/relation-rules.js'
import { normalizeSettings, SETTINGS_KEYS } from './src/core/config-repair.js'
import { spawn } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { listSourceFiles, findEvidenceSource } from './src/core/source-layout.js'
import { pagePathForEntity } from './src/core/page-path.js'
import { listIntakeCandidates, validateIntakeSources } from './src/core/intake-candidates.js'
import { planNoteIngestBatch, partitionBatchRoutes } from './src/core/ingest-batch-plan.js'
import { collectNoteImages } from './src/core/note-media.js'
import { writeSecret, secretStatus } from './src/core/key-store.js'
import { runDocumentConversion, isConvertibleDocument } from './src/host/doc-converter.js'
import { convertMaterialToCache, renderMaterialPages, saveMaterialMarkdown, analyzeMaterial } from './src/host/material-converter.js'
import { findMaterialCache, isCacheableMaterial } from './src/core/material-cache.js'
import { runAgentResearch } from './src/host/research-runner.js'
import { searchWeb as searchWebImpl, fetchUrl as fetchUrlImpl, providerAvailability, resolveCredential, CREDENTIAL_REFS, PROVIDER_LABELS } from './src/host/search-router.js'
import {
  RESEARCH_DEFAULTS,
  createResearchTask as createUnifuncsTask,
  queryResearchTask as queryUnifuncsTask,
  saveResearchReport,
  proposeFromResearchReport,
} from './src/core/deep-research.js'
import { isResearchReviewItem, resolveResearchProposalEvidence } from './src/core/research-evidence.js'
import {
  RESEARCH_BACKENDS,
  RESEARCH_BUDGET,
  createResearchTask as createAgentResearchTask,
  addResearchRound,
  getResearchTask,
  listResearchTasks as listUnifiedResearchTasks,
  archiveResearch,
  updateResearchTask,
  appendResearchEvent,
} from './src/core/research-task.js'
import { NotesWatcher, reconcileNotes } from './src/core/notes-watcher.js'
import { syncNoteIncremental, syncDirtyNotes, readNoteSyncState, adoptIngestedNoteBaselines } from './src/core/note-sync.js'
import { listNotes } from './src/core/notes-index.js'
import { listChangesets, readVersionState, revertChangeset, recordChangeset } from './src/core/changesets.js'
import { claimsVersionHash, notesVersionHash } from './src/core/version-state.js'
import { QueryCache, queryCacheKey } from './src/core/query-cache.js'
import { verifyClaim, listStaleClaims } from './src/core/freshness.js'
import { rebuildNavigation, readNavigationIndex, navigationForEntity, navigationClaimsHash } from './src/core/navigation-index.js'
import { buildCompactProposals, enqueueCompactProposals, applyCompactProposal } from './src/core/compact.js'
import { asOfVault, buildDiff } from './src/core/as-of.js'
import { distillSkills, writeSkillExports, readSkillIndex } from './src/core/skill-distiller.js'
import { computeEntropy, entropyTrend } from './src/core/entropy.js'
import { planMigration, applyMigration, verifyMigration } from './src/core/migration.js'

// P2-7 查询侧缓存：只复用候选文件/证据位置，绝不缓存最终事实答案。
const RAW_CACHE_PROMPT_VERSION = '2026-12-03.p27.1'
const RAW_CACHE_TTL_MS = 5 * 60 * 1000 // hard reuse 新鲜度窗口；过期退回全量扫描

// 统一输出格式：DSH 工具要求 output: { schema, render }
const textOutput = {
  schema: { type: 'object' },
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value, null, 2) }]
  },
}

import fs from 'node:fs'
import path from 'node:path'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isWikiVaultDir, normalizeVaultPath, pickVault, sameVaultPath } from './src/core/workspace-vault.js'
import { hasStudioToken as requestHasStudioToken, studioTokenAuth } from './src/host/route-auth.js'

export const name = 'dsh-llm-wiki-plus'
export const inject = ['tools', 'webServer', 'llm', 'systemPrompt', 'clientModules', 'subprocess', 'web', 'credentials', 'agentPresets']

const TOOL_NAMESPACE = 'wiki'

// 工具执行上下文：DSH 在 execute(input, exec) 里把本次调用的 agent 交进来，HTTP/Studio 没有。
// 这里用 AsyncLocalStorage 把它带到 requireVault 里，避免把会话工作区当成插件级全局状态。
const execStore = new AsyncLocalStorage()

function currentExec() {
  return execStore.getStore()?.exec ?? null
}

// ── 插件配置（自己管，不依赖 configEditor）─────────────────────
// 路径：<DSH_HOME>/dsh-llm-wiki-plus/config.json
import os from 'node:os'
const DSH_HOME = process.env.DSH_HOME
  || (process.env.HOME ? `${process.env.HOME}/.dsh` : null)
  || `${os.homedir()}/.dsh`
const PLUGIN_CONFIG_PATH = `${DSH_HOME}/dsh-llm-wiki-plus/config.json`
const jobQueues = new Map()

function jobQueueFor(ctx, vault) {
  if (!jobQueues.has(vault)) {
    jobQueues.set(vault, new IngestJobQueue(vault, (job) => makeIngestLlm(ctx, {
      model: job.provider && job.model ? { provider: job.provider, model: job.model } : defaultModelFor(),
      profile: profilePromptContext(vault),
    }), () => readSettings().autoRenderAfterIngest, {
      getLimit: () => readSettings().maxIngestConcurrency,
      getProviderLimit: () => readSettings().maxProviderConcurrency,
      getAlignmentBackend: () => alignmentBackendFor(ctx),
      // 图像随笔记：队列执行前解析该源引用的本地图片（多模态模型才发送）。
      getMedia: (source, model) => prepareNoteImages(ctx, vault, source, model),
      // 原始材料转换：PDF/EPUB/.scroll.html/Office 自动写入 temp 缓存（PDF 含 OCR 兜底）。
    convertMaterial: (materialRel, options = {}) => convertMaterialToCache(vault, materialRel, options),
    }))
  }
  return jobQueues.get(vault)
}

function readPluginConfig() {
  try {
    if (!fs.existsSync(PLUGIN_CONFIG_PATH)) return {}
    return JSON.parse(fs.readFileSync(PLUGIN_CONFIG_PATH, 'utf8'))
  } catch { return {} }
}

function writePluginConfig(patch) {
  const cur = readPluginConfig()
  const next = { ...cur, ...patch }
  fs.mkdirSync(path.dirname(PLUGIN_CONFIG_PATH), { recursive: true })
  fs.writeFileSync(PLUGIN_CONFIG_PATH, JSON.stringify(next, null, 2), 'utf8')
  return next
}

const DEFAULT_SETTINGS = Object.freeze({
  searchOpenMode: 'preview',      // preview | external | none
  graphShowLabels: true,
  graphMaxNodes: 400,
  autoRenderAfterIngest: true,
  reviewLimit: 10,
  maxIngestConcurrency: 1,        // 1–3，全局摄入并发
  maxProviderConcurrency: 1,      // 1–3，同一供应商并发上限（防止同通道 TPM 挤兑）
  watchNotes: true,               // 只做结构对账/dirty，不自动调用 LLM
  autoIngestOnSave: false,        // 默认关；显式开启后才保存即摄入
  ingestModel: null,              // {provider,model}|null，摄入默认模型（v0.1.25）
  freshnessDefaults: { note: 180, literature: 730, reflection: 90 }, // 新鲜度默认天数（用户确认）
})

function readSettings() {
  const cur = readPluginConfig().settings ?? {}
  return normalizeSettings({ ...DEFAULT_SETTINGS, ...cur }).settings
}

/** 会话实时模型（v0.1.26）：exec.agent 即 agent loop，.model.current() 返回
 *  会话当前使用的选择（pending ?? lastUsed）；宿主差异取不到时静默返回 null。 */
function sessionModelOf() {
  try {
    const sel = currentExec()?.agent?.model?.current?.()
    return sel?.provider && sel?.model ? { provider: sel.provider, model: sel.model } : null
  } catch { return null }
}

/** 摄入默认模型：动态跟随会话实时模型；无会话上下文时回落 settings.ingestModel，再回落 DSH 默认。 */
function defaultModelFor() {
  return resolveIngestModel(null, sessionModelOf(), readSettings().ingestModel)
}

/** 单次调用优先用显式模型，其次会话实时模型，再回落设置备用。 */
function pickModel(input) {
  return resolveIngestModel(input, sessionModelOf(), readSettings().ingestModel)
}

/** Agent 草案只接受一个 JSON 对象；允许代码块和前后说明。 */
function parseJsonObjectLoose(text) {
  const raw = String(text ?? '').trim()
  const start = raw.indexOf('{')
  const end = raw.lastIndexOf('}')
  if (start < 0 || end <= start) throw new Error('模型没有返回 JSON 对象')
  return JSON.parse(raw.slice(start, end + 1))
}

/**
 * 为笔记准备「随文图片」：只处理 notes/ 内的本地引用，且仅当模型声明支持 image 输入。
 * attachments 服务缺失、模型不支持、图片损坏/超限都只产出警告，不阻断正文摄入。
 * @returns {Promise<{images:Array<{ref:object,index:number,rel:string}>, warnings:string[]}>}
 */
async function prepareNoteImages(ctx, vault, sourceRel, modelOverride) {
  if (!String(sourceRel).startsWith('notes/')) return { images: [], warnings: [] }
  let attachments = null
  try { attachments = ctx.get?.('attachments') ?? null } catch { attachments = null }
  if (!attachments) return { images: [], warnings: ['attachments 服务不可用：图片未随文发送'] }
  const model = modelOverride?.model ? modelOverride : defaultModelFor()
  if (!model?.provider || !model?.model) return { images: [], warnings: ['未配置摄入模型：图片未随文发送'] }
  try {
    const info = await ctx.llm.resolveModelInfo(model.provider, model.model)
    const modalities = info?.inputModalities ?? []
    if (!modalities.includes('image')) {
      return { images: [], warnings: ['当前模型不支持图像输入：图片已跳过（正文照常摄入）'] }
    }
  } catch (error) {
    return { images: [], warnings: [`无法确认模型是否支持图像（${error.message}）：图片已跳过`] }
  }
  const limits = attachments.imageLimits ?? {}
  const mediaTypes = new Set(limits.mediaTypes ?? ['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
  const maxBytes = Number(limits.maxImageBytes) || 8 * 1024 * 1024
  const maxImages = Math.max(1, Math.min(4, Number(limits.maxImagesPerMessage) || 4))
  const collected = collectNoteImages(vault, sourceRel, { maxImages, maxBytes })
  const images = []
  const warnings = [...collected.warnings]
  for (const img of collected.images) {
    if (!mediaTypes.has(img.mediaType)) {
      warnings.push(`图片格式不支持：${img.rel}`)
      continue
    }
    try {
      const data = fs.readFileSync(img.abs)
      const ref = await attachments.saveImage({ data, mediaType: img.mediaType, name: path.basename(img.abs) })
      images.push({ ref, index: img.index, rel: img.rel })
    } catch (error) {
      warnings.push(`图片保存失败 ${img.rel}：${error.message}`)
    }
  }
  return { images, warnings }
}

// 实验能力：只有显式设置 DSH_LLM_WIKI_LANGEXTRACT=1 才启动可选 Python worker。
// 默认、失败与未安装场景都由摄入流水线回退到纯 Node 引文对齐。
function alignmentBackendFor(ctx) {
  if (process.env.DSH_LLM_WIKI_LANGEXTRACT !== '1') return null
  return (args) => alignWithLangExtract(ctx, args)
}

/** 会话的工作区根 —— 也就是这个会话的知识库根。拿不到就返回 null。 */
function sessionCwdOf(agent) {
  try { return agent?.session?.header?.cwd ?? null } catch { return null }
}

/**
 * 当前生效的 vault。优先级：人工固定 > 会话工作区 > 全局 activeVault > 环境变量。
 * 工具调用时一定能拿到会话工作区；HTTP/Studio 没有会话上下文，才回落到全局设置。
 */
function resolveVault() {
  const cfg = readPluginConfig()
  return pickVault({
    cwd: sessionCwdOf(currentExec()?.agent),
    fixedVault: cfg.fixedVault,
    activeVault: cfg.activeVault,
    envVault: process.env.DSH_LLM_WIKI_VAULT,
  })
}

/** 当前激活的 vault 路径。 */
function currentVault() {
  return resolveVault().vault
}

function requireVault() {
  const { vault, source } = resolveVault()
  if (!vault) {
    const err = new Error('尚未配置知识库路径：请在插件配置里设 vault，或设环境变量 DSH_LLM_WIKI_VAULT')
    err.code = 'NO_VAULT'
    throw err
  }
  // 会话里一律以工作区为库：工作区还没初始化就明确拒绝，绝不偷偷落到别的库。
  if (source === 'workspace' && !isWikiVaultDir(vault)) {
    const err = new Error(`这个工作区还不是知识库：${vault}\n缺少 .wiki/ 与 notes/。请让用户在工作台「知识库设定」里初始化本工作区；不要改用别的库。`)
    err.code = 'VAULT_NOT_READY'
    throw err
  }
  return vault
}

/** 管家开场白：把「当前工作区 = 库根」写进第一条消息，避免它去翻别的库。 */
export function stewardOpeningText(vault) {
  const lines = ['【LLM Wiki 管家启动】不需要用户再发第一句话，请现在开始首次使用流程：']
  if (vault) {
    const bundle = isWikiVaultDir(vault) ? profileBundle(vault) : null
    const profile = bundle?.profile ?? null
    const state = profile
      ? (bundle.legacy
          ? `已初始化（沿用旧版配置：${profile.name || profile.domain || '已有知识库'}；未要求重新初始化）`
          : `已建库（Profile：${profile.name || profile.domain || '未命名'}）`)
      : isWikiVaultDir(vault)
        ? '已有 .wiki/ 或 notes/，但还没有 Profile'
        : '未初始化（既没有 .wiki/profile.json，也没有 notes/）'
    lines.push(`当前工作区（= 知识库根）：${vault}`)
    lines.push(`库状态：${state}`)
    lines.push('0. 只认这个目录：不要读写别的库、别的目录；工作区换了，库就跟着换。')
  } else {
    lines.push('当前会话拿不到工作区路径：先向用户确认知识库目录，再继续。')
  }
  lines.push('1. 只读检查该目录下的 notes/、.wiki/profile.json、.wiki/ontology.yaml，判断是新库、旧库还是已有库。')
  lines.push('2. 如果库状态显示未初始化（既没有 Profile，也没有旧版本体/摄入记录），先用 3 个问题确认领域、用途和材料类型，再给 Profile 草案；不要直接写盘（初始化写入由用户在「知识库设定」里确认）。')
  lines.push('3. 如果已有 Profile（包括沿用旧版配置的已有库），不要重新初始化；用一句话汇报库状态，并给三个下一步。')
  lines.push('4. 不自动研究、不写断言、不改本体；本体与断言变更仍走人工确认。')
  lines.push('5. 用中文，先结论后步骤，不要复述这段启动文本。')
  return lines.join('\n')
}

/**
 * 管家开场白决策（纯函数，便于测试）：
 * 只有主会话首次选择 llm-wiki-steward、且当前工作区还没有有效 Profile（含旧版库合成的 Profile）
 * 时才触发开场白。已有初始化好的 wiki 仓库时只标记已处理，不向 DSH 对话框插入任何消息。
 */
export function stewardBootDecision({ vault, preset, delegationDepth = 0, alreadyBooted = false, turnStarted = false } = {}) {
  if ((Number(delegationDepth) || 0) > 0) return { trigger: false, markBooted: false, reason: 'subagent' }
  if (alreadyBooted) return { trigger: false, markBooted: false, reason: 'already-booted' }
  if (turnStarted) return { trigger: false, markBooted: false, reason: 'turn-started' }
  if (preset !== 'llm-wiki-steward') return { trigger: false, markBooted: false, reason: 'not-steward' }
  let initialized = false
  if (vault) {
    try { initialized = Boolean(profileBundle(vault)?.exists) } catch { initialized = false }
  }
  if (initialized) return { trigger: false, markBooted: true, reason: 'wiki-initialized' }
  return { trigger: true, markBooted: true, reason: vault ? 'uninitialized-workspace' : 'workspace-unknown' }
}

/** 当前库只运行一个 notes watcher；切换库/重载时先停旧的，语义同步永不默认自动跑。 */
export async function ensureNotesWatcher(ctx, lifecycle) {
  const settings = readSettings()
  const vault = currentVault(ctx)
  if (!settings.watchNotes || !vault) {
    if (lifecycle.notesWatcher) await lifecycle.notesWatcher.stop()
    lifecycle.notesWatcher = null
    lifecycle.notesWatcherVault = null
    return
  }
  if (lifecycle.notesWatcher && lifecycle.notesWatcherVault === vault && lifecycle.notesWatcher.status.started) return
  // HMR/重载后旧对象可能还存在但已 stopped；这种对象不能视为可用，必须重建。
  if (lifecycle.notesWatcher) await lifecycle.notesWatcher.stop()
  const watcher = new NotesWatcher(vault, {
    onChange: (summary) => {
      try {
        const changed = (summary.counts?.added ?? 0) + (summary.counts?.updated ?? 0) + (summary.counts?.renamed ?? 0) + (summary.counts?.detached ?? 0)
        if (changed) recordChangeset(vault, {
          actor: 'human:notes',
          intent: `watcher 观察到笔记结构变化（${summary.reason ?? 'watch'}）`,
          status: 'observed',
          noteOps: [...(summary.added ?? []), ...(summary.updated ?? []), ...(summary.renamed ?? []), ...(summary.detached ?? [])]
            .map((note) => ({ op: 'observe', note: note.noteId, path: note.path ?? note.to ?? note.from })),
          result: { reason: summary.reason ?? 'watch', counts: summary.counts },
          state: { notesHash: notesVersionHash(summary.notes ?? []) },
        })
      } catch (error) {
        console.warn('[dsh-llm-wiki-plus] watcher changeset 记录失败：', error.message)
      }
      // 只有用户显式打开保存即摄入才进入同步；默认 watcher 只更新结构索引。
      if (!readSettings().autoIngestOnSave || !(summary.counts?.dirty > 0) || lifecycle.autoSyncPromise) return
      const wiki = new Wiki(vault)
      const model = defaultModelFor()
      lifecycle.autoSyncPromise = ingestSlot(readSettings().maxIngestConcurrency, () => syncDirtyNotes(wiki, {
        llm: makeIngestLlm(ctx, { model, profile: profilePromptContext(vault) }),
        model: model?.model,
        provider: model?.provider,
        alignmentBackend: alignmentBackendFor(ctx),
        actor: 'agent:auto-save-sync',
      })).catch((error) => console.warn('[dsh-llm-wiki-plus] 保存即摄入失败：', error.message))
        .finally(() => { lifecycle.autoSyncPromise = null })
    },
    onError: (error) => console.warn('[dsh-llm-wiki-plus] notes watcher：', error.message),
  })
  lifecycle.notesWatcher = watcher
  lifecycle.notesWatcherVault = vault
  lifecycle.disposers.push(() => watcher.stop())
  await watcher.start()
}

export function apply(ctx) {
  // HMR 下先释放上一版注册，避免路由与工具重复。
  const lifecycle = globalThis.__dshLlmWikiPlusLifecycle ??= { disposers: [] }
  lifecycle.studioToken ??= randomBytes(24).toString('base64url')
  lifecycle.convertJob ??= null
  lifecycle.researchJobs ??= new Map()
  setTimeout(() => { resumeResearchQueue(ctx) }, 2500)
  for (const dispose of lifecycle.disposers.splice(0)) {
    try { dispose() } catch { /* 忽略旧实例清理失败 */ }
  }

  // 选中「LLM Wiki 管家」时不需要用户先发言：由 Host 唤醒第一轮，同时把库对齐到会话工作区。
  // 两个触发点：agent/created（新建会话）与 session/event 的 agent-preset/selected
  // （在已有会话里切到管家 —— 早期版本只认 startup，这一步就会静默不触发）。dsh-master 的总管预设完全不触碰。
  lifecycle.bootedSessions ??= new Set()
  lifecycle.turnStarted ??= new Set()

  /** 让插件级 activeVault 跟上会话工作区：Studio/HTTP 没有会话上下文时看到的是同一个库。 */
  const alignVaultToWorkspace = (agent) => {
    const cwd = normalizeVaultPath(sessionCwdOf(agent))
    if (!cwd) return null
    const cfg = readPluginConfig()
    if (cfg.fixedVault) return normalizeVaultPath(cfg.fixedVault)
    if (!sameVaultPath(cfg.activeVault, cwd)) {
      const vaults = Array.isArray(cfg.vaults) ? [...cfg.vaults] : []
      if (!vaults.some((item) => sameVaultPath(item?.path, cwd))) {
        vaults.push({ path: cwd, name: path.basename(cwd), addedAt: new Date().toISOString() })
      }
      try {
        writePluginConfig({ activeVault: cwd, vaults })
      } catch (error) {
        console.warn('[dsh-llm-wiki-plus] 对齐库失败：', error?.message ?? error)
      }
      // 库换了根，notes watcher 也要跟着换，否则结构索引还盯着旧库。
      try { void ensureNotesWatcher(ctx, lifecycle).catch(() => {}) } catch { /* 非阻塞 */ }
    }
    return cwd
  }

  const stewardBoot = (agent) => {
    if (!agent) return false
    // 子代理会话（Mnemon、研究子代理等）继承预设，但不应各自来一段开场白。
    const header = agent.session?.header
    if (!header || (Number(header.delegationDepth) || 0) > 0) return true
    const sessionId = agent.session?.id ?? agent.id
    if (!sessionId) return false
    let preset = null
    try { preset = ctx.agentPresets?.presetForSession?.(agent.session) ?? null } catch { /* 旧 DSH */ }
    if (preset !== 'llm-wiki-steward') return false
    const vault = alignVaultToWorkspace(agent)
    const decision = stewardBootDecision({
      vault,
      preset,
      delegationDepth: header.delegationDepth,
      alreadyBooted: lifecycle.bootedSessions.has(sessionId),
      // 已经在对话的会话不再自我介绍；预设切换只补库对齐，不插话。
      turnStarted: lifecycle.turnStarted.has(sessionId),
    })
    if (decision.markBooted) lifecycle.bootedSessions.add(sessionId)
    if (!decision.trigger) return true
    const text = stewardOpeningText(vault)
    setTimeout(() => {
      try {
        agent.followup({
          id: randomUUID(),
          role: 'user',
          source: { kind: 'user' },
          content: [{ type: 'text', text }],
        })
      } catch (error) {
        console.warn('[dsh-llm-wiki-plus] 管家启动失败：', error?.message ?? error)
      }
    }, 350)
    return true
  }

  try {
    ctx.on('agent/created', ({ agent }) => {
      if (stewardBoot(agent)) return
      // 预设服务可能比 agent 晚一点就绪：短轮询补几次，拿不到就放弃（不插话）。
      let tries = 0
      const timer = setInterval(() => {
        tries += 1
        if (stewardBoot(agent) || tries >= 10) clearInterval(timer)
      }, 250)
    })
    ctx.on('session/event', (session, event) => {
      try {
        const sessionId = session?.id
        if (!sessionId) return
        if (event?.type === 'user/message') { lifecycle.turnStarted.add(sessionId); return }
        if (event?.type !== 'agent-preset/selected') return
        if (event.data?.agentPreset !== 'llm-wiki-steward') return
        const agents = ctx.get('agents')
        const live = typeof agents?.get === 'function' ? agents.get(sessionId) : null
        const fallback = typeof agents?.list === 'function'
          ? agents.list().find((item) => item?.session === session)
          : null
        const agent = live ?? fallback ?? null
        if (!agent) return
        if (!stewardBoot(agent)) alignVaultToWorkspace(agent)
      } catch (error) {
        console.warn('[dsh-llm-wiki-plus] 管家触发失败：', error?.message ?? error)
      }
    })
  } catch (error) {
    console.warn('[dsh-llm-wiki-plus] 注册管家触发失败：', error?.message ?? error)
  }

  // 提前取出服务，避免 HTTP 请求时 ctx 的 inject 作用域已过期
  // llm 已在本机注册，直接注入；保留兜底以支持精简 profile。
  let llmService = null
  try { llmService = ctx.llm } catch { /* llm 未注册 */ }
  const toolsService = ctx.tools
  const webServerService = ctx.webServer
  // DSH 0.3+ 的 WebServer 路由默认准入为 required（需要 DSH 自己的登录身份）。
  // Studio / 图谱是给外部浏览器打开的页面，没有 DSH Cookie，使用插件自己的随机 token。
  // 这些路由显式声明 anonymous 并由 handler 校验插件 token；api-v1 同时接受
  // 「DSH 登录身份（默认 required）」或「合法 Studio 插件 token（显式匿名准入）」。
  const hasStudioToken = (req) => requestHasStudioToken(req, lifecycle.studioToken)
  const rejectInvalidStudioToken = (res, label = 'Studio') => {
    res.statusCode = 403
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify({ ok: false, error: `${label} 链接已失效，请从 DSH 重新打开`, code: 'STUDIO_TOKEN' }))
  }

  // 所有 Agent 工具统一包一层：把本次执行的 exec（含 agent → 会话工作区）放进 AsyncLocalStorage，
  // 让 requireVault 按会话解析库，而不是读插件级全局 activeVault。
  const rawRegisterTool = toolsService.register.bind(toolsService)
  const registerWikiTool = (definition) => rawRegisterTool({
    ...definition,
    execute: typeof definition.execute === 'function'
      ? (input, exec) => execStore.run({ exec: exec ?? null }, () => definition.execute(input, exec))
      : definition.execute,
  })

  // ─── 工具注册 ────────────────────────────────────────────────
  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_search',
    description: '在 LLM Wiki 库里做快查（关键词 + 中文二元组），返回断言/实体/页面命中，零 LLM 成本。scope=raw 时只读检索 notes/sources 原文旁路（LENS 式）：结果带 ingested/not_claim_truth 标记与硬预算，是研究线索不是库内真相；scope=auto 在断言命中不足 3 条时自动补原文线索。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词' },
        limit: { type: 'number', default: 10 },
        kinds: { type: 'array', items: { type: 'string', enum: ['claim', 'entity', 'page'] } },
        scope: { type: 'string', enum: ['claims', 'raw', 'auto'], default: 'claims', description: 'claims=只查库内知识（默认）；raw=只读原文旁路；auto=断言不足时自动补原文线索' },
      },
      required: ['query'],
    },
    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const scope = input.scope ?? 'claims'
      const idx = wiki.loadSearchIndex()
      const hits = scope === 'raw' ? [] : idx.search(input.query, { limit: input.limit ?? 10, kinds: input.kinds ?? null })
      const out = {
        total: hits.length,
        hits: hits.map((h) => ({
          kind: h.doc.kind,
          title: h.doc.title,
          score: Number(h.score.toFixed(2)),
          ref: h.doc.ref,
        })),
      }
      // 原文旁路：只读、带标记、硬预算；绝不写库
      if (scope === 'raw' || (scope === 'auto' && hits.length < 3)) {
        const claims = await wiki.allClaims()
        const evidenceSrcs = new Set()
        const sourceHashes = new Set()
        for (const c of claims) for (const e of c.ev ?? []) {
          if (e?.src) evidenceSrcs.add(e.src)
          const h = e?.version_hash ?? e?.hash
          if (h) sourceHashes.add(h)
        }
        // P2-7 查询侧缓存：版本绑定完全一致且在新鲜窗口内才 hard reuse；soft 只作先验；两者都重读当前原文。
        const bindings = {
          sourceHashes: [...sourceHashes],
          claimsHash: claimsVersionHash(claims),
          ontologyVersion: wiki.readOntology()?.version ?? null,
        }
        const cache = new QueryCache(vault)
        const key = queryCacheKey({ query: input.query, ...bindings, promptVersion: RAW_CACHE_PROMPT_VERSION })
        const hard = cache.get(key)
        const hardFresh = hard.status === 'hit'
          && Date.now() - Date.parse(hard.entry.stats?.builtAt ?? '') < RAW_CACHE_TTL_MS
        let candidateFiles = null
        let priorFiles = null
        let cacheStatus = 'miss'
        if (hardFresh && hard.entry.candidates?.length) {
          candidateFiles = hard.entry.candidates.map((c) => c.path)
          cacheStatus = 'hit'
        } else {
          const soft = cache.softMatch(input.query, bindings)
          if (soft.status === 'soft' && soft.entry.candidates?.length) {
            priorFiles = soft.entry.candidates.map((c) => c.path)
            cacheStatus = 'soft'
          }
        }
        const raw = searchRawEvidence(vault, input.query, {
          evidenceSrcs,
          maxResults: Math.max(1, Math.min(5, Number(input.limit) || 5)),
          candidateFiles,
          priorFiles,
        })
        raw.cache = cacheStatus
        out.raw = raw
        // 写回候选文件+证据位置（带当前内容头哈希）；写失败只降级缓存，不阻断检索。
        if (!(cacheStatus === 'hit' && raw.budget.mode === 'candidates')) {
          try {
            cache.put(key, {
              candidates: raw.hits.map((h) => ({ path: h.path, srcHash: h.headHash ?? '' })),
              evidenceLocs: raw.hits.map((h) => ({ src: h.path, locator: null })),
              stats: { filesScanned: raw.budget.filesScanned, elapsedMs: raw.budget.elapsedMs, builtAt: new Date().toISOString() },
            }, { query: input.query, ...bindings })
          } catch { /* 缓存写失败降级为 miss */ }
        }
      }
      return { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_assert',
    description: '写断言或提交断言变更提案。mode=apply 直接写（过本体闸门）；mode=propose 把 assert/supersede/retract 放进审阅队列，人工在「审阅」页接受后才生效。',
    parameters: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['apply', 'propose'], default: 'apply' },
        action: { type: 'string', enum: ['assert', 'supersede', 'retract'], default: 'assert' },
        s: { type: 'string', description: '主语实体 ID' },
        p: { type: 'string', description: '谓词 ID（须在本体中声明）' },
        o: { description: '宾语（实体 ID 或字面量）' },
        q: { type: 'object', description: '限定条件' },
        ev: { type: 'array', description: '证据 [{src, hash, source_id?, version_hash?, locator?, quote?, retrieved_at?}]' },
        t: { type: 'object', description: '三层时间 {valid_from, valid_to, asserted_at, last_verified_at, verify_after, retired_at}；旧 effective_from/to 仍兼容' },
        conf: { type: 'number', description: '置信度 0–1' },
        modality: { type: 'string', enum: ['fact', 'belief'], description: 'fact 事实 / belief 个人感悟' },
        source_class: { type: 'string', enum: ['note', 'literature', 'reflection'], description: '来源类别' },
        status: { type: 'string', enum: ['asserted', 'contested', 'superseded', 'refuted', 'retired'] },
        supersedes: { type: 'array', items: { type: 'string' } },
        derived: { description: '推论标记 {rule, inputs[]} 或 null' },
        targetId: { type: 'string', description: 'supersede/retract 的目标断言 ID' },
        reason: { type: 'string', description: '提案理由（retract 必填）' },
      },
      required: [],
    },

    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const mode = input.mode ?? 'apply'
      const action = input.action ?? 'assert'
      try {
        if (mode === 'apply') {
          if (action !== 'assert') throw new Error('直接写入只支持 assert；supersede/retract 请用 mode=propose 走人工审核')
          const claim = await wiki.assert(input)
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, applied: true, claim }, null, 2) }] }
        }

        let payload
        if (action === 'retract') {
          if (!input.targetId) throw new Error('retract 需要 targetId')
          const all = await wiki.allClaims()
          const target = all.find((c) => c.id === input.targetId)
          if (!target) throw new Error('目标断言不存在：' + input.targetId)
          payload = { op: 'retract', targetId: input.targetId, reason: input.reason ?? '' }
        } else {
          const draft = { ...input }
          delete draft.mode
          delete draft.action
          delete draft.reason
          if (action === 'supersede') {
            if (!input.targetId) throw new Error('supersede 需要 targetId')
            draft.supersedes = [input.targetId, ...(input.supersedes ?? [])]
          }
          const claim = wiki.validateClaim(draft)
          payload = { op: action, claim, targetId: input.targetId ?? null, reason: input.reason ?? '' }
        }
        const rec = enqueue(vault, {
          kind: REVIEW_KINDS.CLAIM_UPDATE,
          severity: REVIEW_SEVERITY.CONFLICT,
          title: action === 'retract'
            ? `撤回断言 ${input.targetId}`
            : `${action === 'supersede' ? '取代' : '新增'}断言：${payload.claim.s} ${payload.claim.p} ${typeof payload.claim.o === 'string' ? payload.claim.o : '…'}`,
          payload,
          source: 'agent',
        })
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({ ok: true, applied: false, reviewId: rec.id, hint: '到「审阅」页接受后才会写库' }, null, 2),
          }],
        }
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: JSON.stringify({ ok: false, code: err.code, message: err.message, details: err.details }, null, 2) }],
        }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_page',
    description: '读取库中一个页面的渲染文本，或按路径取断言。M0 只支持按相对路径读。',
    parameters: {
      type: 'object',
      properties: {
        path: { type: 'string', description: '库内相对路径，如 wiki/entities/react.md' },
      },
      required: ['path'],
    },

    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const fs = await import('node:fs')
      const path = await import('node:path')
      const full = path.join(vault, input.path)
      if (!full.startsWith(vault)) {
        return { isError: true, content: [{ type: 'text', text: '路径越界' }] }
      }
      if (!fs.existsSync(full)) {
        return { isError: true, content: [{ type: 'text', text: '页面不存在' }] }
      }
      const text = fs.readFileSync(full, 'utf8')
      return { content: [{ type: 'text', text }] }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_ontology',
    description: '本体操作：read 读本体；propose 提交类/关系提案（需人在「本体」页批准，版本 +1）；proposals 列提案；validate 跑一致性校验。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['read', 'propose', 'proposals', 'validate'], default: 'read' },
        kind: { type: 'string', enum: ['class', 'property'], description: 'propose 时的类型' },
        name: { type: 'string', description: '类名或关系名' },
        definition: { type: 'object', description: '定义：class 用 {parent,disjoint_with}；property 用 {domain,range,conflict,transitive,inverse}' },
        question: { type: 'string', description: '这个类/关系能回答什么能力问题' },
      },
      required: [],
    },
    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const action = input.action ?? 'read'
      try {
        if (action === 'proposals') {
          return { content: [{ type: 'text', text: JSON.stringify({ proposals: listOntologyProposals(vault) }, null, 2) }] }
        }
        if (action === 'validate') {
          const ont = wiki.readOntology()
          if (!ont) throw new Error('库未初始化')
          return { content: [{ type: 'text', text: JSON.stringify(validateOntology(ont), null, 2) }] }
        }
        if (action === 'propose') {
          if (!input.name) throw new Error('propose 需要 name')
          const proposal = createOntologyProposal(vault, {
            kind: input.kind ?? 'class',
            name: input.name,
            definition: input.definition ?? {},
            question: input.question ?? '',
          })
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({ ok: true, proposal, hint: '提案已落盘，需在「本体」页批准后才会生效' }, null, 2),
            }],
          }
        }
        const ont = wiki.readOntology()
        if (!ont) throw new Error('库未初始化')
        return { content: [{ type: 'text', text: JSON.stringify(ont, null, 2) }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, message: err.message }, null, 2) }] }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_ingest',
    description: '单源或笔记同步入口：source=普通源摄入（同步返回）；note=noteId/路径增量同步；allDirty=true 处理全部待同步/可退休笔记。note/allDirty 默认进入持久后台队列并立即返回 jobId（用 wiki_jobs 查进度）；background=false 才同步等待。watcher 不自动调用 LLM。',
    parameters: {
      type: 'object',
      properties: {
        source: { type: 'string', description: '相对 vault 的源路径，如 sources/<hash>/foo.md；旧 raw/sources/foo.md 仍兼容' },
        note: { type: 'string', description: '要增量同步的 noteId 或 notes/ 路径；与 source 二选一' },
        allDirty: { type: 'boolean', default: false, description: '手动串行同步全部 dirty 笔记' },
        background: { type: 'boolean', default: true, description: 'note/allDirty 是否进入后台队列立即返回 jobId（默认 true）；false 时同步等待结果' },
        provider: { type: 'string', description: 'LLM provider（可选，默认用 DSH 第一个可用 provider）' },
        model: { type: 'string', description: '模型 ID（可选）' },
        resume: { type: 'boolean', default: true },
        force: { type: 'boolean', default: false, description: '同源同哈希也重新执行；配合内容寻址缓存可 warm 复用，不绕过本体闸门' },
      },
    },

    output: textOutput,
    async execute(input, exec) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const model = pickModel(input)
      const llm = makeIngestLlm(ctx, { model, profile: profilePromptContext(vault) })
      try {
        if (input.note || input.allDirty) {
          if (input.source) throw new Error('note/allDirty 与 source 不能同时使用')
          // 手动语义同步前先做一次零 LLM 结构对账，确保 noteId/改名/detached 最新。
          reconcileNotes(vault)
          try { await adoptIngestedNoteBaselines(wiki) } catch { /* 基线补全失败不阻断 */ }
          const syncOptions = {
            llm,
            provider: model?.provider,
            model: model?.model,
            alignmentBackend: alignmentBackendFor(ctx),
            actor: 'agent:manual-note-sync',
          }
          const background = input.background !== false
          if (background) {
            let items
            if (input.allDirty) {
              const dirty = listNotes(vault, { status: 'dirty' })
              const detached = listNotes(vault, { status: 'detached' }).filter((record) => {
                try { return Boolean(readNoteSyncState(vault, record.noteId)) } catch { return true }
              })
              items = [...dirty, ...detached].map((record) => ({ source: record.path, kind: 'note' }))
            } else {
              const record = listNotes(vault).find((item) => item.noteId === input.note
                || item.path === String(input.note).replace(/\\/g, '/')
                || item.path === `notes/${String(input.note).replace(/\\/g, '/').replace(/^notes\//, '')}`)
              if (!record) throw new Error(`找不到笔记索引：${input.note}`)
              items = [{ source: record.path, kind: 'note' }]
            }
            if (!items.length) {
              return { content: [{ type: 'text', text: JSON.stringify({ ok: true, queued: 0, message: '没有待同步笔记' }, null, 2) }] }
            }
            const job = jobQueueFor(ctx, vault).start(items, {
              provider: model?.provider,
              model: model?.model,
              sessionId: exec?.agent?.id ?? null,
            })
            return {
              content: [{
                type: 'text',
                text: JSON.stringify({
                  ok: true,
                  jobId: job.id,
                  queued: job.total,
                  summary: summarizeJob(job),
                  next: '用 wiki_jobs action=get/wait 查看进度；每完成约 10 个汇报一次。',
                }, null, 2),
              }],
            }
          }
          return ingestSlot(readSettings().maxIngestConcurrency, () => input.allDirty
            ? syncDirtyNotes(wiki, syncOptions)
            : syncNoteIncremental(wiki, input.note, syncOptions), {
            provider: model?.provider ?? null,
            providerLimit: readSettings().maxProviderConcurrency,
          })
        }
        if (!input.source) throw new Error('source、note 或 allDirty=true 必须提供一项')
        // 和批量队列共用同一个全局并发额度，避免单文件摄入叠在批次上。
        const result = await ingestSlot(readSettings().maxIngestConcurrency, () => ingestSource(wiki, input.source, {
          llm,
          resume: input.resume ?? true,
          force: input.force ?? false,
          alignmentBackend: alignmentBackendFor(ctx),
          provider: model?.provider,
          model: model?.model,
        }), {
          provider: model?.provider ?? null,
          providerLimit: readSettings().maxProviderConcurrency,
        })
        return result
      } catch (err) {
        return { isError: true, error: err.message }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_ask',
    description: '深查：按关系类型走图，返回带证据的答案。支持 4 个模板：impact（影响面）/ history（沿革）/ dispute（分歧）/ gap（缺口）。',
    parameters: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '自然语言问题或种子实体名' },
        template: { type: 'string', enum: ['impact', 'history', 'dispute', 'gap'], description: '查询模板；不给则按关键词猜' },
        seed: { type: 'string', description: '种子实体 canonical 名（impact/history 必填）' },
        maxHops: { type: 'number', default: 2 },
        maxNodes: { type: 'number', default: 50 },
      },
      required: ['query'],
    },

    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      try {
        const result = await deepQuery(wiki, {
          query: input.query,
          template: input.template,
          seed: input.seed ?? input.query,
          maxHops: input.maxHops,
          maxNodes: input.maxNodes,
        })
        // P1-B：gap 深查把研究问题登记进缺口台账（问题—原子要求—证据覆盖），附研究动作
        if (result?.template === 'gap' && !result.error && String(input.query ?? '').trim().length >= 4) {
          try {
            result.questionLedger = { question: await registerQuestion(wiki, { text: input.query, source: 'ask-gap' }) }
          } catch { /* 台账失败不阻断深查 */ }
        }
        return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_review',
    description: '审阅队列操作：列出待审项、接受、驳回、延后。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'accept', 'reject', 'defer', 'stats'], default: 'list' },
        id: { type: 'string', description: '审阅项 ID（accept/reject/defer 必填）' },
        reason: { type: 'string', description: '驳回原因（reject 必填）' },
        note: { type: 'string', description: '备注' },
        limit: { type: 'number', default: 10 },
      },
      required: ['action'],
    },

    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      switch (input.action) {
        case 'list': {
          const items = await pendingItems(vault, { limit: input.limit ?? 10 })
          return { content: [{ type: 'text', text: JSON.stringify({ items }, null, 2) }] }
        }
        case 'accept': {
          if (!input.id) return { isError: true, content: [{ type: 'text', text: 'id 必填' }] }
          await accept(vault, input.id, input.note)
          return { content: [{ type: 'text', text: `已接受 ${input.id}` }] }
        }
        case 'reject': {
          if (!input.id || !input.reason) return { isError: true, content: [{ type: 'text', text: 'id 与 reason 必填' }] }
          await reject(vault, input.id, input.reason)
          return { content: [{ type: 'text', text: `已驳回 ${input.id}` }] }
        }
        case 'defer': {
          if (!input.id) return { isError: true, content: [{ type: 'text', text: 'id 必填' }] }
          await defer(vault, input.id, null, input.note)
          return { content: [{ type: 'text', text: `已延后 ${input.id}` }] }
        }
        case 'stats': {
          const s = await queueStats(vault)
          return { content: [{ type: 'text', text: JSON.stringify(s, null, 2) }] }
        }
        default:
          return { isError: true, content: [{ type: 'text', text: '未知 action' }] }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_health',
    description: '返回库的健康指标（页面数、断言数、孤岛率、断言密度等）。',
    parameters: { type: 'object', properties: {} },
    output: textOutput,
    async execute() {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const h = await wiki.health()
      return { content: [{ type: 'text', text: JSON.stringify(h, null, 2) }] }
    },
  }))

  // ─── 研究工具：Agent 主导的多轮研究（任务记账 + 归档 + 提案）────────
  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_research',
    description: '研究任务工具（Agent 自己用检索/抓取工具做多轮研究，这里只记账与归档）。action=start 建档（question/budget/maxRounds）；round 记录一轮（query/findings/sources/nextQueries）；status 查单个任务或列表；archive 归档（markdown 笔记 + 带正文的 sources）；propose 从已归档笔记生成断言提案（只入审阅队列，人工接受才入库）。研究产出一律不可信：笔记写 notes/inbox，证据写 sources/，断言只提案。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['start', 'round', 'status', 'archive', 'propose'], default: 'status' },
        taskId: { type: 'string' },
        question: { type: 'string', description: 'start 必填：研究问题或话题' },
        questionId: { type: 'string', description: '可选：未知问题地图的问题 ID，用于持久追踪覆盖与提案' },
        gapIds: { type: 'array', items: { type: 'string' }, description: '可选：来源缺口 ID 列表' },
        budget: { type: 'object', description: 'start：{maxRounds,maxSources}，硬上限 20/50' },
        query: { type: 'string', description: 'round：本轮检索词' },
        findings: { type: 'string', description: 'round：本轮发现/判断（≤4000 字）' },
        sources: { type: 'array', description: 'round：本轮来源 [{url,title,snippet}]；archive：可带 content 存证据' },
        nextQueries: { type: 'array', items: { type: 'string' }, description: 'round：下一轮候选查询' },
        markdown: { type: 'string', description: 'archive：研究笔记正文（含引用）' },
        title: { type: 'string' },
      },
      required: [],
    },
    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const action = input?.action ?? 'status'
      const json = (value) => ({ content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] })
      if (action === 'start') {
        const task = await createAgentResearchTask(vault, {
          question: input?.question,
          budget: input?.budget ?? {},
          title: input?.title ?? null,
          questionId: input?.questionId ?? null,
          gapIds: input?.gapIds ?? [],
        })
        return json(task)
      }
      if (action === 'round') {
        return json(await addResearchRound(vault, {
          id: input?.taskId,
          query: input?.query,
          findings: input?.findings,
          sources: input?.sources ?? [],
          nextQueries: input?.nextQueries ?? [],
        }))
      }
      if (action === 'archive') {
        return json(await archiveResearch(wiki, {
          taskId: input?.taskId,
          markdown: input?.markdown,
          title: input?.title ?? null,
          sources: Array.isArray(input?.sources) ? input.sources : [],
        }))
      }
      if (action === 'propose') {
        const task = await getResearchTask(vault, input?.taskId)
        if (!task) throw new Error('研究任务不存在')
        const sourceRel = task.noteRel || task.reportRel
        if (!sourceRel) throw new Error('任务还没有归档笔记或报告，先 archive')
        const chat = makeChatLlm(ctx, { model: defaultModelFor(), purpose: 'wiki-research-propose' })
        const result = await proposeFromResearchReport(wiki, {
          reportRel: sourceRel,
          chat,
          taskId: task.id,
          questionId: task.questionId ?? null,
          gapIds: task.gapIds ?? [],
        })
        return json({ ...result, sourceRel })
      }
      if (input?.taskId) {
        const task = await getResearchTask(vault, input.taskId)
        if (!task) throw new Error('研究任务不存在')
        return json(task)
      }
      return json({ tasks: await listUnifiedResearchTasks(vault), budgetDefaults: RESEARCH_BUDGET })
    },
  }))

  // ─── P3 工具面：复验 / 时间旅行 / 压缩（16 工具契约）────────────
  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_verify',
    description: '断言新鲜度与复验。action=stale 列出到期待复验的 active 断言（到期只标 stale，不自动退休/删除）；action=verify 复验指定断言：确认当前证据仍成立，更新 last_verified_at 并按策略重算 verify_after，可追加新证据，内容字段（s/p/o/q/status）一律不动；action=policy 查看生效的新鲜度策略。发现内容错误请走 wiki_assert mode=propose 的 supersede/retract，不要借复验改内容。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['stale', 'verify', 'policy'], default: 'stale' },
        claimId: { type: 'string', description: '目标断言 ID（verify 必填）' },
        evidence: { type: 'array', description: '复验时追加的新证据 [{src, hash, locator?, quote?, retrieved_at?}]；确认现有证据仍成立时可不传' },
        note: { type: 'string', description: '复验备注（写入 verify_note 与 changeset）' },
        limit: { type: 'number', default: 20 },
      },
      required: [],
    },
    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const action = input.action ?? 'stale'
      const policy = readSettings().freshnessDefaults
      try {
        if (action === 'policy') {
          return { content: [{ type: 'text', text: JSON.stringify({
            defaults: policy,
            ontologyOverride: '本体属性可声明 freshness:{mode:never|duration|on_source_change,days}，优先于默认',
            rule: '到期只标 stale 进待复验，不自动退休、不自动删除',
          }, null, 2) }] }
        }
        if (action === 'stale') {
          const stale = listStaleClaims(await wiki.allClaims(), { policy })
          const items = stale.slice(0, Math.max(1, Number(input.limit) || 20)).map(({ claim, ...rest }) => rest)
          return { content: [{ type: 'text', text: JSON.stringify({ total: stale.length, items }, null, 2) }] }
        }
        if (action === 'verify') {
          if (!input.claimId) return { isError: true, content: [{ type: 'text', text: 'claimId 必填' }] }
          const updated = await verifyClaim(wiki, input.claimId, {
            evidence: input.evidence ?? [],
            note: input.note ?? null,
            actor: 'agent:verify',
            policy,
          })
          return { content: [{ type: 'text', text: JSON.stringify({
            ok: true,
            claimId: updated.id,
            last_verified_at: updated.t?.last_verified_at ?? null,
            verify_after: updated.t?.verify_after ?? null,
          }, null, 2) }] }
        }
        return { isError: true, content: [{ type: 'text', text: '未知 action' }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_compact',
    description: '压缩与归档（熵控制）：只产提案，人工批准后才执行。action=scan 只读扫描压缩候选（历史断言归档、休眠实体、取代链折叠、重复 active 报告）；action=propose 把提案入审阅队列，由人在 Studio「管理」页接受后执行；action=list 列出待审压缩提案。Agent 不得自行接受执行；归档不物理删除，每步留 changeset 可撤销。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'propose', 'list'], default: 'scan' },
        limit: { type: 'number', default: 20 },
      },
      required: [],
    },
    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const action = input.action ?? 'scan'
      try {
        if (action === 'scan') {
          const proposals = await buildCompactProposals(wiki)
          const limit = Math.max(1, Number(input.limit) || 20)
          return { content: [{ type: 'text', text: JSON.stringify({ total: proposals.length, shown: Math.min(limit, proposals.length), proposals: proposals.slice(0, limit) }, null, 2) }] }
        }
        if (action === 'propose') {
          const proposals = await buildCompactProposals(wiki)
          const r = await enqueueCompactProposals(wiki, proposals)
          return { content: [{ type: 'text', text: JSON.stringify({ scanned: proposals.length, ...r, hint: '提案已入审阅队列，人工在 Studio「管理」页接受后才执行' }, null, 2) }] }
        }
        if (action === 'list') {
          const items = (await pendingItems(vault, { limit: 200 })).filter((i) => i.payload?.op === 'compact')
          return { content: [{ type: 'text', text: JSON.stringify({ total: items.length, items: items.slice(0, Math.max(1, Number(input.limit) || 20)) }, null, 2) }] }
        }
        return { isError: true, content: [{ type: 'text', text: '未知 action' }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_diff',
    description: '时间旅行（只读，零 LLM）：传 at 返回该时点的断言状态集（as-of）；传 from/to 返回两时点 diff——新增/退休/驳倒/取代/复验/状态与内容变更，附区间 changeset 事件摘要。mode=belief 看记录与退休时间（当时相信什么），mode=valid 看世界有效区间（当时什么成立）。基于 append-only 历史重建，不改库。',
    parameters: {
      type: 'object',
      properties: {
        at: { type: 'string', description: 'as-of 时点（ISO 时间或 now）；与 from 二选一' },
        from: { type: 'string', description: 'diff 起点（ISO 时间）；to 缺省 now' },
        to: { type: 'string', description: 'diff 终点（ISO 时间或 now），缺省 now' },
        mode: { type: 'string', enum: ['belief', 'valid'], default: 'belief' },
        limit: { type: 'number', default: 50, description: '每类/快照最多返回条数' },
      },
      required: [],
    },
    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const mode = input.mode ?? 'belief'
      const limit = Math.max(1, Number(input.limit) || 50)
      try {
        if (input.at) {
          const claims = await asOfVault(wiki, input.at, { mode })
          return { content: [{ type: 'text', text: JSON.stringify({
            at: input.at, mode, total: claims.length,
            claims: claims.slice(0, limit).map((c) => ({
              id: c.id, s: c.s, p: c.p, o: c.o, q: c.q ?? null,
              status: c.status, conf: c.conf ?? null, t: c.t, evCount: (c.ev ?? []).length,
            })),
          }, null, 2) }] }
        }
        if (input.from) {
          const r = await buildDiff(wiki, { from: input.from, to: input.to ?? 'now', mode })
          const diff = {}
          for (const [key, items] of Object.entries(r.diff)) diff[key] = items.slice(0, limit)
          return { content: [{ type: 'text', text: JSON.stringify({
            from: r.from, to: r.to, mode,
            fromCount: r.fromCount, toCount: r.toCount,
            counts: r.counts, diff, events: r.events,
          }, null, 2) }] }
        }
        return { isError: true, content: [{ type: 'text', text: 'at 或 from 必填其一' }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: err.message }] }
      }
    },
  }))

  // ─── 仓库管理工具（批量摄入 / 队列 / 体检 / 索引 / 配置）────────
  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_ingest_batch',
    description: '一键后台批量摄入：支持 notes/ 目录、sources、文件或目录。notes 文本按笔记同步入队（不复制进 sources）；PDF/EPUB/.scroll.html/Office 等未缓存材料在默认 materialMode=worker 下不自动入队，而是返回 workerTasks 由子代理执行（wiki_material analyze→convert/render_pages+read_image→save_markdown→提交缓存），已有缓存的材料自动按缓存笔记入队；materialMode=auto 时保留旧行为，由宿主自动转换成 temp 缓存（engine 可选 auto/opendataloader/markitdown/pymupdf/ocr）；库外纯文本复制到 sources/<内容哈希>/。立即返回 jobId，不会阻塞本轮；用 wiki_jobs 查进度、wait 等待、cancel/retry/resume 管理。默认最多 20 个，超过需 all=true；dryRun=true 只返回将处理的清单与 workerTasks。',
    parameters: {
      type: 'object',
      properties: {
        paths: { type: 'array', items: { type: 'string' }, description: '文件或目录路径（绝对/相对）；目录默认递归' },
        recursive: { type: 'boolean', default: true },
        maxFiles: { type: 'number', default: 20 },
        all: { type: 'boolean', default: false, description: '超过 maxFiles 时确认执行' },
        dryRun: { type: 'boolean', default: false, description: '只扫描并返回将处理的 note/material/source 条目，不启动队列、不复制文件' },
        provider: { type: 'string', description: '临时覆盖模型 provider' },
        model: { type: 'string', description: '临时覆盖模型 ID' },
        engine: { type: 'string', enum: ['auto', 'opendataloader', 'markitdown', 'pymupdf', 'fitz', 'ocr', 'rapidocr'], default: 'auto', description: '材料转换引擎；auto 按 OpenDataLoader→markitdown→PyMuPDF→RapidOCR 依次回退' },
        materialMode: { type: 'string', enum: ['worker', 'auto'], default: 'worker', description: 'worker（默认）：未缓存材料返回 workerTasks，由子代理自主分析/转换/多模态阅读后写缓存再入队；auto：旧行为，宿主队列自动转换材料' },
      },
      required: ['paths'],
    },
    output: textOutput,
    async execute(input, exec) {
      try {
        const vault = requireVault(ctx)
        const rawPaths = Array.isArray(input.paths) ? input.paths : []
        const notesRoot = path.join(vault, 'notes')
        const resolveAbs = (raw) => {
          if (path.isAbsolute(raw)) return raw
          const inVault = path.join(vault, raw)
          return fs.existsSync(inVault) ? inVault : path.resolve(raw)
        }
        const noteTargets = []
        const otherPaths = []
        for (const raw of rawPaths) {
          if (typeof raw !== 'string' || !raw.trim()) continue
          const abs = resolveAbs(raw)
          if (abs === notesRoot || abs.startsWith(notesRoot + path.sep)) noteTargets.push(abs)
          else otherPaths.push(raw)
        }
        const items = []
        const seen = new Set()
        const addItem = (source, kind) => {
          const key = `${kind}\u0000${source}`
          if (seen.has(key)) return
          seen.add(key)
          items.push({ source, kind })
        }
        const ignored = new Set(readIngestIgnores(vault).map((item) => item.path))
        if (noteTargets.length) {
          reconcileNotes(vault)
          const planned = planNoteIngestBatch(vault, noteTargets, { ignored })
          for (const item of planned.items) addItem(item.source, item.kind)
        }
        const plan = planIntake(vault, otherPaths, {
          recursive: input.recursive,
          maxFiles: input.maxFiles ?? DEFAULT_MAX_FILES,
          all: input.all,
        })
        for (const source of plan.sources) addItem(source, 'source')
        const limit = input.maxFiles ?? DEFAULT_MAX_FILES
        if (items.length > limit && input.all !== true) {
          const err = new Error(`本次将处理 ${items.length} 个文件，超过单次上限 ${limit}；确认全部处理请显式带 all=true`)
          err.code = 'INTAKE_TOO_MANY'
          err.count = items.length
          err.maxFiles = limit
          throw err
        }
        const materialMode = input.materialMode === 'auto' ? 'auto' : 'worker'
        const routes = partitionBatchRoutes(items, { materialMode })
        const autoItems = routes.autoItems
        const workerTasks = routes.workerTasks
        const counts = {
          note: items.filter((item) => item.kind === 'note').length,
          material: items.filter((item) => item.kind === 'material').length,
          source: items.filter((item) => item.kind === 'source').length,
          auto: autoItems.length,
          worker: workerTasks.length,
        }
        if (input.dryRun === true) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                dryRun: true,
                count: items.length,
                counts,
                items: autoItems.slice(0, 200),
                autoItems: autoItems.slice(0, 200),
                workerTasks: workerTasks.slice(0, 200),
                itemsTruncated: items.length > 200,
                needsProcessing: plan.needsProcessing.slice(0, 50),
                rejected: plan.rejected.slice(0, 50),
                duplicates: plan.duplicates.length,
                hint: 'autoItems 可直接入队；workerTasks 必须分派给 worker 用 wiki_material 自主执行（analyze→convert/render_pages+read_image→save_markdown→wiki_ingest_batch 缓存入队），不要等待宿主自动转换。需要旧行为可显式传 materialMode=auto。',
              }, null, 2),
            }],
          }
        }
        if (!autoItems.length) {
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                queued: 0,
                jobId: null,
                autoItems: [],
                workerTasks,
                counts,
                copied: 0,
                duplicates: plan.duplicates,
                rejected: plan.rejected,
                needsProcessing: plan.needsProcessing,
                hint: workerTasks.length
                  ? '只有待 worker 处理的材料：请按 workerTasks 建任务并分派给子代理执行（analyze→convert/render_pages+read_image→save_markdown→wiki_ingest_batch 提交缓存），不要只等队列；需要宿主自动转换才显式传 materialMode=auto。'
                  : (plan.needsProcessing.length
                    ? '没有可自动入队的项；needsProcessing 里的文件需要先提取/转换成 .md，把结果作为 .md 路径或缓存再次调用'
                    : '没有新的可摄入文本源'),
              }, null, 2),
            }],
          }
        }
        const copied = applyIntake(plan)
        const model = pickModel(input)
        const job = jobQueueFor(ctx, vault).start(autoItems, {
          provider: model?.provider,
          model: model?.model,
          sessionId: exec?.agent?.id ?? null,
          materialEngine: input.engine || 'auto',
        })
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              jobId: job.id,
              queued: job.total,
              counts,
              workerTasks,
              copied: copied.length,
              duplicates: plan.duplicates.length,
              rejected: plan.rejected.length,
              needsProcessing: plan.needsProcessing.slice(0, 20),
              needsProcessingCount: plan.needsProcessing.length,
              model: model ? `${model.provider}/${model.model}` : 'DSH 默认',
              materialEngine: job.materialEngine ?? 'auto',
              sessionId: job.sessionId,
              autoItems: job.items.slice(0, 50).map((item) => ({ source: item.source, kind: item.kind })),
              summary: summarizeJob(job),
              rejectedDetail: plan.rejected.slice(0, 20),
              next: workerTasks.length
                ? 'autoItems 已入队；workerTasks 需分派子代理执行（wiki_material analyze→convert/render_pages+read_image→save_markdown→wiki_ingest_batch 缓存入队）。用 wiki_jobs get/wait 跟踪 auto job；不要设只监控的 worker。'
                : '用 wiki_jobs action=get/wait 查看进度；每完成约 10 个汇报一次；失败项可 wiki_jobs retry 或 resume。',
            }, null, 2),
          }],
        }
      } catch (err) {
        return {
          isError: true,
          content: [{
            type: 'text',
            text: JSON.stringify({ ok: false, code: err.code, message: err.message, count: err.count, maxFiles: err.maxFiles }, null, 2),
          }],
        }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_material',
    description: '原始材料转换与多模态兜底：status 查缓存状态；analyze 只读探测页数/文本层/低文本页/图片/加密与建议策略（PDF/EPUB/scroll），供 worker 自主决策；convert 用本地引擎转换 PDF/EPUB/.scroll.html/Office（engine=auto 依次尝试 OpenDataLoader PDF→markitdown→PyMuPDF→RapidOCR）；render_pages 把 PDF 页面渲染成 PNG，供多模态模型/子代理用 read_image 阅读；save_markdown 把模型/子代理整理出的 Markdown 写入 temp 缓存（append=true 可分段追加），随后 wiki_ingest_batch 即可复用。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'analyze', 'convert', 'render_pages', 'save_markdown'], default: 'status' },
        path: { type: 'string', description: '材料路径（库内相对路径或绝对路径），如 notes/某目录/paper.pdf' },
        engine: { type: 'string', enum: ['auto', 'opendataloader', 'markitdown', 'pymupdf', 'fitz', 'ocr', 'rapidocr'], default: 'auto' },
        force: { type: 'boolean', default: false, description: '强制重新转换（忽略已有缓存）' },
        pages: { type: 'string', description: 'render_pages 的页码，如 1-3,5；缺省全部（受 maxPages 限制）' },
        dpi: { type: 'number', default: 120 },
        maxPages: { type: 'number', default: 60 },
        markdown: { type: 'string', description: 'save_markdown 写入的完整 Markdown 正文' },
        append: { type: 'boolean', default: false, description: 'save_markdown 为 true 时追加到已有缓存（按页分段整理后顺序拼接）' },
      },
      required: ['path'],
    },
    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const raw = String(input.path ?? '').trim()
      if (!raw) throw new Error('path 必填')
      const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(vault, raw)
      const rel = path.relative(vault, abs).replace(/\\/g, '/')
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`材料路径必须位于知识库内：${raw}`)
      const action = input.action ?? 'status'
      if (action === 'status') {
        const exists = fs.existsSync(abs) && fs.statSync(abs).isFile()
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              path: rel,
              exists,
              cacheable: isCacheableMaterial(rel),
              cache: exists ? findMaterialCache(vault, rel) : null,
              hint: exists
                ? '没有缓存时可用 convert 转换；PDF 复杂版面或转换失败时用 render_pages + read_image（多模态模型/子代理）理解页面，再 save_markdown。'
                : '材料文件不存在',
            }, null, 2),
          }],
        }
      }
      if (action === 'analyze') {
        const analyzed = await analyzeMaterial(vault, rel)
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              ...analyzed,
              hint: analyzed.needsVision
                ? '低文本/多图/扫描版面：优先用 render_pages 分批渲染页面，再用 read_image 阅读并整理 Markdown；也可先尝试 convert 本地引擎。'
                : '可先用 convert 本地引擎转换并检查质量；复杂图表/公式页再用 render_pages + read_image 补充。',
            }, null, 2),
          }],
        }
      }
      if (!isCacheableMaterial(rel)) throw new Error(`不是可转换材料：${rel}`)
      if (action === 'convert') {
        const result = await convertMaterialToCache(vault, rel, {
          force: input.force === true,
          engine: input.engine || 'auto',
        })
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              path: rel,
              ...result,
              hint: '转换结果已写入 temp 缓存；可用 wiki_ingest_batch 纳入队列（会自动复用缓存），或继续转换下一个材料。',
            }, null, 2),
          }],
        }
      }
      if (action === 'render_pages') {
        const result = await renderMaterialPages(vault, rel, {
          pages: String(input.pages ?? ''),
          dpi: Number(input.dpi) || 120,
          maxPages: Math.max(1, Math.min(200, Number(input.maxPages) || 60)),
        })
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              path: rel,
              ...result,
              hint: '用 read_image 读取 pages 中的 PNG（或交给多模态子代理逐页阅读），整理出的 Markdown 用 wiki_material action=save_markdown 写回缓存；不要只读取文件名猜测内容。',
            }, null, 2),
          }],
        }
      }
      if (action === 'save_markdown') {
        const cache = saveMaterialMarkdown(vault, rel, input.markdown, { append: input.append === true })
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              path: rel,
              cache,
              hint: 'Markdown 已写入 temp 缓存；用 wiki_ingest_batch（缓存已存在时会按缓存笔记自动入队）或 wiki_jobs retry 继续摄入。',
            }, null, 2),
          }],
        }
      }
      throw new Error(`未知 action：${action}`)
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_jobs',
    description: '摄入队列管理：list 列表（含全局并发占用与每组进度摘要）、get 单任务详情（summary + 分页 items）、wait 阻塞等待至多 timeoutMs 到终态或超时、cancel 取消、clear 清空已结束、retry 重试失败项、resume 续跑中断/取消的批次。每 10 个一组的摘要见 summary.groups，适合向用户分批汇报。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'get', 'wait', 'cancel', 'clear', 'retry', 'resume'], default: 'list' },
        id: { type: 'string', description: '任务 ID（get/wait/cancel/retry/resume 必填）' },
        timeoutMs: { type: 'number', default: 30000, description: 'wait 最多等待毫秒数（1s–300s），到终态或超时返回' },
        groupSize: { type: 'number', default: 10, description: '进度摘要每组条目数' },
        limit: { type: 'number', default: 50, description: 'get/wait 返回 items 的最大条数' },
        offset: { type: 'number', default: 0, description: 'get/wait items 起始偏移' },
      },
      required: ['action'],
    },
    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const queue = jobQueueFor(ctx, vault)
      const action = input.action ?? 'list'
      const groupSize = Math.max(1, Number(input.groupSize) || 10)
      const limit = Math.max(1, Math.min(200, Number(input.limit) || 50))
      const offset = Math.max(0, Number(input.offset) || 0)
      const pack = (job, extra = {}) => ({
        ok: true,
        ...extra,
        summary: summarizeJob(job, { groupSize }),
        itemCount: Array.isArray(job?.items) ? job.items.length : 0,
        offset,
        limit,
        items: (job?.items ?? []).slice(offset, offset + limit),
      })
      try {
        if (action === 'list') {
          const jobs = queue.list().map((job) => summarizeJob(job, { groupSize }))
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, slots: ingestSlots(), jobs }, null, 2) }] }
        }
        if (action === 'clear') {
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, jobs: queue.clearFinished().map((job) => summarizeJob(job, { groupSize })) }, null, 2) }] }
        }
        if (!input.id) throw new Error(action + ' 需要 id')
        if (action === 'wait') {
          const waited = await waitForJob(queue, input.id, { timeoutMs: input.timeoutMs ?? 30000, groupSize })
          return { content: [{ type: 'text', text: JSON.stringify(pack(waited.job, { timedOut: waited.timedOut }), null, 2) }] }
        }
        let job
        if (action === 'get') job = queue.get(input.id)
        else if (action === 'cancel') job = queue.cancel(input.id)
        else if (action === 'retry') job = queue.retry(input.id)
        else if (action === 'resume') job = queue.resume(input.id)
        if (!job) throw new Error('任务不存在：' + input.id)
        return { content: [{ type: 'text', text: JSON.stringify(pack(job), null, 2) }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, message: err.message }, null, 2) }] }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_lint',
    description: '知识库体检。scan=结构体检（零 LLM：孤儿页/缺页/无证据/断链/过期/重复/索引漂移/本体外谓词）+ 冲突清单 conflicts + 一词多义嫌疑 polysemy + 结构缺口 gaps；gaps=语义缺口（要显式开，花模型调用；建议持久化到未知问题地图/问题台账，不写断言或本体）+ 缺口台账摘要 questionLedger（零 LLM；传 question 可把研究问题登记进台账并评估「原子要求—证据覆盖」）；entities=无效实体诊断（数字/日期/数量伪实体 + 同物多名候选，零 LLM 只读）；cleanup=把诊断结果批量转为清理提案入审阅队列（不改库，人工在 Studio 管理页接受后才退休/合并）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['scan', 'gaps', 'entities', 'cleanup'], default: 'scan' },
        limit: { type: 'number', default: 100, description: 'scan 最多返回多少条问题 / cleanup 最多入队多少条提案' },
        maxEntities: { type: 'number', default: 60, description: 'gaps 采样实体数' },
        maxClaims: { type: 'number', default: 80, description: 'gaps 采样断言数' },
        question: { type: 'string', description: 'gaps 时可选：把该研究问题登记进缺口台账并评估证据覆盖（问题—原子要求—覆盖）' },
        noise: { type: 'boolean', default: true, description: 'cleanup 是否纳入伪实体退休提案' },
        duplicates: { type: 'boolean', default: true, description: 'cleanup 是否纳入同物多名合并提案' },
      },
      required: ['action'],
    },
    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      try {
        if ((input.action ?? 'scan') === 'gaps') {
          if (!ctx.llm) throw new Error('DSH LLM 服务不可用，无法做语义扫描')
          const model = pickModel(input)
          const chat = makeChatLlm(ctx, { model, purpose: 'wiki-gap-scan' })
          const result = await scanGaps(wiki, {
            chat,
            maxEntities: Math.max(10, Math.min(200, Number(input.maxEntities) || 60)),
            maxClaims: Math.max(10, Math.min(300, Number(input.maxClaims) || 80)),
          })
          const persistedScan = await saveSemanticGapScan(wiki, result)
          // P1-B：显式提交的研究问题登记进缺口台账；台账摘要随 gaps 一并返回（零 LLM 部分）
          let registeredQuestion = null
          if (input.question && String(input.question).trim()) {
            registeredQuestion = await registerQuestion(wiki, { text: input.question, source: 'lint' })
          }
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result, semanticScan: persistedScan, questionLedger: ledgerSummary(vault), ...(registeredQuestion ? { registeredQuestion } : {}) }, null, 2) }] }
        }
        if (input.action === 'entities') {
          const { diagnoseEntities } = await import('./src/core/entity-cleanup.js')
          const diag = diagnoseEntities(wiki)
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...diag }, null, 2) }] }
        }
        if (input.action === 'cleanup') {
          const { proposeCleanup } = await import('./src/core/entity-cleanup.js')
          const r = await proposeCleanup(wiki, {
            noise: input.noise !== false,
            duplicates: input.duplicates !== false,
            limit: Math.max(1, Math.min(200, Number(input.limit) || 50)),
          })
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...r }, null, 2) }] }
        }
        const result = await lintVault(wiki, { limit: Math.max(10, Math.min(400, Number(input.limit) || 100)) })
        const kh = await scanKnowledgeHealth(wiki)
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, ...result, conflicts: kh.conflicts, polysemy: kh.polysemy, gaps: kh.gaps }, null, 2) }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, message: err.message }, null, 2) }] }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_index',
    description: '索引维护：stats 统计、rebuild 重建搜索索引与页面/index、verify 核对漂移、repair 修复可重建物（不动断言与本体）。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['stats', 'rebuild', 'verify', 'repair'], default: 'stats' },
      },
      required: ['action'],
    },
    output: textOutput,
    async execute(input) {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const action = input.action ?? 'stats'
      try {
        if (action === 'stats') {
          const entities = wiki.entities()
          const claims = await wiki.allClaims()
          const pages = countWikiPages(wiki.P.wiki)
          const idx = wiki.loadSearchIndex()
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({
                ok: true,
                entities: Object.keys(entities).length,
                claims: claims.length,
                pages,
                searchDocs: idx.docs.size,
                indexLines: countLines(path.join(wiki.P.wiki, 'index.md')),
                fullIndexLines: countLines(path.join(wiki.P.wiki, 'index.full.md')),
              }, null, 2),
            }],
          }
        }
        if (action === 'rebuild' || action === 'repair') {
          const rendered = await wiki.renderAll()
          await wiki.rebuildIndex()
          // 重建时重跑本体规则推导：关联是可重算物，不靠手工维护
          let derived = null
          try { derived = await deriveRelations(wiki) } catch (err) { derived = { error: err.message } }
          if (action === 'repair') {
            const { writeSchema } = await import('./src/core/schema-gen.js')
            const ont = wiki.readOntology()
            if (ont) writeSchema(vault, ont)
          }
          const after = await lintVault(wiki, { limit: 10 })
          return {
            content: [{
              type: 'text',
              text: JSON.stringify({ ok: true, action, renderedPages: rendered.pages, remaining: after.counts, derivedRelations: derived && !derived.error ? { derived: derived.derived, rejected: derived.rejected, byRule: derived.byRule } : derived }, null, 2),
            }],
          }
        }
        const issues = await lintVault(wiki, { limit: 20 })
        const driftKinds = ['index_drift', 'entity_page_missing', 'broken_wikilink', 'duplicate_canonical']
        const drift = {}
        for (const k of driftKinds) drift[k] = issues.counts[k] ?? 0
        const ok = Object.values(drift).every((n) => n === 0)
        return { content: [{ type: 'text', text: JSON.stringify({ ok, drift, sample: issues.issues.slice(0, 10) }, null, 2) }] }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, message: err.message }, null, 2) }] }
      }
    },
  }))

  lifecycle.disposers.push(registerWikiTool({
    name: 'wiki_config',
    description: '插件配置读写与修复。get 查看；set 改白名单字段（searchOpenMode/graph*/reviewLimit/maxIngestConcurrency/agentEnabled、库列表）；repair 修重复库项、活动库不在列表、越界数值。模型按单次操作选择，不设插件级默认模型。',
    parameters: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'repair'], default: 'get' },
        settings: { type: 'object', description: '要改的设置字段（白名单）' },
        agentEnabled: { type: 'boolean' },
        addVault: { type: 'object', description: '{path, name?}' },
        activeVault: { type: 'string', description: '切换到某个库（不在列表会自动加入）' },
        removeVault: { type: 'string', description: '从列表移除某个库（不删文件，不能是当前库）' },
      },
      required: ['action'],
    },
    output: textOutput,
    async execute(input) {
      const action = input.action ?? 'get'
      try {
        if (action === 'repair') {
          const { repairPluginConfig } = await import('./src/core/config-repair.js')
          const { config, changes } = repairPluginConfig(readPluginConfig())
          writePluginConfig(config)
          return { content: [{ type: 'text', text: JSON.stringify({ ok: true, changes, config }, null, 2) }] }
        }
        if (action === 'set') {
          const patch = {}
          if (input.settings && typeof input.settings === 'object') {
            const incoming = {}
            for (const k of SETTINGS_KEYS) {
              if (Object.prototype.hasOwnProperty.call(input.settings, k)) incoming[k] = input.settings[k]
            }
            patch.settings = normalizeSettings({ ...readSettings(), ...incoming }).settings
          }
          if (typeof input.agentEnabled === 'boolean') patch.agentEnabled = input.agentEnabled
          const cfg = readPluginConfig()
          const vaults = [...(cfg.vaults ?? [])]
          if (input.addVault?.path) {
            if (!vaults.some((v) => v.path === input.addVault.path)) {
              vaults.push({
                path: input.addVault.path,
                name: input.addVault.name || input.addVault.path.split(/[\\/]/).filter(Boolean).pop() || input.addVault.path,
                addedAt: new Date().toISOString(),
              })
            }
            patch.vaults = vaults
          }
          if (input.activeVault) {
            if (!vaults.some((v) => v.path === input.activeVault)) {
              vaults.push({ path: input.activeVault, name: input.activeVault.split(/[\\/]/).filter(Boolean).pop() || input.activeVault, addedAt: new Date().toISOString() })
            }
            patch.vaults = vaults
            patch.activeVault = input.activeVault
          }
          if (input.removeVault) {
            patch.vaults = removeVaultEntry({ vaults, activeVault: patch.activeVault ?? cfg.activeVault ?? null }, input.removeVault)
          }
          writePluginConfig(patch)
          await ensureNotesWatcher(ctx, lifecycle)
        }
        return {
          content: [{
            type: 'text',
            text: JSON.stringify({
              ok: true,
              config: readPluginConfig(),
              settings: readSettings(),
              models: await listAvailableModels(ctx).catch(() => []),
            }, null, 2),
          }],
        }
      } catch (err) {
        return { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, message: err.message }, null, 2) }] }
      }
    },
  }))

  // ─── HTTP 路由（给 Client 面板用）─────────────────────────────
  lifecycle.disposers.push(webServerService.register({
    kind: 'exact',
    path: '/__dsh-llm-wiki/api-v1',
    // DSH 0.3+ 默认要求 DSH 登录 Cookie；外部浏览器打开的 Studio 没有该 Cookie，
    // 只对携带合法插件 token 的请求显式允许匿名准入。其余请求继续走 DSH 认证。
    auth: (request) => studioTokenAuth(request, lifecycle.studioToken),
    async handler(req, res) {
      try {
        const body = await readBody(req)
        const { action, payload } = JSON.parse(body || '{}')
        const result = await handleApi({ llm: llmService, webServer: webServerService, tools: toolsService, clientModules: ctx.clientModules, studioToken: lifecycle.studioToken }, action, payload)
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: true, result }))
      } catch (err) {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: err.message, code: err.code }))
      }
    },
  }))

  // ─── Wiki Studio（知识只读；设置页另有认证写入接口）──────────────
  // HTML 与数据分离；数据要求 DSH 下发的随机 token，避免同机网页随意读取笔记分类。
  lifecycle.disposers.push(webServerService.register({
    kind: 'exact',
    path: '/__dsh-llm-wiki/studio',
    auth: 'anonymous',
    async handler(req, res) {
      if (!hasStudioToken(req)) {
        res.statusCode = 403
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end('Studio 链接已失效，请从 DSH 重新打开 Wiki Studio')
        return
      }
      try {
        const { renderStudioPage } = await import('./src/host/studio-page.js')
        res.statusCode = 200
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(renderStudioPage())
      } catch (err) {
        res.statusCode = 500
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.end('Studio 页面生成失败：' + err.message)
      }
    },
  }))

  lifecycle.disposers.push(webServerService.register({
    kind: 'exact',
    path: '/__dsh-llm-wiki/studio-data',
    auth: 'anonymous',
    async handler(req, res) {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const authorized = url.searchParams.get('token') === lifecycle.studioToken
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      if (!authorized) {
        res.statusCode = 403
        res.end(JSON.stringify({ ok: false, error: 'Studio 链接已失效，请从 DSH 重新打开', code: 'STUDIO_TOKEN' }))
        return
      }
      try {
        const result = await computeStudioSummary({ llm: llmService, webServer: webServerService, tools: toolsService })
        res.statusCode = 200
        res.end(JSON.stringify({ ok: true, result }))
      } catch (err) {
        res.statusCode = 200
        res.end(JSON.stringify({ ok: false, error: err.message, code: err.code }))
      }
    },
  }))

  // Studio 设置：读需 token；写还需同源 Origin，且只接受现有设置白名单。
  lifecycle.disposers.push(webServerService.register({
    kind: 'exact',
    path: '/__dsh-llm-wiki/studio-settings',
    auth: 'anonymous',
    async handler(req, res) {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const token = req.headers['x-wiki-studio-token'] || url.searchParams.get('token')
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      if (token !== lifecycle.studioToken) {
        res.statusCode = 403
        res.end(JSON.stringify({ ok: false, error: 'Studio 设置链接已失效，请从 DSH 重新打开', code: 'STUDIO_TOKEN' }))
        return
      }
      const apiCtx = { llm: llmService, webServer: webServerService, tools: toolsService, clientModules: ctx.clientModules, studioToken: lifecycle.studioToken }
      try {
        if (req.method === 'POST') {
          const expectedOrigin = `http://${req.headers.host}`
          if (req.headers.origin !== expectedOrigin) {
            res.statusCode = 403
            res.end(JSON.stringify({ ok: false, error: '设置保存只允许 Studio 同源请求', code: 'STUDIO_ORIGIN' }))
            return
          }
          if (Number(req.headers['content-length'] || 0) > 65536) {
            res.statusCode = 413
            res.end(JSON.stringify({ ok: false, error: '设置内容过大', code: 'SETTINGS_TOO_LARGE' }))
            return
          }
          const body = await readBody(req)
          if (body.length > 65536) {
            res.statusCode = 413
            res.end(JSON.stringify({ ok: false, error: '设置内容过大', code: 'SETTINGS_TOO_LARGE' }))
            return
          }
          const payload = JSON.parse(body || '{}')
          await handleApi(apiCtx, 'saveSettings', payload)
          const result = await studioSettingsPayload(apiCtx)
          res.statusCode = 200
          res.end(JSON.stringify({ ok: true, result }))
          return
        }
        if (req.method !== 'GET') {
          res.statusCode = 405
          res.setHeader('allow', 'GET, POST')
          res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }))
          return
        }
        const result = await studioSettingsPayload(apiCtx)
        res.statusCode = 200
        res.end(JSON.stringify({ ok: true, result }))
      } catch (err) {
        res.statusCode = 200
        res.end(JSON.stringify({ ok: false, error: err.message, code: err.code }))
      }
    },
  }))

  // Studio 摄入：扫描候选与队列 GET；启动/取消/续跑 POST，全部走 Host 白名单。
  lifecycle.disposers.push(webServerService.register({
    kind: 'exact',
    path: '/__dsh-llm-wiki/studio-ingest',
    auth: 'anonymous',
    async handler(req, res) {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1')
      const token = req.headers['x-wiki-studio-token'] || url.searchParams.get('token')
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      if (token !== lifecycle.studioToken) {
        res.statusCode = 403
        res.end(JSON.stringify({ ok: false, error: 'Studio 摄入链接已失效，请从 DSH 重新打开', code: 'STUDIO_TOKEN' }))
        return
      }
      const apiCtx = { llm: llmService, webServer: webServerService, tools: toolsService, clientModules: ctx.clientModules, studioToken: lifecycle.studioToken }
      try {
        if (req.method === 'POST') {
          const expectedOrigin = `http://${req.headers.host}`
          if (req.headers.origin !== expectedOrigin) {
            res.statusCode = 403
            res.end(JSON.stringify({ ok: false, error: '摄入操作只允许 Studio 同源请求', code: 'STUDIO_ORIGIN' }))
            return
          }
          if (Number(req.headers['content-length'] || 0) > 1048576) {
            res.statusCode = 413
            res.end(JSON.stringify({ ok: false, error: '摄入请求过大', code: 'INTAKE_TOO_LARGE' }))
            return
          }
          const body = await readBody(req)
          if (body.length > 1048576) {
            res.statusCode = 413
            res.end(JSON.stringify({ ok: false, error: '摄入请求过大', code: 'INTAKE_TOO_LARGE' }))
            return
          }
          const { action, payload = {} } = JSON.parse(body || '{}')
          const actions = {
            start: 'startIngestBatch',
            cancel: 'cancelIngestJob',
            retry: 'retryIngestJob',
            resume: 'resumeIngestJob',
            clear: 'clearIngestJobs',
          }
          if (!actions[action]) throw new Error('不支持的摄入操作：' + action)
          const actionResult = await handleApi(apiCtx, actions[action], payload)
          const result = { actionResult, ...(await studioIntakePayload(apiCtx, { jobsOnly: true })) }
          res.statusCode = 200
          res.end(JSON.stringify({ ok: true, result }))
          return
        }
        if (req.method !== 'GET') {
          res.statusCode = 405
          res.setHeader('allow', 'GET, POST')
          res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }))
          return
        }
        const result = await studioIntakePayload(apiCtx, { jobsOnly: url.searchParams.get('view') === 'jobs' })
        res.statusCode = 200
        res.end(JSON.stringify({ ok: true, result }))
      } catch (err) {
        res.statusCode = 200
        res.end(JSON.stringify({ ok: false, error: err.message, code: err.code, details: err.details }))
      }
    },
  }))

  // ─── 图谱独立页面（浏览器渲染）────────────────────────────────
  // 面板内的 SVG 会被外层滚动容器和指针事件争抢，滚轮/拖拽不可靠；
  // 这两个路由把图谱交给真正的浏览器视口渲染，DSH 内只留一个入口按钮。
  lifecycle.disposers.push(webServerService.register({
    kind: 'exact',
    path: '/__dsh-llm-wiki/graph',
    auth: 'anonymous',
    async handler(req, res) {
      if (!hasStudioToken(req)) {
        res.statusCode = 403
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end('图谱链接已失效，请从 DSH 重新打开 Wiki Studio 后再进入图谱')
        return
      }
      try {
        const { renderGraphPage } = await import('./src/host/graph-page.js')
        res.statusCode = 200
        res.setHeader('content-type', 'text/html; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(renderGraphPage())
      } catch (err) {
        res.statusCode = 500
        res.setHeader('content-type', 'text/plain; charset=utf-8')
        res.end('图谱页面生成失败：' + err.message)
      }
    },
  }))

  lifecycle.disposers.push(webServerService.register({
    kind: 'exact',
    path: '/__dsh-llm-wiki/graph-data',
    auth: 'anonymous',
    async handler(req, res) {
      if (!hasStudioToken(req)) { rejectInvalidStudioToken(res, '图谱'); return }
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const num = (v) => (v == null ? undefined : Number(v))
        // view=knowledge：只返回知识健康文本数据（缺口/冲突/多义），不携带图谱节点，供左侧栏文本选项卡
        if (url.searchParams.get('view') === 'knowledge') {
          const vault = requireVault({ llm: llmService, webServer: webServerService, tools: toolsService })
          const wiki = new Wiki(vault)
          const kh = await scanKnowledgeHealth(wiki)
          const result = {
            knowledge: {
              conflicts: kh.conflicts.total,
              polysemy: kh.polysemy.total,
              gaps: kh.gaps.total,
              gapsBySeverity: kh.gaps.bySeverity,
              gapsList: kh.gaps.gaps.slice(0, 200),
              conflictsList: kh.conflicts.conflicts.slice(0, 100),
              explicitConflicts: kh.conflicts.explicit.slice(0, 100),
              polysemyList: kh.polysemy.suspects.slice(0, 100),
              questionLedger: ledgerSummary(vault),
            },
          }
          res.statusCode = 200
          res.setHeader('content-type', 'application/json; charset=utf-8')
          res.setHeader('cache-control', 'no-store')
          res.end(JSON.stringify({ ok: true, result }))
          return
        }
        const result = await computeGraphPayload(
          { llm: llmService, webServer: webServerService, tools: toolsService },
          {
            maxNodes: num(url.searchParams.get('maxNodes')),
            width: num(url.searchParams.get('width')),
            height: num(url.searchParams.get('height')),
          },
        )
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.setHeader('cache-control', 'no-store')
        res.end(JSON.stringify({ ok: true, result }))
      } catch (err) {
        res.statusCode = 200
        res.setHeader('content-type', 'application/json; charset=utf-8')
        res.end(JSON.stringify({ ok: false, error: err.message, code: err.code }))
      }
    },
  }))

  // 图谱节点详情：实体 / 本体关联 / 断言 / 邻居 / 笔记片段（只读）
  lifecycle.disposers.push(webServerService.register({
    kind: 'exact',
    path: '/__dsh-llm-wiki/graph-node',
    auth: 'anonymous',
    async handler(req, res) {
      if (!hasStudioToken(req)) { rejectInvalidStudioToken(res, '图谱'); return }
      res.setHeader('content-type', 'application/json; charset=utf-8')
      res.setHeader('cache-control', 'no-store')
      try {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        const id = url.searchParams.get('id')
        if (!id) throw new Error('缺少 id 参数')
        const result = await computeNodeDetail({ llm: llmService, webServer: webServerService, tools: toolsService }, id)
        res.statusCode = 200
        res.end(JSON.stringify({ ok: true, result }))
      } catch (err) {
        res.statusCode = 200
        res.end(JSON.stringify({ ok: false, error: err.message, code: err.code }))
      }
    },
  }))

  // Agent 接入开关：开启后向每次模型步骤注入库摘要（不注入全量索引）。
  lifecycle.disposers.push(ctx.systemPrompt.section({
    name: 'llmWikiPlus',
    order: 850,
    text: () => {
      const cfg = readPluginConfig()
      if (!cfg.agentEnabled) return ''
      const vault = currentVault(ctx)
      if (!vault) return ''
      try {
        const wiki = new Wiki(vault)
        const ont = wiki.readOntology()
        const purpose = fs.existsSync(wiki.P.purpose)
          ? fs.readFileSync(wiki.P.purpose, 'utf8').slice(0, 1200)
          : ''
        const notesPolicy = loadNotesPolicy(vault, { create: false })
        const policyRules = (notesPolicy.rules ?? []).slice(0, 14)
          .map((rule) => `${rule.match}→${rule.class}`).join('、')
        return `当前挂载 LLM Wiki 库：${vault}
可用工具（18 个）：wiki_search（快查）、wiki_ask（深查：impact/history/dispute/gap）、wiki_page、wiki_ontology、wiki_ingest（单篇/单源/全 dirty 同步）、wiki_ingest_batch（批量目录/材料摄入，后台队列）、wiki_jobs（队列：list/get/wait/cancel/retry/resume）、wiki_material（材料转换引擎/PDF 页面渲染/写入多模态 Markdown 缓存）、wiki_lint、wiki_index、wiki_config、wiki_assert、wiki_review、wiki_health、wiki_verify、wiki_diff、wiki_compact、wiki_research。
工作规则（必须遵守）：
1. 摄入、PDF/EPUB/.scroll.html 材料转换、队列查看一律使用 wiki_* 工具；不要通过 terminal/curl 操作 Studio 网页接口，不要自己另写后台摄入脚本或绕过插件队列。
2. 纯文本/笔记/sources 批量摄入用 wiki_ingest_batch（可先 dryRun 查看清单），自动入持久队列并立即返回 jobId。**未缓存的 PDF/EPUB/.scroll.html/Office 材料默认 materialMode=worker：不会自动入队，而是返回 workerTasks**；只有显式 materialMode=auto 才由宿主队列自动转换。已有 temp 缓存的材料会自动按缓存笔记入队。notes 目录规则已递归生效：excluded 的文件（如 *.json、*.py 或路径通配）不会进入候选，自定义类别只要不是 excluded/technical 都按笔记处理。
3. 进度用 wiki_jobs（list/get/wait）查询；每完成约 10 个向用户汇报一次进度与失败项。
4. 你是 leader：先规划批次与验收标准（可先 dryRun 盘点），建共享任务（team_task_*，可加依赖），再调度 subagent / Agent Teams 作为 worker。纯文本/轻量任务你可直接执行或入队；**复杂材料（workerTasks）必须交给 worker 亲自执行，不允许创建只负责监控队列的 worker**。每个 worker 负责约 10 个材料或一个子目录，自主完成分析/转换/多模态阅读/写缓存并提交入库，返回“完成数/失败数/异常/证据/jobId”；你负责汇总验收、核对失败项、必要时重试或重派。
5. 单篇笔记同步用 wiki_ingest note=...；全库 dirty 用 allDirty=true。
6. 复杂材料由 worker 自主执行（不限制单一手段）：先 wiki_material action=analyze 探测页数/文本层/低文本页/图片/加密与建议策略；可本地 convert（OpenDataLoader PDF 若安装 → markitdown → PyMuPDF → RapidOCR），也可用 render_pages 把 PDF 页面渲染为 PNG，以 read_image 亲读页面（可分批 pages，配合 save_markdown append=true 写入/追加缓存），再以 wiki_ingest_batch 提交缓存笔记（缓存存在时自动入队，不会回到宿主自动转换）。worker 优先选择支持图像输入且与摄入队列不同 provider/model 的模型；没有独立通道时只设一个执行 worker，不增设监控 worker，也不高频轮询；leader 自己低频 wiki_jobs wait。不要把“无法转换”当成终点；也不要在摄入队列上用同一供应商并发挤兑。
目录规则：默认类别 ${notesPolicy.default}；类别 ${Object.keys(notesPolicy.classes ?? {}).join('、') || '（默认）'}；规则 ${policyRules || '（默认）'}。调整目录规则需在 Studio「笔记与分类」由人工保存，不要绕过确认直接改策略。
规则：本体与既有断言的变更必须用 propose，人工在 UI 批准/接受后才生效；修复只动可重建物（索引/页面/断链）。
本体版本：${ont?.version ?? '未知'}；类：${Object.keys(ont?.classes ?? {}).join('、')}。
${purpose}`
      } catch {
        return `当前挂载 LLM Wiki 库：${vault}，但读取失败。`
      }
    },
  }))

  // 启动即做一次结构对账并监听 notes；不包含任何 LLM 调用。
  void ensureNotesWatcher(ctx, lifecycle).catch((error) => console.warn('[dsh-llm-wiki-plus] watcher 启动失败：', error.message))
  // 首次摘要预热；之后首页直接读内存缓存，过期后后台刷新，不阻塞其他页面。
  setTimeout(() => { computeStudioSummary(ctx).catch(() => {}) }, 1200)

  // logger 不在 inject 里，用 console 兜底
  try { ctx.logger?.info?.('[dsh-llm-wiki-plus] 已挂载') } catch { console.log('[dsh-llm-wiki-plus] 已挂载') }
}

/** 图谱独立页面在本机 Web 服务上的地址；桌面壳里 location.origin 是 dsh-app://，不能用。 */
function graphUrlFor(ctx) {
  try {
    const origin = ctx?.webServer?.getOrigin?.()
    if (!origin || !ctx?.studioToken) return null
    const fixed = String(origin).replace(/\/\/(0\.0\.0\.0|\[::\]|::)/, '//127.0.0.1')
    return fixed.replace(/\/+$/, '') + '/__dsh-llm-wiki/graph?token=' + encodeURIComponent(ctx.studioToken)
  } catch {
    // getOrigin 在 listen 之前会抛错，此时前端显示“尚未就绪”
    return null
  }
}

function studioUrlFor(ctx, view = null) {
  try {
    const origin = ctx?.webServer?.getOrigin?.()
    if (!origin || !ctx?.studioToken) return null
    const fixed = String(origin).replace(/\/\/(0\.0\.0\.0|\[::\]|::)/, '//127.0.0.1')
    const suffix = view && ['home', 'notes', 'health', 'help', 'settings', 'ingest'].includes(view) ? '&view=' + view : ''
    return fixed.replace(/\/+$/, '') + '/__dsh-llm-wiki/studio?token=' + encodeURIComponent(ctx.studioToken) + suffix
  } catch {
    return null
  }
}

/** 图谱数据：API 与浏览器页面共用同一份计算。 */
async function computeGraphPayload(ctx, payload = {}) {
  const vault = requireVault(ctx)
  const wiki = new Wiki(vault)
  const { buildGraph } = await import('./src/core/graph-index.js')
  const { layoutGraph } = await import('./src/core/graph-layout.js')
  const entities = wiki.entities()
  const claims = await wiki.allClaims()
  const g = buildGraph(claims, entities)
  // 算度数
  const degree = new Map()
  for (const c of claims) {
    if (typeof c.o === 'string' && c.o.startsWith('ent_')) {
      degree.set(c.s, (degree.get(c.s) ?? 0) + 1)
      degree.set(c.o, (degree.get(c.o) ?? 0) + 1)
    }
  }
  const cap = Math.max(50, Math.min(12000, Number(payload.maxNodes || readSettings().graphMaxNodes) || 400))
  let nodeList = [...g.nodes.values()].map((n) => ({
    id: n.id,
    canonical: n.canonical,
    type: n.type,
    degree: degree.get(n.id) ?? 0,
  }))
  const totalNodes = nodeList.length
  if (nodeList.length > cap) {
    nodeList = nodeList.sort((a, b) => b.degree - a.degree).slice(0, cap)
  }
  const allowed = new Set(nodeList.map((n) => n.id))
  const nodes = nodeList
  const edges = []
  for (const n of g.nodes.values()) {
    if (!allowed.has(n.id)) continue
    for (const [p, set] of n.out) {
      for (const { target, claim } of set) {
        if (!allowed.has(target)) continue
        const cid = typeof claim === 'string' ? claim : claim?.id
        edges.push({ s: n.id, o: target, p, claim: cid })
      }
    }
  }
  const layout = layoutGraph(nodes, edges, { width: payload.width ?? 900, height: payload.height ?? 600 })
  return {
    vault,
    nodes: layout.nodes,
    edges: layout.edges,
    stats: { ...g.stats(), shownNodes: nodes.length, totalNodes, capped: totalNodes > nodes.length },
  }
}

async function computeNodeDetail(ctx, id) {
  const vault = requireVault(ctx)
  const wiki = new Wiki(vault)
  const entities = wiki.entities()
  const entity = entities[id]
  if (!entity) {
    const err = new Error('实体不存在：' + id)
    err.code = 'NODE_NOT_FOUND'
    throw err
  }
  const ont = wiki.readOntology() || {}
  const claims = await wiki.allClaims()
  const related = claims.filter((c) => c.s === id || (typeof c.o === 'string' && c.o === id))
  const shown = related.slice(0, 60)
  const predicates = [...new Set(related.map((c) => c.p))].map((p) => {
    const def = ont.properties?.[p]
    return def
      ? { p, domain: def.domain ?? [], range: def.range ?? [], conflict: def.conflict ?? null, transitive: !!def.transitive, inverse: def.inverse ?? null }
      : { p, unknown: true }
  })
  const neighborsMap = new Map()
  for (const c of related) {
    const dir = c.s === id ? 'out' : 'in'
    const otherId = dir === 'out' ? (typeof c.o === 'string' ? c.o : null) : c.s
    if (!otherId || otherId === id || !entities[otherId]) continue
    const key = `${otherId}|${c.p}|${dir}`
    if (!neighborsMap.has(key)) {
      neighborsMap.set(key, { id: otherId, canonical: entities[otherId].canonical, type: entities[otherId].type, p: c.p, dir, claimId: c.id, status: c.status })
    }
  }
  const srcs = []
  for (const c of shown) for (const ev of (c.ev ?? [])) {
    if (ev?.src && !srcs.some((s) => s.src === ev.src)) srcs.push({ src: ev.src, loc: ev.loc ?? null })
  }
  const excerpts = []
  for (const s of srcs.slice(0, 4)) {
    const resolved = findEvidenceSource(vault, s.src)
    if (!resolved) { excerpts.push({ src: s.src, resolved: null, loc: s.loc, snippet: null }); continue }
    let snippet = null
    try {
      const full = path.join(vault, resolved)
      if (fs.statSync(full).size <= 2 * 1024 * 1024) {
        const text = fs.readFileSync(full, 'utf8')
        const m = /chunk:(\d+)/.exec(s.loc || '')
        const ch = m ? chunkSource(text).chunks[Number(m[1])] : null
        snippet = (ch ? ch.text : text).slice(0, 400)
      }
    } catch { /* 读不到就留空 */ }
    excerpts.push({ src: s.src, resolved, loc: s.loc, snippet })
  }
  const byStatus = {}
  for (const c of related) byStatus[c.status] = (byStatus[c.status] ?? 0) + 1
  return {
    entity: { id: entity.id, canonical: entity.canonical, type: entity.type, aliases: entity.aliases ?? [], summary: entity.summary ?? null, created: entity.created ?? null },
    ontology: {
      class: ont.classes?.[entity.type] ? { name: entity.type, ...ont.classes[entity.type] } : null,
      predicates,
    },
    claims: shown.map((c) => ({
      id: c.id, p: c.p, dir: c.s === id ? 'out' : 'in', o: c.o,
      oCanonical: typeof c.o === 'string' && entities[c.o] ? entities[c.o].canonical : null,
      status: c.status, conf: c.conf, asserted_at: c.t?.asserted_at ?? null,
      ev: (c.ev ?? []).map((e) => ({ src: e.src, loc: e.loc ?? null })),
    })),
    neighbors: [...neighborsMap.values()].slice(0, 80),
    excerpts,
    page: pagePathForEntity(entity),
    stats: { totalRelated: related.length, shown: shown.length, byStatus },
  }
}

function ingestIgnoreFile(vault) { return path.join(vault, '.wiki', 'ingest-ignore.json') }
function readIngestIgnores(vault) {
  try {
    const raw = JSON.parse(fs.readFileSync(ingestIgnoreFile(vault), 'utf8'))
    return Array.isArray(raw) ? raw.filter((item) => item && typeof item.path === 'string') : []
  } catch { return [] }
}
function writeIngestIgnores(vault, entries) {
  const file = ingestIgnoreFile(vault)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(entries, null, 2) + '\n', 'utf8')
}

async function enrichReviewDisplay(vault, items) {
  if (!Array.isArray(items) || !items.length) return items
  try {
    const wiki = new Wiki(vault)
    const claims = await wiki.allClaims()
    const claimById = new Map(claims.map((claim) => [claim.id, claim]))
    const entities = wiki.entities()
    const entityById = new Map((Array.isArray(entities) ? entities : []).map((entity) => [entity.id, entity]))
    const label = (value) => {
      if (typeof value !== 'string') return String(value ?? '')
      return entityById.get(value)?.canonical || value
    }
    for (const item of items) {
      if (item?.kind !== 'claim_update') continue
      const p = item.payload || {}
      const claim = claimById.get(p.newClaim) || (p.claim && (p.claim.s || p.claim.p) ? p.claim : null)
      if (!claim) continue
      const duplicateIds = Array.isArray(p.duplicates) ? p.duplicates : []
      const duplicates = duplicateIds.map((id) => claimById.get(id)).filter(Boolean)
      const isDuplicate = duplicates.length > 0 && !p.op
      const subject = label(claim.s)
      const predicate = String(claim.p || '')
      const predicateLabel = ({
        uses: '使用',
        depends_on: '依赖',
        related_to: '相关',
        part_of: '属于',
        is_a: '是一种',
        causes: '导致',
        contradicts: '冲突于',
      })[predicate] || predicate
      const object = label(claim.o)
      const evidenceCount = (c) => Array.isArray(c?.ev) ? c.ev.length : (Array.isArray(c?.evidence) ? c.evidence.length : 0)
      const summary = {
        subject,
        predicate,
        predicateLabel,
        object,
        claimId: claim.id,
        confidence: claim.conf ?? null,
        assertedAt: claim.t?.asserted_at ?? null,
        evidenceCount: evidenceCount(claim),
        duplicates: duplicates.map((c) => ({
          id: c.id,
          object: label(c.o),
          confidence: c.conf ?? null,
          assertedAt: c.t?.asserted_at ?? null,
          evidenceCount: evidenceCount(c),
        })),
      }
      item.display = summary
      if (isDuplicate) {
        item.title = `重复关系：${subject} —${predicateLabel}→ ${object}`
        item.display.what = `这条提案想把「${subject} —${predicateLabel}→ ${object}」这条关系去重/更新。当前提案没有额外的限定条件、置信度和证据说明，系统只知道它和已有关系重复。`
        item.display.why = `库中已经存在一条相同关系。系统把新记录和重复记录都列出来，等你决定保留哪一条。`
        item.display.how = summary.evidenceCount === 0 && duplicates.every((c) => evidenceCount(c) === 0)
          ? '两条记录目前都没有证据。建议先「延后」，补上来源或证据后再裁决；不要直接接受一条没有依据的关系。'
          : '先对照两条记录的「证据数 / 置信度 / 成立时间」，优先保留证据更完整的一条；另一条可驳回或延后，不建议盲目接受。'
      }
    }
  } catch { /* 展示增强失败时仍回原始条目，不阻断审阅 */ }
  return items
}

async function studioIntakePayload(ctx, { jobsOnly = false } = {}) {
  const vault = requireVault(ctx)
  const jobs = jobQueueFor(ctx, vault).list()
  const slots = ingestSlots()
  if (jobsOnly) return { jobs, slots }
  const intake = listIntakeCandidates(vault)
  const ignoredEntries = readIngestIgnores(vault)
  const ignoredSet = new Set(ignoredEntries.map((item) => item.path))
  const ignored = (intake.candidates || []).filter((item) => ignoredSet.has(item.path))
  const candidates = (intake.candidates || []).filter((item) => !ignoredSet.has(item.path))
  let models = []
  let modelsError = null
  try { models = await listAvailableModels(ctx) } catch (err) { modelsError = err.message }
  return {
    ...intake,
    candidates,
    ignored,
    ignoredEntries,
    jobs,
    slots,
    models,
    modelsError,
  }
}

async function studioSettingsPayload(ctx) {
  let models = []
  let modelsError = null
  try {
    models = await listAvailableModels(ctx)
  } catch (err) {
    modelsError = err.message
  }
  return { settings: readSettings(), models, modelsError }
}

async function computeStudioSummary(ctx, { writeIndex = false, force = false } = {}) {
  const vault = requireVault(ctx)
  const lifecycle = globalThis.__dshLlmWikiPlusLifecycle ??= { disposers: [] }
  const cached = lifecycle.studioSummary
  const SUMMARY_SCHEMA = 2
  if (!writeIndex && !force && cached?.vault === vault && cached?.data?.summarySchema === SUMMARY_SCHEMA) {
    if (!cached.refreshing && Date.now() - cached.at > 15000) {
      cached.refreshing = true
      setTimeout(() => {
        computeStudioSummary(ctx, { force: true })
          .catch(() => {})
          .finally(() => { cached.refreshing = false })
      }, 0)
    }
    return cached.data
  }
  if (!writeIndex && !force) {
    try {
      const disk = JSON.parse(fs.readFileSync(path.join(vault, '.wiki', 'studio-summary-cache.json'), 'utf8'))
      if (disk?.vault === vault && disk?.notes && disk?.health && disk?.summarySchema === SUMMARY_SCHEMA) {
        lifecycle.studioSummary = { vault, at: Date.parse(disk.generatedAt) || 0, data: disk, refreshing: true }
        setTimeout(() => {
          computeStudioSummary(ctx, { force: true }).catch(() => {}).finally(() => { lifecycle.studioSummary.refreshing = false })
        }, 0)
        return disk
      }
    } catch { /* 首次没有磁盘缓存 */ }
  }
  await ensureNotesWatcher(ctx, lifecycle)
  if (writeIndex) ensureVault(vault)
  const wiki = writeIndex ? openVault(vault, { autoInit: true }) : new Wiki(vault)
  const health = await wiki.health()
  const claims = await wiki.allClaims()
  const now = new Date().toISOString()
  const claimStale = claims.filter((c) => ['asserted', 'contested'].includes(c.status) && c.t?.verify_after && String(c.t.verify_after) < now).length
  const kh = await scanKnowledgeHealth(wiki)
  const present = fs.existsSync(wiki.P.notes)
  let classification = { entries: [], warnings: [], rootFiles: [], unmatched: [], counts: {} }
  let indexed = []
  let adoption = null
  if (present || writeIndex) {
    const notesPolicy = await import('./src/core/notes-policy.js')
    const notesIndex = await import('./src/core/notes-index.js')
    const loaded = await notesPolicy.loadNotesPolicy(vault, { create: writeIndex })
    const policy = loaded?.policy ?? loaded
    classification = await notesPolicy.classifyNotesTree(wiki.P.notes, policy)
    if (writeIndex) await notesIndex.reconcileNotesIndex(vault, classification)
    // 程序化补基线：只认「台账 source_ingested 哈希与当前笔记哈希一致、且没有 sync.json」的笔记。
    // 这一步不调用模型；真实修改或台账不匹配的笔记保持 dirty，继续进入增量同步。
    try { adoption = await adoptIngestedNoteBaselines(wiki, { claims }) } catch { adoption = null }
    const listed = await notesIndex.listNotes(vault)
    indexed = Array.isArray(listed) ? listed : (listed?.notes ?? [])
  }
  const entries = classification.entries ?? []
  const counts = { note: 0, literature: 0, reflection: 0, excluded: 0, technical: 0, ...(classification.counts ?? {}) }
  const rootFiles = classification.rootFiles ?? []
  const unmatched = classification.unmatched ?? []
  const noteDirty = indexed.filter((n) => n.status === 'dirty').length
  const conflicts = indexed.filter((n) => n.status === 'conflict').length
  const detached = indexed.filter((n) => n.status === 'detached').length
  const syncableDetached = indexed.filter((n) => {
    if (n.status !== 'detached') return false
    try { return Boolean(readNoteSyncState(vault, n.noteId)) } catch { return true }
  }).length
  const pendingSyncCount = noteDirty + syncableDetached
  const version = readVersionState(vault)
  const currentClaimsHash = claimsVersionHash(claims)
  // 旧库没有版本基线时不能诬称 render-stale；只有已有 renderClaimsHash 且确实落后才报警。
  const renderStale = version.renderClaimsHash ? version.renderClaimsHash !== currentClaimsHash : null
  const versionBaselineMissing = !version.renderClaimsHash && claims.length > 0
  const recentChanges = listChangesets(vault).slice(-20).reverse().map((change) => ({
    id: change.id,
    seq: change.seq,
    actor: change.actor,
    intent: change.intent,
    status: change.status,
    createdAt: change.created_at,
    result: change.result,
    noteOps: (change.noteOps ?? []).map((op) => ({ op: op.op, path: op.path, note: op.note, block: op.block })),
    claimOps: (change.claimOps ?? []).map((op) => ({ op: op.op, targetId: op.targetId ?? op.claim ?? op.claimId })),
    revertOf: change.revertOf ?? null,
  }))
  const watcherStatus = lifecycle.notesWatcherVault === vault ? lifecycle.notesWatcher?.status ?? null : null
  const sources = listSourceFiles(vault)
  const baselineAdopted = adoption?.adopted ?? 0
  const states = [
    {
      key: 'notes', tone: noteDirty ? 'warn' : 'good', label: noteDirty ? `${noteDirty} 篇笔记待同步` : '笔记索引已对齐',
      detail: present
        ? (baselineAdopted
            ? `已自动登记 ${baselineAdopted} 篇已摄入笔记的同步基线（0 次模型调用）；检测仅比对哈希/台账，真实变更才在手动同步时调用模型`
            : '检测仅做本地哈希/台账比对（0 次模型调用）；真实变更在手动同步时才调用模型')
        : '旧库兼容模式，尚未建立 notes/',
    },
    {
      key: 'claims', tone: claimStale ? 'warn' : 'good', label: claimStale ? `${claimStale} 条断言待复验` : '没有到期断言',
      detail: '陈旧只是复验提醒，不会自动删除知识',
    },
    {
      key: 'conflicts', tone: conflicts ? 'bad' : 'good', label: conflicts ? `${conflicts} 个块级冲突` : '没有笔记块冲突',
      detail: 'Agent 不覆盖人类正文，冲突需显式裁决',
    },
    {
      key: 'classification', tone: unmatched.length ? 'warn' : 'good', label: unmatched.length ? `${unmatched.length} 个目录未分类` : '目录分类规则完整',
      detail: rootFiles.length ? `另有 ${rootFiles.length} 个根目录草稿被排除` : '未匹配目录保守排除并提示',
    },
    {
      key: 'sources', tone: 'neutral', label: `${sources.length} 个证据文件`,
      detail: `${sources.filter((s) => s.legacy).length} 个来自旧 raw/sources，保持原地读取`,
    },
    {
      key: 'clock', tone: renderStale ? 'warn' : 'neutral', label: `版本时钟 seq ${version.seq}${renderStale === null && versionBaselineMissing ? ' · 版本基线待建立' : renderStale ? ' · 页面待重建' : ''}`,
      detail: `${recentChanges.length} 条最近 changeset；${detached} 篇 detached；watcher ${watcherStatus?.watchState ?? '未启动'}${versionBaselineMissing ? '；首次记录渲染基线后才能判断 render-stale' : ''}`,
    },
    {
      key: 'claim-conflicts', tone: kh.conflicts.total ? 'bad' : 'good',
      label: kh.conflicts.total ? `${kh.conflicts.total} 处断言冲突` : '没有断言冲突',
      detail: '同主语同谓词不同宾语 / 显式 contradicts；需人工裁决（图谱红边）',
    },
    {
      key: 'polysemy', tone: kh.polysemy.total ? 'warn' : 'good',
      label: kh.polysemy.total ? `${kh.polysemy.total} 处一词多义嫌疑` : '没有多义嫌疑',
      detail: '重名实体 / 类型与谓词 domain 不符；拆义项走提案（图谱紫环）',
    },
    {
      key: 'gaps', tone: kh.gaps.bySeverity.bad ? 'bad' : (kh.gaps.total ? 'warn' : 'good'),
      label: kh.gaps.total ? `${kh.gaps.total} 个结构缺口` : '没有结构缺口',
      detail: `孤岛/缺页/无证据/未用关系/空类/0 断言源；bad ${kh.gaps.bySeverity.bad} · warn ${kh.gaps.bySeverity.warn} · info ${kh.gaps.bySeverity.info}`,
    },
  ]
  const data = {
    summarySchema: SUMMARY_SCHEMA,
    vault,
    generatedAt: now,
    legacy: !present,
    health,
    notes: {
      present,
      entries,
      counts,
      warnings: classification.warnings ?? [],
      rootFiles,
      unmatched,
      index: { total: indexed.filter((n) => n.status !== 'detached').length, dirty: noteDirty, conflicts, detached },
    },
    sync: { noteDirty, claimStale, conflicts, renderStale, pendingCount: pendingSyncCount, syncableDetached, baselineAdopted, states },
    version: {
      seq: version.seq,
      claimsHash: version.claimsHash,
      notesHash: version.notesHash,
      renderHash: version.renderHash,
      renderClaimsHash: version.renderClaimsHash,
      currentClaimsHash,
      ontologyVersion: version.ontologyVersion,
      renderStale,
      baselineMissing: versionBaselineMissing,
      watcher: watcherStatus,
      recentChanges,
    },
    knowledge: {
      conflicts: kh.conflicts,
      polysemy: kh.polysemy,
      gaps: kh.gaps,
      questionLedger: ledgerSummary(vault),
    },
    layout: [
      { key: 'notes', label: 'notes/', path: wiki.P.notes, exists: fs.existsSync(wiki.P.notes), role: '人类与 Agent 受管块共同维护的笔记区' },
      { key: 'sources', label: 'sources/', path: wiki.P.sources, exists: fs.existsSync(wiki.P.sources), role: '外部证据的内容寻址副本，只追加不覆盖' },
      { key: 'wiki', label: 'wiki/', path: wiki.P.wiki, exists: fs.existsSync(wiki.P.wiki), role: '由断言生成的可读页面，可随时重建' },
      { key: 'dot', label: '.wiki/', path: wiki.P.dot, exists: fs.existsSync(wiki.P.dot), role: '断言、本体、索引、队列与审阅记录' },
    ],
  }
  if (!writeIndex) {
    lifecycle.studioSummary = { vault, at: Date.now(), data, refreshing: false }
    try {
      const cacheFile = path.join(vault, '.wiki', 'studio-summary-cache.json')
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true })
      const tmp = cacheFile + '.tmp'
      fs.writeFileSync(tmp, JSON.stringify(data), 'utf8')
      fs.renameSync(tmp, cacheFile)
    } catch { /* 缓存写失败不影响首页 */ }
  }
  return data
}

/** 审阅批量解读的后台队列状态（内存，不落盘）。 */
function reviewInsightState(state = globalThis.__dshLlmWikiPlusLifecycle?.reviewInsight) {
  if (!state) return { running: false, queued: 0, done: 0, failed: 0, current: null, startedAt: null, finishedAt: null }
  return {
    running: state.running === true,
    queued: state.queue?.length ?? 0,
    done: state.done ?? 0,
    failed: state.failed ?? 0,
    current: state.current ?? null,
    startedAt: state.startedAt ?? null,
    finishedAt: state.finishedAt ?? null,
  }
}

/**
 * 接受一条审阅项：断言/实体/压缩提案在这里才真正落库。
 * 单条接受（reviewAccept）与批量接受（reviewBatch）共用，保证语义只有一份。
 */
async function acceptReviewItem(vault, id, note = null) {
  const item = await getItem(vault, id)
  if (!item) throw new Error(`审阅项不存在：${id}`)
  let applied = null
  // 断言类提案在这里才真正落库；接受前库内状态不变。
  if (item.kind === REVIEW_KINDS.CLAIM_UPDATE && item.payload) {
    const wiki = new Wiki(vault)
    const p = item.payload
    if (p.op === 'assert' || p.op === 'supersede') {
      // 旧研究提案可能缺 ev.hash：接受时从库内真实笔记/报告补齐；找不到来源则拒绝，不写半条断言。
      const researchItem = isResearchReviewItem(item)
      let claimInput = researchItem
        ? await resolveResearchProposalEvidence(vault, item)
        : p.claim
      if (researchItem && claimInput) {
        // 研究抽取写的是 canonical 名；接受时复用已有实体，缺失的按摄入同一规则建档。
        claimInput = {
          ...claimInput,
          s: ensureEntityForIngest(wiki, claimInput.s, claimInput.s_class, claimInput.p, 's'),
          o: typeof claimInput.o === 'string' && claimInput.o.trim()
            ? ensureEntityForIngest(wiki, claimInput.o, claimInput.o_class, claimInput.p, 'o')
            : claimInput.o,
        }
      }
      const claim = await wiki.assert(claimInput)
      applied = { op: p.op, claimId: claim.id, supersedes: claim.supersedes }
    } else if (p.op === 'retract') {
      await wiki.markRetired(p.targetId, p.reason ?? '人工接受撤回')
      applied = { op: 'retract', claimId: p.targetId }
    } else if (p.op === 'reverify') {
      const verified = await wiki.markVerified(p.targetId, p.reason ?? '人工复核当前证据')
      applied = { op: 'reverify', claimId: p.targetId, lastVerifiedAt: verified.t?.last_verified_at }
    }
  }
  // 实体维护类提案（伪实体退休 / 同物多名合并 / 压缩归档）：接受后才真正执行。
  if (item.kind === REVIEW_KINDS.MERGE_PROPOSAL && item.payload) {
    const wiki = new Wiki(vault)
    const p = item.payload
    if (p.op === 'retire_entity') {
      const r = await wiki.retireEntity(p.entityId, p.reason ?? '人工接受伪实体清理')
      applied = { op: 'retire_entity', ...r }
    } else if (p.op === 'merge_entities') {
      const r = await wiki.mergeEntities(p.sourceId, p.targetId, '人工接受合并')
      applied = { op: 'merge_entities', ...r }
    } else if (p.op === 'compact') {
      // 压缩归档提案：人工接受后才执行；不物理删除，changeset 可撤销。
      const r = await applyCompactProposal(wiki, p, { actor: 'human:review' })
      applied = { op: 'compact', ...r }
    }
  }
  await accept(vault, id, note)
  let questionRefresh = { refreshed: 0, open: 0, resolved: 0 }
  try {
    questionRefresh = await refreshQuestionsForReview(new Wiki(vault), item)
  } catch (error) {
    questionRefresh = { refreshed: 0, error: error.message }
  }
  return { ok: true, applied, questionRefresh }
}

/** 文档转换提示词：强制分段读取，避免长文件一次读入卡死/爆 token。 */
function buildConversionPrompt(rel, vaultRoot = '') {
  return [
    '你是知识库的文档转换助手。请把一个外部文件转换成适合摄入的 Markdown。',
    `文件（相对知识库）：${rel}`,
    vaultRoot ? `知识库绝对路径根：${vaultRoot}` : '',
    '',
    '硬性要求：',
    '- 长文件必须分段读取：PDF 按页/节、EPUB/PPT 按章/页，每次只读一段并先记录要点；禁止一次性读入整份文件（会卡死或超出 token 预算）。',
    '- 保留原文结构（标题层级）、关键数据、定义与结论；不要编造，也不要把可核对细节概括掉。',
    '- 表格用 Markdown 表格保留；图片用 `![[...]]` 引用保留；读不到就写「[未能读取]」。',
    '- 输出写到 sources/<内容哈希>/<文件名>.md（或 notes/inbox/ 下）。',
    '- 最后只用一行报告**绝对路径**，用反引号包裹；不要用 markdown 链接，也不要用相对路径（相对路径在会话里会按 cwd 解析成不存在的文件）。',
    '- 不要写 claims；摄入与断言由后续流程负责。',
  ].filter(Boolean).join('\n')
}

function researchJobMap() {
  const lifecycle = globalThis.__dshLlmWikiPlusLifecycle ??= { disposers: [] }
  lifecycle.researchJobs ??= new Map()
  return lifecycle.researchJobs
}

function researchWorkerState() {
  const lifecycle = globalThis.__dshLlmWikiPlusLifecycle ??= { disposers: [] }
  lifecycle.researchWorker ??= { running: false, currentId: null }
  return lifecycle.researchWorker
}

function attachResearchJob(task) {
  const job = researchJobMap().get(task.id)
  if (!job) return task
  return {
    ...task,
    job: {
      running: Boolean(job.running),
      phase: job.phase ?? null,
      steps: job.steps ?? 0,
      error: job.error ?? null,
      progress: job.progress ?? null,
    },
  }
}

/** 归档后自动生成断言提案（只入审阅队列）。 */
async function autoProposeTask(ctx, vault, task, sourceRel) {
  if (!sourceRel) return null
  try {
    const chat = makeChatLlm(ctx, { model: defaultModelFor(), purpose: 'wiki-research-propose' })
    const result = await proposeFromResearchReport(new Wiki(vault), {
      reportRel: sourceRel,
      chat,
      taskId: task.id,
      questionId: task.questionId ?? null,
      gapIds: task.gapIds ?? [],
    })
    await appendResearchEvent(vault, {
      id: task.id,
      proposalIds: result.reviewIds ?? [],
      progress: { message: `自动提案：解析 ${result.parsed} 条，入队 ${result.queued} 条` },
    })
    return result
  } catch (error) {
    await appendResearchEvent(vault, { id: task.id, progress: { message: `自动提案失败：${error.message}` } })
    return null
  }
}

/** 单个 Agent 任务：跑完 → 归档 → 自动提案；失败/取消后让队列继续。 */
async function executeAgentTask(ctx, vault, task, { modelInfo = null } = {}) {
  const jobs = researchJobMap()
  const controller = new AbortController()
  const job = { running: true, phase: 'starting', steps: 0, error: null, controller, taskId: task.id }
  jobs.set(task.id, job)
  await updateResearchTask(vault, { id: task.id, patch: { status: 'researching', error: '' } })
  try {
    const result = await runAgentResearch(ctx, {
      vaultRoot: vault,
      task,
      provider: modelInfo?.provider,
      model: modelInfo?.model,
      searchProvider: task.searchProvider ?? null,
      signal: controller.signal,
      onEvent: (event) => {
        if (event.type === 'assistant') { job.steps = event.step ?? job.steps; job.phase = 'thinking' }
        else if (event.type === 'tool') { job.phase = `tool:${event.name}` }
        else if (event.type === 'round') { job.phase = `已记录第 ${event.round} 轮` }
      },
    })
    job.result = result
    await updateResearchTask(vault, {
      id: task.id,
      patch: { status: 'archived', noteRel: result.noteRel, error: '' },
    })
    await autoProposeTask(ctx, vault, { ...task, noteRel: result.noteRel }, result.noteRel)
    return result
  } catch (error) {
    job.error = error.message
    if (controller.signal.aborted) await updateResearchTask(vault, { id: task.id, patch: { status: 'cancelled' } })
    else await updateResearchTask(vault, { id: task.id, patch: { status: 'failed', error: error.message } })
    return null
  } finally {
    job.running = false
    job.finishedAt = Date.now()
  }
}

/** 单个 U深研 任务：后台轮询到终态 → 保存报告 → 自动提案。 */
async function executeUnifuncsTask(ctx, vault, task) {
  const jobs = researchJobMap()
  const job = { running: true, phase: 'pending', steps: 0, error: null, stopped: false, taskId: task.id }
  jobs.set(task.id, job)
  await updateResearchTask(vault, { id: task.id, patch: { status: 'pending', error: '' } })
  const remoteId = task.remoteTaskId ?? task.id
  while (!job.stopped) {
    try {
      const apiKey = await resolveCredential(ctx, CREDENTIAL_REFS.unifuncs)
      const result = await queryUnifuncsTask({ apiKey, taskId: remoteId })
      job.phase = result.status
      job.progress = result.progress ?? null
      if (result.status === 'completed') {
        let reportRel = null
        if (result.result?.content?.trim()) {
          const saved = saveResearchReport(vault, {
            taskId: remoteId,
            query: task.question ?? '',
            model: RESEARCH_DEFAULTS.model,
            content: result.result.content,
          })
          reportRel = saved.rel
        }
        await updateResearchTask(vault, { id: task.id, patch: { status: 'completed', reportRel, error: '' } })
        await autoProposeTask(ctx, vault, { ...task, reportRel }, reportRel)
        job.running = false
        return
      }
      if (['failed', 'cancelled', 'error'].includes(result.status)) {
        await updateResearchTask(vault, { id: task.id, patch: { status: 'failed', error: result.error ?? `U深研状态 ${result.status}` } })
        job.running = false
        return
      }
      await new Promise((resolve) => setTimeout(resolve, 8000))
    } catch (error) {
      job.error = error.message
      await updateResearchTask(vault, { id: task.id, patch: { status: 'failed', error: error.message } })
      job.running = false
      return
    }
  }
  job.running = false
}

/** 单工作线程：按创建时间取 open 任务，逐个跑完再下一个（状态持久化，重启可续）。 */
async function runResearchWorker(ctx, vault) {
  const worker = researchWorkerState()
  if (worker.running) return worker
  worker.running = true
  try {
    for (;;) {
      const tasks = await listUnifiedResearchTasks(vault)
      const next = tasks
        .filter((task) => task.status === 'open')
        .sort((a, b) => String(a.createdAt ?? '').localeCompare(String(b.createdAt ?? '')))[0]
      if (!next) break
      worker.currentId = next.id
      if (next.backend === RESEARCH_BACKENDS.UNIFUNCS) await executeUnifuncsTask(ctx, vault, next)
      else await executeAgentTask(ctx, vault, next, { modelInfo: taskModelInfo(vault) })
      worker.currentId = null
    }
  } finally {
    worker.running = false
    worker.currentId = null
  }
  return worker
}

function taskModelInfo() {
  return pickModel(null)
}

/** 启动时把“中断在 running/pending”的任务恢复为排队（open），避免永久卡住。 */
async function normalizeResearchQueue(vault) {
  const tasks = await listUnifiedResearchTasks(vault)
  let changed = 0
  for (const task of tasks) {
    if (task.backend === RESEARCH_BACKENDS.UNIFUNCS && task.status === 'pending' && !task.remoteTaskId) {
      await appendResearchEvent(vault, { id: task.id, status: 'failed', error: 'U深研创建在取得远端任务 ID 前中断；请重新研究' })
      changed++
    } else if (['researching', 'pending'].includes(task.status)) {
      await appendResearchEvent(vault, { id: task.id, status: 'open', error: '' })
      changed++
    }
  }
  return changed
}

/** 启动后恢复研究队列：中断在 running 的任务回到排队，然后继续跑。 */
async function resumeResearchQueue(ctx) {
  try {
    const vault = currentVault(ctx)
    if (!vault) return
    await normalizeResearchQueue(vault)
    const tasks = await listUnifiedResearchTasks(vault)
    if (tasks.some((task) => task.status === 'open')) runResearchWorker(ctx, vault)
  } catch (error) {
    console.warn('[dsh-llm-wiki-plus] 研究队列恢复失败：', error.message)
  }
}

/** 同一库上的短临界区串行化；锁只覆盖建档/扩展，不包住研究过程。 */
async function withLifecycleLock(name, vault, fn) {
  const lifecycle = globalThis.__dshLlmWikiPlusLifecycle ??= { disposers: [] }
  lifecycle[name] ??= new Map()
  const locks = lifecycle[name]
  const previous = locks.get(vault) ?? Promise.resolve()
  let release
  const current = new Promise((resolve) => { release = resolve })
  locks.set(vault, current)
  await previous
  try { return await fn() } finally {
    release()
    if (locks.get(vault) === current) locks.delete(vault)
  }
}

/** 关联问题入队按库串行化，Host 层防重复。 */
function withResearchEnqueueLock(vault, fn) {
  return withLifecycleLock('researchEnqueueLocks', vault, fn)
}

/** 边界扩展按库串行化，避免两个手动扩展同时改写台账和基线。 */
function withExpansionLock(vault, fn) {
  return withLifecycleLock('boundaryExpansionLocks', vault, fn)
}

async function startResearchTaskUnlocked(ctx, vault, payload = {}) {
  const backend = payload?.backend === RESEARCH_BACKENDS.UNIFUNCS ? RESEARCH_BACKENDS.UNIFUNCS : RESEARCH_BACKENDS.AGENT
  const task = await createAgentResearchTask(vault, {
    question: payload?.question,
    backend,
    budget: payload?.budget ?? {},
    title: payload?.title ?? null,
    questionId: payload?.questionId ?? null,
    gapIds: payload?.gapIds ?? [],
  })
  if (backend === RESEARCH_BACKENDS.UNIFUNCS) {
    try {
      const apiKey = await resolveCredential(ctx, CREDENTIAL_REFS.unifuncs)
      const created = await createUnifuncsTask({ apiKey, query: payload?.question, params: payload?.params ?? {} })
      await appendResearchEvent(vault, {
        id: task.id,
        status: 'open',
        progress: { message: `UniFuncs ${created.taskId}` },
        remoteTaskId: created.taskId,
      })
      runResearchWorker(ctx, vault)
      return { task: attachResearchJob({ ...task, status: 'open', remoteTaskId: created.taskId }) }
    } catch (error) {
      await updateResearchTask(vault, { id: task.id, patch: { status: 'failed', error: `U深研创建失败：${error.message}` } })
      throw error
    }
  }
  if (payload?.provider) await appendResearchEvent(vault, { id: task.id, searchProvider: String(payload.provider) })
  runResearchWorker(ctx, vault)
  return { task: attachResearchJob(task) }
}

async function startResearchTask(ctx, vault, payload = {}) {
  if (!payload?.questionId) return startResearchTaskUnlocked(ctx, vault, payload)
  return withResearchEnqueueLock(vault, async () => {
    const tasks = await listUnifiedResearchTasks(vault)
    const linked = tasks.filter((task) => task.questionId === payload.questionId)
    const active = linked.find((task) => ['open', 'researching', 'pending'].includes(task.status))
    if (active) return { task: attachResearchJob(active), deduped: 'active' }
    const finished = linked.find((task) => ['archived', 'completed'].includes(task.status))
    if (finished && payload.force !== true) {
      return { task: attachResearchJob(finished), requiresConfirm: true, reason: 'overwrite' }
    }
    const retry = linked.find((task) => ['failed', 'cancelled'].includes(task.status) && task.backend !== RESEARCH_BACKENDS.UNIFUNCS)
    if (retry && payload.force !== true) {
      await updateResearchTask(vault, { id: retry.id, patch: { status: 'open', error: '' } })
      runResearchWorker(ctx, vault)
      return { task: attachResearchJob({ ...retry, status: 'open', error: '' }), restarted: true }
    }
    return startResearchTaskUnlocked(ctx, vault, payload)
  })
}

export async function handleApi(ctx, action, payload) {
  const lifecycle = globalThis.__dshLlmWikiPlusLifecycle ??= { disposers: [] }
  switch (action) {
    case 'getProfile': {
      const vault = requireVault(ctx)
      const bundle = profileBundle(vault)
      return {
        ...bundle,
        profile: bundle.profile ?? defaultProfile('generic'),
        confirmPhraseRequired: bundle.exists,
        presets: PROFILE_PRESETS.map((preset) => ({ id: preset.id, label: preset.label, description: preset.description })),
      }
    }
    case 'profilePreset': {
      const preset = getProfilePreset(payload?.id)
      if (!preset) throw new Error('Profile 预设不存在')
      return { ...preset, presets: PROFILE_PRESETS.map((item) => ({ id: item.id, label: item.label, description: item.description })) }
    }
    case 'saveProfile': {
      const vault = requireVault(ctx)
      const existing = profileBundle(vault).exists
      if (existing && String(payload?.confirmPhrase ?? '').trim() !== PROFILE_EDIT_CONFIRM_PHRASE) {
        throw new Error('修改已有知识库设定需要完成警告、差异与确认句三步')
      }
      const wiki = new Wiki(vault)
      const result = await applyProfileBundle(wiki, {
        profile: { ...payload?.profile, onboarding: { completed: true } },
        ontology: payload?.ontology,
        overwritePurpose: payload?.overwritePurpose !== false,
      })
      try { reconcileNotes(vault) } catch { /* 分类变更后由下一次扫描修复 */ }
      return { ...result, exists: true, presets: PROFILE_PRESETS.map((item) => ({ id: item.id, label: item.label, description: item.description })) }
    }
    case 'profileDraft': {
      const vault = requireVault(ctx)
      if (!ctx.llm) throw new Error('DSH LLM 服务不可用，无法生成 Profile 草案')
      const bundle = profileBundle(vault)
      const prompt = buildProfileDraftPrompt({
        description: payload?.description,
        current: bundle.profile ? { profile: bundle.profile, ontology: bundle.ontology } : null,
        sampleText: payload?.sampleText,
      })
      const chat = makeChatLlm(ctx, { model: pickModel(payload), purpose: 'wiki-profile-draft' })
      const response = await chat({ system: prompt.system, user: prompt.user, maxTokens: 4200 })
      const parsed = parseProfileJson(response?.text)
      const profile = normalizeProfile({ ...(parsed.profile ?? {}), onboarding: { completed: false } })
      const ontology = normalizeOntology(parsed.ontology ?? bundle.ontology)
      const currentProfile = bundle.profile ?? defaultProfile('generic')
      return {
        profile,
        ontology,
        explanation: String(parsed.explanation ?? '').slice(0, 1000),
        diff: profileDiffSummary(currentProfile, profile, bundle.ontology, ontology),
        tokens: { prompt: response?.promptTokens ?? 0, completion: response?.completionTokens ?? 0 },
      }
    }
    case 'profileTestExtract': {
      const vault = requireVault(ctx)
      if (!ctx.llm) throw new Error('DSH LLM 服务不可用，无法试抽取')
      const sampleText = String(payload?.sampleText ?? '').trim()
      if (!sampleText) throw new Error('先提供一段样例文本')
      const bundle = profileBundle(vault)
      const profile = payload?.profile ? normalizeProfile(payload.profile) : (bundle.profile ?? defaultProfile('generic'))
      const ontology = payload?.ontology ? normalizeOntology(payload.ontology) : bundle.ontology
      const prompt = buildProfileTestPrompt({ profile, ontology, sampleText })
      const chat = makeChatLlm(ctx, { model: pickModel(payload), purpose: 'wiki-profile-test-extract' })
      const response = await chat({ system: prompt.system, user: prompt.user, maxTokens: 4200 })
      const claims = parseClaimsFromText(response?.text, 'profile-sample')
      return {
        claims: claims.slice(0, 20),
        raw: String(response?.text ?? '').slice(0, 4000),
        tokens: { prompt: response?.promptTokens ?? 0, completion: response?.completionTokens ?? 0 },
      }
    }
    case 'profileExport': {
      const vault = requireVault(ctx)
      return exportProfileBundle(vault)
    }
    case 'profileImport': {
      const draft = importProfileBundle(payload?.bundle ?? payload?.text)
      const bundle = profileBundle(requireVault(ctx))
      return {
        ...draft,
        diff: profileDiffSummary(bundle.profile ?? defaultProfile('generic'), draft.profile, bundle.ontology, draft.ontology),
      }
    }
    case 'notesRulesPreview': {
      const vault = requireVault(ctx)
      const policy = normalizeNotesPolicy(payload?.policy ?? {})
      const classification = classifyNotesTree(path.join(vault, 'notes'), policy)
      return { policy, classification }
    }
    case 'notesRulesDraft': {
      const vault = requireVault(ctx)
      if (!ctx.llm) throw new Error('DSH LLM 服务不可用，无法生成目录规则草案')
      const bundle = profileBundle(vault)
      const notesRoot = path.join(vault, 'notes')
      const directories = []
      if (fs.existsSync(notesRoot)) {
        for (const entry of fs.readdirSync(notesRoot, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('@')) continue
          let files = 0
          const extensions = {}
          const walk = (directory) => {
            for (const child of fs.readdirSync(directory, { withFileTypes: true })) {
              if (child.isDirectory()) walk(path.join(directory, child.name))
              else {
                const extension = path.extname(child.name).toLowerCase() || '(none)'
                extensions[extension] = (extensions[extension] ?? 0) + 1
                if (extension === '.md') files += 1
              }
            }
          }
          try { walk(path.join(notesRoot, entry.name)) } catch { /* 读不到的目录只跳过计数 */ }
          directories.push({ name: entry.name, files, extensions })
        }
      }
      const current = bundle.notesPolicy
      const system = [
        '你是本地知识库的目录分类助手。只根据目录名、文件数量与扩展名建议规则，不读取笔记正文。',
        '只输出一个 JSON 对象，不要解释性前后缀。格式：',
        '{"default":"note","rules":[{"match":"项目-*","class":"note","authority":0.6,"freshnessDays":365}],"explanation":"一句中文说明"}',
        'match 作用于 notes/ 整个目录（含子目录）：不含 / 的规则匹配顶层目录名，也匹配任意目录下同名文件（如 *.json、*.py 用于忽略）；含 / 的路径规则用 ** 递归匹配（如 **/*.json、docs/**）。同一路径多条命中时后写规则优先。',
        'class 可自定义任意类别名（例如 note/literature/reflection/project/archive）；excluded 表示忽略不摄入，technical 表示仅附件。',
        'authority 为来源权重（0–2），freshnessDays 为复验天数（0–3650，0 表示不设周期）。',
        '不要修改本体，不要写文件；只给候选规则。',
      ].join('\n')
      const user = [
        `当前默认类别：${current.default}`,
        `当前类别：${Object.keys(current.classes ?? {}).join('、')}`,
        `当前规则：${JSON.stringify(current.rules.slice(0, 30))}`,
        `目录：${JSON.stringify(directories.slice(0, 80))}`,
      ].join('\n')
      const chat = makeChatLlm(ctx, { model: pickModel(payload), purpose: 'wiki-notes-rules-draft' })
      const response = await chat({ system, user, maxTokens: 2400 })
      const parsed = parseJsonObjectLoose(response?.text)
      const policy = normalizeNotesPolicy({
        ...current,
        default: parsed.default === 'exclude' ? 'exclude' : 'note',
        rules: Array.isArray(parsed.rules) ? parsed.rules.slice(0, 30) : current.rules,
      })
      return {
        policy,
        explanation: String(parsed.explanation ?? '').slice(0, 1000),
        directories,
        tokens: { prompt: response?.promptTokens ?? 0, completion: response?.completionTokens ?? 0 },
      }
    }
    case 'saveNotesRules': {
      const vault = requireVault(ctx)
      const bundle = profileBundle(vault)
      if (!bundle.exists) throw new Error('先完成知识库设定，再保存目录规则')
      const policy = normalizeNotesPolicy(payload?.policy ?? payload)
      const wiki = new Wiki(vault)
      await applyProfileBundle(wiki, {
        profile: { ...bundle.profile, classification: policy },
        ontology: bundle.ontology,
        overwritePurpose: false,
      })
      try { reconcileNotes(vault) } catch { /* 下一次结构扫描会修复索引 */ }
      return { ...profileBundle(vault), policy, saved: true }
    }
    case 'getConfig': {
      const cfg = readPluginConfig()
      return {
        activeVault: currentVault(ctx),
        vaults: cfg.vaults ?? [],
        fixedVault: cfg.fixedVault ?? null,
        bindMode: cfg.fixedVault ? 'fixed' : 'workspace',
        llm: cfg.llm ?? null,
        agentEnabled: cfg.agentEnabled === true,
        settings: readSettings(),
        graphUrl: graphUrlFor(ctx),
        studioUrl: studioUrlFor(ctx),
        studioSettingsUrl: studioUrlFor(ctx, 'settings'),
        studioIngestUrl: studioUrlFor(ctx, 'ingest'),
      }
    }
    case 'getStudioSummary': {
      return computeStudioSummary(ctx, { force: payload?.force === true })
    }
    case 'scanNotes': {
      return computeStudioSummary(ctx, { writeIndex: true })
    }
    case 'openStudio': {
      const url = studioUrlFor(ctx, payload?.view)
      if (!url) throw new Error('DSH Web 服务尚未就绪，拿不到 Studio 地址；稍后重试')
      openWithDefaultApp(url)
      return { url, opened: true }
    }
    case 'openGraph': {
      const url = graphUrlFor(ctx)
      if (!url) throw new Error('DSH Web 服务尚未就绪，拿不到本机地址；稍后重试')
      openWithDefaultApp(url)
      return { url, opened: true }
    }
    case 'saveSettings': {
      // 只接受白名单字段，其余忽略；数值统一归一化。
      const incoming = {}
      for (const k of SETTINGS_KEYS) {
        if (payload?.settings && Object.prototype.hasOwnProperty.call(payload.settings, k)) incoming[k] = payload.settings[k]
      }
      const merged = normalizeSettings({ ...readSettings(), ...incoming }).settings
      writePluginConfig({ settings: merged })
      await ensureNotesWatcher(ctx, globalThis.__dshLlmWikiPlusLifecycle)
      return merged
    }
    case 'resetIngestSlots': {
      resetIngestSlots()
      return { slots: ingestSlots() }
    }
    case 'getIngestIgnores': {
      const vault = requireVault(ctx)
      return { ignored: readIngestIgnores(vault) }
    }
    case 'addIngestIgnore': {
      const vault = requireVault(ctx)
      const target = String(payload?.path ?? '').trim()
      if (!target) throw new Error('忽略文件必须提供 path')
      const entries = readIngestIgnores(vault).filter((item) => item.path !== target)
      entries.push({ path: target, reason: String(payload?.reason ?? 'manual').slice(0, 200), addedAt: new Date().toISOString() })
      writeIngestIgnores(vault, entries)
      return { ignored: entries }
    }
    case 'removeIngestIgnore': {
      const vault = requireVault(ctx)
      const target = String(payload?.path ?? '').trim()
      if (!target) throw new Error('移除忽略文件必须提供 path')
      const entries = readIngestIgnores(vault).filter((item) => item.path !== target)
      writeIngestIgnores(vault, entries)
      return { ignored: entries }
    }
    case 'syncNote': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const model = pickModel(payload)
      const batch = payload?.allDirty === true
      const controller = batch ? new AbortController() : null
      const options = {
        llm: makeIngestLlm(ctx, {
          model,
          profile: profilePromptContext(vault),
          ...(controller ? { signal: controller.signal } : {}),
        }),
        ...(controller ? { signal: controller.signal } : {}),
        provider: model?.provider,
        model: model?.model,
        alignmentBackend: alignmentBackendFor(ctx),
        actor: 'human:studio-note-sync',
      }
      reconcileNotes(vault)
      try { await adoptIngestedNoteBaselines(wiki) } catch { /* 基线补全失败时仍允许后续同步 */ }
      if (!payload.allDirty) {
        return ingestSlot(readSettings().maxIngestConcurrency, () => syncNoteIncremental(wiki, payload.note, options))
      }
      // 批量同步：进度只存在内存里（不落盘、重启即归零），
      // Studio 轮询 noteSyncStatus 绘制进度条 —— 长阻塞请求不再是一个黑盒。
      const lifecycle = globalThis.__dshLlmWikiPlusLifecycle ??= { disposers: [] }
      if (lifecycle.noteSync?.running) throw new Error('已有一批笔记正在同步，等这一批结束再开始')
      const state = {
        running: true,
        total: 0,
        done: 0,
        failed: 0,
        current: null,
        noteId: null,
        status: 'running',
        startedAt: new Date().toISOString(),
        finishedAt: null,
        error: null,
        cancelRequested: false,
        controller,
      }
      lifecycle.noteSync = state
      const onProgress = (patch) => {
        if (!patch || typeof patch !== 'object') return
        if (Number.isFinite(patch.total)) state.total = patch.total
        if (Number.isFinite(patch.done)) state.done = patch.done
        if (patch.current !== undefined) state.current = patch.current
        if (patch.noteId) state.noteId = patch.noteId
        if (patch.status) {
          if (state.cancelRequested && state.running) state.status = 'cancelling'
          else if (!(state.status === 'cancelling' && state.running)) state.status = patch.status
        }
        if (patch.failed === true) state.failed += 1
      }
      try {
        const results = await ingestSlot(readSettings().maxIngestConcurrency, () => syncDirtyNotes(wiki, { ...options, onProgress }))
        if (controller.signal.aborted) state.status = 'cancelled'
        return results
      } catch (err) {
        if (controller.signal.aborted || state.cancelRequested || err?.code === 'SYNC_CANCELLED') {
          state.status = 'cancelled'
          return []
        }
        state.error = err.message
        throw err
      } finally {
        state.running = false
        state.finishedAt = new Date().toISOString()
        state.current = null
        state.controller = null
        if (state.cancelRequested || controller.signal.aborted || state.status === 'cancelled') {
          state.error = null
          state.status = 'cancelled'
        } else {
          state.status = state.error ? 'failed' : 'done'
        }
      }
    }
    case 'cancelNoteSync': {
      const state = globalThis.__dshLlmWikiPlusLifecycle?.noteSync ?? null
      if (!state || state.running !== true) {
        return { cancelled: false, running: false, status: 'idle' }
      }
      state.cancelRequested = true
      state.status = 'cancelling'
      try { state.controller?.abort() } catch { /* 取消请求失败不改变停止意图 */ }
      return { cancelled: true, running: true, status: 'cancelling' }
    }
    case 'noteSyncStatus': {
      const state = globalThis.__dshLlmWikiPlusLifecycle?.noteSync ?? null
      if (!state) return { running: false, total: 0, done: 0, failed: 0, current: null, status: 'idle' }
      // 只回状态与计数，不回本机路径
      return {
        running: state.running === true,
        total: state.total ?? 0,
        done: state.done ?? 0,
        failed: state.failed ?? 0,
        current: state.current ?? null,
        noteId: state.noteId ?? null,
        status: state.status ?? (state.running ? 'running' : 'done'),
        cancelRequested: state.cancelRequested === true,
        startedAt: state.startedAt ?? null,
        finishedAt: state.finishedAt ?? null,
        error: state.error ?? null,
      }
    }
    case 'listChangesets': {
      const vault = requireVault(ctx)
      return {
        state: readVersionState(vault),
        changesets: listChangesets(vault).slice(-(payload.limit ?? 50)).reverse(),
      }
    }
    case 'revertChangeset': {
      const vault = requireVault(ctx)
      if (!payload.id) throw new Error('changeset id 必填')
      // 缺省只是预检；真实写回必须显式 write:true，由 Studio 按钮二次确认。
      return revertChangeset(vault, payload.id, { write: payload.write === true })
    }
    case 'navigation': {
      // P2-6 主题树导航：可重建派生物，与断言语义边分表分文件。
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      if (payload.rebuild === true) {
        const r = await rebuildNavigation(wiki)
        return { index: r.index, jitter: r.jitter, fallback: r.fallback, rebuilt: true }
      }
      const index = readNavigationIndex(vault)
      if (!index) return { index: null, stale: true, hint: '导航索引尚未构建，点「重建主题树」生成' }
      // 与构建侧同一口径（只算活跃断言）；历史/归档断言变化不应让导航失效。
      const claimsHash = navigationClaimsHash(await wiki.allClaims())
      return { index, stale: index.claimsHash !== claimsHash }
    }
    case 'navigationForEntity': {
      const vault = requireVault(ctx)
      const index = readNavigationIndex(vault)
      if (!index) return { found: false }
      return navigationForEntity(index, payload.entityId)
    }
    case 'compactScan': {
      // 压缩提案：扫描+入队；执行只走 reviewAccept（人工批准）。
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const proposals = await buildCompactProposals(wiki)
      if (payload.enqueue === false) return { total: proposals.length, proposals }
      const r = await enqueueCompactProposals(wiki, proposals)
      return { scanned: proposals.length, ...r }
    }
    case 'freshness': {
      // P3 新鲜度：到期只标 stale 进待复验，不自动退休。
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const policy = readSettings().freshnessDefaults
      const stale = listStaleClaims(await wiki.allClaims(), { policy })
      return {
        policy,
        total: stale.length,
        items: stale.slice(0, Math.max(1, Number(payload.limit) || 50)).map(({ claim, ...rest }) => rest),
      }
    }
    case 'skillIndex': {
      // P2-8 技能导出清单：stale 由模块按主题断言哈希/本体版本/文件缺失判定。
      const vault = requireVault(ctx)
      const idx = await readSkillIndex(vault)
      if (!idx.exists) return { exists: false, packages: [] }
      return { exists: true, packages: idx.packages ?? [], current: idx.current ?? null, builtAt: idx.builtAt ?? null }
    }
    case 'distillSkills': {
      // 只读断言 → wiki/skills/ 派生导出；绝不写回 claims。
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const r = await distillSkills(wiki, { topics: payload.topics ?? null })
      const w = writeSkillExports(vault, r.packages ?? [])
      return {
        packages: (r.packages ?? []).length,
        skipped: r.skipped ?? [],
        written: w.written.length,
        removed: w.removed.length,
        ontologyVersion: r.ontologyVersion,
        claimsHash: r.claimsHash,
      }
    }
    case 'knowledgeEvolution': {
      // P3② 熵指标 + 周变更趋势（只读，零 LLM）。
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const current = await computeEntropy(wiki)
      const trend = await entropyTrend(vault, { weeks: Math.max(1, Math.min(12, Number(payload.weeks) || 8)) })
      return { current, weeks: trend.weeks, note: trend.note }
    }
    case 'migration': {
      // P3③ 旧库迁移：plan 只读；apply 先备份后执行（复制不移动）；verify 核对。
      const vault = requireVault(ctx)
      const action = payload.action ?? 'plan'
      if (action === 'plan') return planMigration(vault)
      if (action === 'verify') return verifyMigration(vault)
      if (action === 'apply') {
        const plan = planMigration(vault)
        // 备份默认放库根 backups/（Obsidian 只挂 notes/，不会显示）；也可显式指定。
        const backupDir = typeof payload.backupDir === 'string' && payload.backupDir.trim()
          ? payload.backupDir.trim()
          : path.join(vault, 'backups')
        return applyMigration(vault, plan, { backupDir, dryRun: payload.dryRun === true, actor: 'human:studio' })
      }
      throw new Error('未知 migration action')
    }
    case 'openPage': {
      const vault = requireVault(ctx)
      const full = resolveVaultFile(vault, payload.path)
      if (!fs.existsSync(full)) throw new Error('页面不存在：' + payload.path)
      const mode = payload.mode || readSettings().searchOpenMode
      if (mode === 'none') return { mode, opened: false }
      if (mode === 'external') {
        openWithDefaultApp(full)
        return { mode, opened: true, path: payload.path }
      }
      const text = fs.readFileSync(full, 'utf8')
      return { mode: 'preview', opened: true, path: payload.path, content: text.slice(0, 60000) }
    }
    case 'setAgentEnabled': {
      writePluginConfig({ agentEnabled: payload.enabled === true })
      return { agentEnabled: payload.enabled === true }
    }
    case 'setVault': {
      const vault = normalizeVaultPath(payload?.vault)
      if (!vault) throw new Error('vault 必填')
      // 只改「无会话上下文时的默认库」；会话里一律按工作区走，要全局覆盖请用「固定」。
      const cfg = readPluginConfig()
      const vaults = cfg.vaults ?? []
      if (!vaults.some((v) => sameVaultPath(v.path, vault))) {
        vaults.push({ path: vault, name: payload.name ?? path.basename(vault), addedAt: new Date().toISOString() })
      }
      writePluginConfig({ activeVault: vault, vaults })
      return { vault, vaults }
    }
    case 'listVaults': {
      const cfg = readPluginConfig()
      return { vaults: cfg.vaults ?? [], activeVault: cfg.activeVault ?? null }
    }
    case 'removeVault': {
      // 只从列表里移除这一项，绝不删除磁盘上的任何文件。
      const cfg = readPluginConfig()
      const vaults = removeVaultEntry({ vaults: cfg.vaults ?? [], activeVault: cfg.activeVault ?? null }, payload?.path)
      writePluginConfig({ vaults })
      return { vaults, removed: payload.path }
    }
    case 'setActiveVault': {
      writePluginConfig({ activeVault: payload.path })
      return { activeVault: payload.path }
    }
    case 'setFixedVault': {
      // null/空串 = 取消固定，回到「跟随工作区」。
      const raw = payload?.path
      if (raw === null || raw === undefined || String(raw).trim() === '') {
        writePluginConfig({ fixedVault: null })
        return { fixedVault: null }
      }
      if (!path.isAbsolute(String(raw))) throw new Error('固定库必须是绝对路径')
      const fixed = normalizeVaultPath(raw)
      if (!fixed) throw new Error('固定库路径无效')
      const cfg = readPluginConfig()
      const vaults = cfg.vaults ?? []
      if (!vaults.some((v) => sameVaultPath(v.path, fixed))) {
        vaults.push({ path: fixed, name: payload.name ?? path.basename(fixed), addedAt: new Date().toISOString() })
      }
      writePluginConfig({ fixedVault: fixed, vaults })
      return { fixedVault: fixed, vaults }
    }
    case 'renameVault': {
      const cfg = readPluginConfig()
      const vaults = (cfg.vaults ?? []).map((v) => v.path === payload.path ? { ...v, name: payload.name } : v)
      writePluginConfig({ vaults })
      return { vaults }
    }
    case 'initVault': {
      const vault = payload?.vault || currentVault(ctx)
      if (!vault) throw new Error('vault 必填')
      const wiki = openVault(vault, { autoInit: true })
      return { vault, initialized: wiki.isInitialized() }
    }
    case 'health': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      return wiki.health()
    }
    case 'search': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const idx = wiki.loadSearchIndex()
      const hits = idx.search(payload.query, { limit: payload.limit ?? 20, kinds: payload.kinds ?? null })
      const facets = { claim: 0, entity: 0, page: 0 }
      for (const h of hits) facets[h.doc.kind] = (facets[h.doc.kind] ?? 0) + 1
      const q = String(payload.query ?? '').toLowerCase()
      const entityMap = wiki.entities()
      const claimMap = new Map((await wiki.allClaims()).map((c) => [c.id, c]))
      // 去掉 frontmatter / HTML 注释 / markdown 记号，让摘要是可读知识而非源码
      const clean = (t) => String(t ?? '')
        .replace(/^---[\s\S]*?---\s*/, '')
        .replace(/<!--[\s\S]*?-->/g, ' ')
        .replace(/\[\[([^\]|]*\|)?([^\]]*)\]\]/g, '$2')
        .replace(/[#>*_`]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
      const excerpt = (text) => {
        const body = clean(text)
        const at = q ? body.toLowerCase().indexOf(q) : -1
        const start = at > 60 ? at - 60 : 0
        return body.slice(start, start + 220)
      }
      const result = {
        total: hits.length,
        facets,
        hits: hits.map((h) => {
          const ref = h.doc.ref ?? {}
          let refPath = ref.path ?? null
          if (!refPath && ref.entity && entityMap[ref.entity]) refPath = entityPagePath(entityMap[ref.entity])
          // v3 索引不存 claim 的页面路径：按主语实体派生（可重建物不重复落盘）
          if (!refPath && ref.claim && ref.s && entityMap[ref.s]) refPath = entityPagePath(entityMap[ref.s])
          let meta = null
          let snippet = ''
          if (h.doc.kind === 'entity') {
            const e = entityMap[ref.entity]
            let related = 0
            for (const c of claimMap.values()) if (c.s === ref.entity || c.o === ref.entity) related++
            meta = e ? { type: e.type, aliases: e.aliases ?? [], summary: e.summary ?? null, related } : { type: ref.type, related }
            let pageText = ''
            if (refPath) {
              try {
                const full = path.join(vault, refPath)
                if (fs.statSync(full).size <= 1024 * 1024) pageText = fs.readFileSync(full, 'utf8')
              } catch { /* 页面不存在则忽略 */ }
            }
            snippet = excerpt(e?.summary ?? '') || excerpt(pageText) || (e?.aliases ?? []).join('、')
          } else if (h.doc.kind === 'claim') {
            const c = claimMap.get(ref.claim)
            const subj = entityMap[ref.s]?.canonical ?? ref.s
            const obj = typeof ref.o === 'string' && ref.o.startsWith('ent_') ? (entityMap[ref.o]?.canonical ?? ref.o) : String(ref.o)
            meta = {
              subject: subj, predicate: ref.p, object: obj,
              status: c?.status ?? ref.status, conf: c?.conf ?? null,
              evidence: c?.ev?.[0]?.src ?? null,
            }
            snippet = `${subj} ${ref.p} ${obj}` + (c ? `（${c.status} · 置信 ${c.conf}）` : '') + (c?.ev?.[0]?.src ? ` · 证据：${c.ev[0].src}` : '')
          } else {
            // P1 瘦身：索引不再存整段正文；页面摘要改读原件（wiki/ 是可重建视图），读不到退回短摘要
            let pageText = ''
            if (refPath) {
              try {
                const full = path.join(vault, refPath)
                if (fs.statSync(full).size <= 1024 * 1024) pageText = fs.readFileSync(full, 'utf8')
              } catch { /* 页面不存在则忽略 */ }
            }
            snippet = excerpt(pageText) || excerpt(h.doc.body || h.doc.snippet)
          }
          return {
            kind: h.doc.kind,
            title: h.doc.title,
            score: Number(h.score.toFixed(2)),
            ref: { ...ref, path: refPath },
            meta,
            snippet,
          }
        }),
      }
      // P1-C：原文旁路（Studio 快查可选 scope=raw/auto；缺省行为不变）
      if (payload.scope === 'raw' || (payload.scope === 'auto' && hits.length < 3)) {
        const evidenceSrcs = new Set()
        for (const c of claimMap.values()) for (const e of c.ev ?? []) if (e?.src) evidenceSrcs.add(e.src)
        result.raw = searchRawEvidence(vault, payload.query, { evidenceSrcs })
      }
      return result
    }
    case 'rebuildIndex': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const idx = await wiki.rebuildIndex()
      let derived = null
      try { derived = await deriveRelations(wiki) } catch (err) { derived = { error: err.message } }
      return { ...idx, derivedRelations: derived && !derived.error ? { derived: derived.derived, rejected: derived.rejected, byRule: derived.byRule } : derived }
    }
    case 'renderAll': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      return wiki.renderAll()
    }
    case 'upsertEntity': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      return wiki.upsertEntity(payload.entity)
    }
    case 'assert': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      return wiki.assert(payload)
    }
    case 'regenSchema': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      wiki.regenerateSchema()
      return { ok: true }
    }
    case 'listSources': {
      const vault = requireVault(ctx)
      const intake = listIntakeCandidates(vault)
      return { sources: intake.candidates, needsProcessing: intake.needsProcessing, rootFiles: intake.rootFiles, unmatched: intake.unmatched, counts: intake.counts }
    }
    case 'ingestStatus': {
      const vault = requireVault(ctx)
      return { interrupted: listInterrupted(vault) }
    }
    case 'ingestSource': {
      // 需要在请求里带 llm 函数序列化？不行——改为：Client 触发，Host 用注入的 llm
      // M1：暂由 Host 内部根据 payload.provider 决定。当前版本要求 payload.dryRun=true 仅做体检。
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      if (payload.dryRun) {
        // 只返回会做什么：分块、预算、是否需要重算
        const { sourceIdentity } = await import('./src/core/content-hash.js')
        const full = path.join(vault, payload.source)
        if (!fs.existsSync(full)) throw new Error('源不存在')
        const text = fs.readFileSync(full, 'utf8')
        const identity = sourceIdentity(text)
        const { chunkSource, DEFAULT_BUDGET } = await import('./src/core/ingest-pipeline.js')
        const { chunks, truncated } = chunkSource(text, DEFAULT_BUDGET)
        const { sourceStatus, isSourceSettled } = await import('./src/core/ingest-ledger.js')
        const last = await sourceStatus(vault, payload.source)
        const skipped = isSourceSettled(last, identity.hash)
        return {
          source: payload.source,
          hash: identity.hash,
          length: identity.length,
          lines: identity.lines,
          chunks: chunks.length,
          truncated,
          skipped,
          lastIngested: last?.lastTs ?? null,
        }
      }
      throw new Error('ingestSource 非 dryRun 模式需要 Host 注入 llm，M1 暂由 UI/脚本触发')
    }
    case 'listConflicts': {
      const vault = requireVault(ctx)
      const dir = path.join(vault, '.wiki', 'review', 'conflicts')
      if (!fs.existsSync(dir)) return { conflicts: [] }
      const out = []
      for (const f of fs.readdirSync(dir)) {
        if (!f.endsWith('.json')) continue
        out.push(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')))
      }
      return { conflicts: out }
    }
    case 'deepQuery': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      return deepQuery(wiki, payload)
    }
    case 'graphStats': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const { buildGraph } = await import('./src/core/graph-index.js')
      const entities = wiki.entities()
      const claims = await wiki.allClaims()
      const g = buildGraph(claims, entities)
      return g.stats()
    }
    case 'reviewList': {
      const vault = requireVault(ctx)
      // 只附上已缓存的解读，不在列表接口里生成（生成改由 viewport 触发 reviewInsights）。
      const attachCached = (items) => items.map((item) => {
        const insight = readReviewInsight(vault, item)
        return insight ? { ...item, insight } : item
      })
      // 默认仍只返回待处理（向后兼容）；view=all 返回全状态分组供管理页页签与历史
      if (payload.view === 'all') {
        const items = await enrichReviewDisplay(vault, await allItems(vault))
        return {
          pending: attachCached(items.filter((i) => i.status === 'pending')),
          deferred: attachCached(items.filter((i) => i.status === 'deferred')),
          resolved: items.filter((i) => i.status === 'accepted' || i.status === 'rejected'),
        }
      }
      return { items: attachCached(await enrichReviewDisplay(vault, await pendingItems(vault, { limit: payload.limit ?? 20 }))) }
    }
    case 'reviewPage': {
      // 管理页滚动懒加载：一次只回 10 条 + 三个页签总数；解读只附缓存。
      const vault = requireVault(ctx)
      const page = await pageReviewItems(vault, payload.tab, { offset: payload.offset, limit: payload.limit })
      const displayItems = await enrichReviewDisplay(vault, page.items)
      const enriched = payload.insights === false
        ? displayItems
        : displayItems.map((item) => {
          const insight = readReviewInsight(vault, item)
          return insight ? { ...item, insight } : item
        })
      return { ...page, items: enriched }
    }
    case 'reviewInsights': {
      // 视口触发：把可见条目放进后台顺序队列，逐条生成解读；不阻塞请求、不并发轰炸模型。
      const vault = requireVault(ctx)
      if (!ctx.llm) return reviewInsightState()
      const ids = [...new Set((Array.isArray(payload.ids) ? payload.ids : []).filter(Boolean))].slice(0, 10)
      const model = pickModel(payload)
      if (!model) return { ...reviewInsightState(), error: '请选择 AI 解读使用的模型' }
      const lifecycle = globalThis.__dshLlmWikiPlusLifecycle ??= { disposers: [] }
      const state = lifecycle.reviewInsight ??= { running: false, queue: [], done: 0, failed: 0, current: null, startedAt: null, finishedAt: null }
      for (const id of ids) if (!state.queue.includes(id)) state.queue.push(id)
      if (!state.running && state.queue.length) {
        state.running = true
        state.startedAt = new Date().toISOString()
        state.finishedAt = null
        ;(async () => {
          const wiki = new Wiki(vault)
          const chat = makeChatLlm(ctx, { model, purpose: 'wiki-review-insight' })
          try {
            while (state.queue.length) {
              const id = state.queue.shift()
              state.current = id
              try {
                const item = await getItem(vault, id)
                if (!item || item.status === 'accepted' || item.status === 'rejected') { state.done++; continue }
                await generateReviewInsight(wiki, item, { chat, model: model?.model ?? null, provider: model?.provider ?? null })
                state.done++
              } catch { state.failed++ }
            }
          } finally {
            state.running = false
            state.current = null
            state.finishedAt = new Date().toISOString()
          }
        })().catch(() => { state.running = false })
      }
      return reviewInsightState(state)
    }
    case 'reviewInsightStatus': {
      return reviewInsightState()
    }
    case 'reviewBatch': {
      // 多选批量操作：接受/驳回/延后；逐条执行、互不阻断，返回成功与失败明细。
      const vault = requireVault(ctx)
      const ids = [...new Set((Array.isArray(payload.ids) ? payload.ids : []).filter(Boolean))]
      if (!ids.length) throw new Error('ids 不能为空')
      if (ids.length > 50) throw new Error('单次批量最多 50 条')
      const action = payload.action ?? 'accept'
      const applied = []
      const failed = []
      for (const id of ids) {
        try {
          if (action === 'accept') {
            const r = await acceptReviewItem(vault, id, payload.note ?? null)
            applied.push({ id, applied: r.applied })
          } else if (action === 'reject') {
            await reject(vault, id, payload.reason)
            applied.push({ id })
          } else if (action === 'defer') {
            await defer(vault, id, null, payload.note)
            applied.push({ id })
          } else {
            throw new Error(`不支持的批量动作：${action}`)
          }
        } catch (error) {
          failed.push({ id, error: error.message })
        }
      }
      return { ok: failed.length === 0, action, applied: applied.length, appliedItems: applied, failed }
    }
    case 'reviewAccept': {
      const vault = requireVault(ctx)
      return acceptReviewItem(vault, payload.id, payload.note)
    }
    case 'reviewReject': {
      const vault = requireVault(ctx)
      await reject(vault, payload.id, payload.reason)
      return { ok: true }
    }
    case 'reviewDefer': {
      const vault = requireVault(ctx)
      await defer(vault, payload.id, null, payload.note)
      return { ok: true }
    }
    case 'reviewResume': {
      // 把一条已延后项恢复回待处理
      const vault = requireVault(ctx)
      await resumeItem(vault, payload.id, payload.note)
      return { ok: true }
    }
    case 'reviewStats': {
      const vault = requireVault(ctx)
      return queueStats(vault)
    }
    case 'searchProviders': {
      // 检索与深研的可用性 + 凭据状态（不返回明文）。
      const providers = await providerAvailability(ctx)
      let service = null
      try { service = ctx.credentials ?? ctx.get?.('credentials') ?? null } catch { service = null }
      const refs = [
        ['searxngUrl', 'SearXNG 实例 URL'],
        ['brave', 'Brave API Key'],
        ['bocha', '博查 API Key'],
        ['metaso', '秘塔 API Key'],
        ['firecrawl', 'Firecrawl API Key'],
        ['felo', 'Felo API Key'],
        ['unifuncs', 'UniFuncs 深研 Key'],
      ]
      const credentials = []
      for (const [key, label] of refs) {
        const ref = CREDENTIAL_REFS[key]
        let info = { configured: false, masked: null, writable: true }
        try { if (service) info = (await service.describe(ref)) ?? info } catch { /* 读不到按未配置 */ }
        if (!service) Object.assign(info, secretStatus(ref))
        credentials.push({ ref, label, configured: Boolean(info.configured), masked: info.masked ?? null, writable: Boolean(info.writable) })
      }
      return { providers, credentials, providerLabels: PROVIDER_LABELS, researchDefaults: RESEARCH_DEFAULTS }
    }
    case 'searchWeb': {
      return searchWebImpl(ctx, payload ?? {})
    }
    case 'searchFetch': {
      return fetchUrlImpl(ctx, payload ?? {})
    }
    case 'setCredential': {
      const ref = String(payload?.ref ?? '')
      if (!Object.values(CREDENTIAL_REFS).includes(ref)) throw new Error('不支持的凭据引用')
      const value = String(payload?.value ?? '')
      let service = null
      try { service = ctx.credentials ?? ctx.get?.('credentials') ?? null } catch { service = null }
      if (service?.set) {
        if (value) await service.set(ref, value)
        else await service.unset(ref)
        const info = await service.describe(ref)
        return { ok: true, ref, storage: 'credentials', configured: Boolean(info?.configured), masked: info?.masked ?? null }
      }
      // Host 插件上下文没有 credentials 服务：回退本地 0600 密钥文件（环境变量仍优先生效）。
      writeSecret(ref, value)
      return { ok: true, ref, storage: 'local-file', ...secretStatus(ref) }
    }
    case 'unknownMap': {
      const vault = requireVault(ctx)
      return buildUnknownMap(new Wiki(vault))
    }
    case 'unknownAdd': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const question = await registerQuestion(wiki, { text: payload?.question, source: 'user' })
      return { question, map: await buildUnknownMap(wiki) }
    }
    case 'unknownRefresh': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const refresh = await refreshUnknownQuestions(wiki, { questionId: payload?.questionId ?? null })
      return { ...refresh, map: await buildUnknownMap(wiki) }
    }
    case 'unknownScan': {
      const vault = requireVault(ctx)
      if (!ctx.llm) throw new Error('DSH LLM 服务不可用，无法做语义缺口扫描')
      const wiki = new Wiki(vault)
      const model = pickModel(payload)
      const chat = makeChatLlm(ctx, { model, purpose: 'wiki-gap-scan' })
      const result = await scanGaps(wiki, {
        chat,
        maxEntities: Math.max(10, Math.min(200, Number(payload?.maxEntities) || 60)),
        maxClaims: Math.max(10, Math.min(300, Number(payload?.maxClaims) || 80)),
      })
      const semanticScan = await saveSemanticGapScan(wiki, result)
      return { semanticScan, map: await buildUnknownMap(wiki) }
    }
    case 'unknownExpansion': {
      const vault = requireVault(ctx)
      return { overview: readExpansionOverview(vault, { limit: payload?.limit ?? 20 }), defaults: EXPANSION_DEFAULTS }
    }
    case 'unknownExpansionConfig': {
      const vault = requireVault(ctx)
      const config = saveExpansionConfig(vault, payload ?? {})
      return { config, overview: readExpansionOverview(vault, { limit: 20 }) }
    }
    case 'unknownExpand': {
      const vault = requireVault(ctx)
      const mode = payload?.mode === 'model' ? 'model' : 'rule'
      let chat = null
      if (mode === 'model') {
        if (!ctx.llm) throw new Error('DSH LLM 服务不可用，无法做模型深扫')
        chat = makeChatLlm(ctx, { model: pickModel(payload), purpose: 'wiki-boundary-expand' })
      }
      const wiki = new Wiki(vault)
      return withExpansionLock(vault, async () => {
        const expansion = await runBoundaryExpansion(wiki, {
          mode,
          chat,
          maxQuestions: payload?.maxQuestions,
          maxDepth: payload?.maxDepth,
        })
        return {
          expansion,
          overview: readExpansionOverview(vault, { limit: 20 }),
          map: await buildUnknownMap(wiki),
        }
      })
    }
    case 'unknownResearch': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const question = payload?.gapId
        ? await ensureQuestionForGap(wiki, payload.gapId)
        : getQuestion(vault, payload?.questionId)
      if (!question) throw new Error('未知问题不存在，请先刷新地图')
      if (question.status === 'resolved' && payload?.force !== true) {
        return { resolved: true, question, message: '当前活跃断言已覆盖这个问题，无需重复研究' }
      }
      const started = await startResearchTask(ctx, vault, {
        ...payload,
        question: question.text,
        questionId: question.id,
        gapIds: question.gapIds ?? [],
        backend: payload?.backend ?? RESEARCH_BACKENDS.AGENT,
      })
      return { ...started, question }
    }
    case 'researchStart': {
      const vault = requireVault(ctx)
      return startResearchTask(ctx, vault, payload ?? {})
    }
    case 'researchRun': {
      const vault = requireVault(ctx)
      const task = await getResearchTask(vault, payload?.taskId)
      if (!task) throw new Error('研究任务不存在')
      if (!['open', 'failed', 'cancelled'].includes(task.status)) throw new Error(`任务状态 ${task.status} 不能重新启动`)
      await updateResearchTask(vault, { id: task.id, patch: { status: 'open', error: '' } })
      runResearchWorker(ctx, vault)
      return { ok: true, task: attachResearchJob({ ...task, status: 'open' }) }
    }
    case 'researchTasks': {
      const vault = requireVault(ctx)
      const tasks = (await listUnifiedResearchTasks(vault)).map(attachResearchJob)
      const worker = researchWorkerState()
      return {
        tasks,
        worker: { running: Boolean(worker.running), currentId: worker.currentId ?? null },
        budgetDefaults: RESEARCH_BUDGET,
      }
    }
    case 'researchGet': {
      const vault = requireVault(ctx)
      const task = await getResearchTask(vault, payload?.taskId)
      if (!task) throw new Error('研究任务不存在')
      return { task: attachResearchJob(task) }
    }
    case 'researchCancel': {
      const vault = requireVault(ctx)
      const task = await getResearchTask(vault, payload?.taskId)
      if (!task) throw new Error('研究任务不存在')
      const job = researchJobMap().get(task.id)
      if (job?.controller) { try { job.controller.abort() } catch { /* 已结束 */ } }
      if (job) { job.stopped = true; job.running = false; job.phase = 'cancelled' }
      if (['archived', 'cancelled', 'completed', 'failed'].includes(task.status)) {
        return { ok: true, taskId: task.id, status: task.status, unchanged: true }
      }
      const updated = await updateResearchTask(vault, {
        id: task.id,
        patch: { status: 'cancelled', error: task.backend === 'unifuncs' ? '本地取消；UniFuncs 远端可能仍在执行' : '人工取消' },
      })
      return { ok: true, taskId: updated.id, status: updated.status }
    }
    case 'researchDelete': {
      const vault = requireVault(ctx)
      const task = await getResearchTask(vault, payload?.taskId)
      if (!task) return { ok: true, deleted: true, taskId: payload?.taskId }
      const job = researchJobMap().get(task.id)
      if (job) {
        if (job.controller) { try { job.controller.abort() } catch { /* 已结束 */ } }
        job.stopped = true; job.running = false
      }
      if (['open', 'researching', 'pending'].includes(task.status)) {
        await updateResearchTask(vault, { id: task.id, patch: { status: 'cancelled' } })
      }
      await appendResearchEvent(vault, { id: task.id, deleted: true })
      researchJobMap().delete(task.id)
      return { ok: true, deleted: true, taskId: task.id }
    }
    case 'researchClear': {
      const vault = requireVault(ctx)
      const mode = payload?.mode === 'all' ? 'all' : 'done'
      const tasks = await listUnifiedResearchTasks(vault)
      const terminal = new Set(['archived', 'completed', 'cancelled', 'failed'])
      const active = new Set(['open', 'researching', 'pending'])
      const isOngoing = (task) => active.has(task.status) || Boolean(researchJobMap().get(task.id)?.running)
      // 「清除所有」也只清理非活跃记录；进行中的任务不取消、不中断、不写删除墓碑。
      const targets = tasks.filter((task) => !isOngoing(task) && (mode === 'all' || terminal.has(task.status)))
      let deleted = 0
      for (const task of targets) {
        // 删除前再读一次，避免清理期间被重新启动的任务被旧快照误删。
        const latest = await getResearchTask(vault, task.id)
        if (!latest || isOngoing(latest) || (mode === 'done' && !terminal.has(latest.status))) continue
        await appendResearchEvent(vault, { id: task.id, deleted: true })
        if (!researchJobMap().get(task.id)?.running) researchJobMap().delete(task.id)
        deleted += 1
      }
      const remaining = await listUnifiedResearchTasks(vault)
      return {
        ok: true,
        mode,
        deleted,
        kept: remaining.length,
        keptActive: remaining.filter(isOngoing).length,
      }
    }
    case 'researchRestartUnfinished': {
      const vault = requireVault(ctx)
      const tasks = await listUnifiedResearchTasks(vault)
      const done = new Set(['archived', 'completed', 'cancelled'])
      const targets = tasks.filter((task) => !done.has(task.status))
      for (const task of targets) {
        await appendResearchEvent(vault, { id: task.id, status: 'open', error: '' })
      }
      runResearchWorker(ctx, vault)
      return { ok: true, restarted: targets.length }
    }
    case 'deepResearchCreate': {
      const vault = requireVault(ctx)
      const apiKey = await resolveCredential(ctx, CREDENTIAL_REFS.unifuncs)
      const created = await createUnifuncsTask({ apiKey, query: payload?.query, params: payload?.params ?? {} })
      const task = await createAgentResearchTask(vault, {
        question: payload?.query,
        backend: RESEARCH_BACKENDS.UNIFUNCS,
        budget: { maxRounds: Number(payload?.params?.maxDepth) || RESEARCH_DEFAULTS.maxDepth },
      })
      await appendResearchEvent(vault, {
        id: task.id,
        status: created.status,
        progress: { message: `UniFuncs ${created.taskId}` },
        remoteTaskId: created.taskId,
      })
      return { ...created, localTaskId: task.id }
    }
    case 'deepResearchPoll': {
      const vault = requireVault(ctx)
      const apiKey = await resolveCredential(ctx, CREDENTIAL_REFS.unifuncs)
      const result = await queryUnifuncsTask({ apiKey, taskId: payload?.taskId })
      const tasks = await listUnifiedResearchTasks(vault)
      const localTask = tasks.find((item) => item.remoteTaskId === result.taskId || item.id === result.taskId) ?? null
      const eventId = localTask?.id ?? result.taskId
      let reportRel = null
      if (result.status === 'completed' && result.result.content.trim()) {
        const saved = saveResearchReport(vault, {
          taskId: result.taskId,
          query: localTask?.question ?? result.session.question ?? '',
          model: result.session.model ?? RESEARCH_DEFAULTS.model,
          content: result.result.content,
        })
        reportRel = saved.rel
      }
      await appendResearchEvent(vault, {
        id: eventId,
        status: result.status,
        progress: result.progress,
        reportRel,
        title: result.session.title ?? null,
      })
      return { ...result, reportRel }
    }
    case 'deepResearchTasks': {
      const vault = requireVault(ctx)
      return { tasks: await listUnifiedResearchTasks(vault), defaults: RESEARCH_DEFAULTS }
    }
    case 'deepResearchCancel': {
      const vault = requireVault(ctx)
      const taskId = String(payload?.taskId ?? '')
      if (!taskId) throw new Error('缺少 taskId')
      await appendResearchEvent(vault, {
        id: taskId,
        status: 'cancelled',
        error: 'UniFuncs 未提供取消接口：已本地停止轮询，远端任务可能仍在执行',
      })
      return { ok: true, taskId, status: 'cancelled' }
    }
    case 'deepResearchPropose': {
      const vault = requireVault(ctx)
      if (!ctx.llm) throw new Error('DSH LLM 服务不可用')
      const taskId = String(payload?.taskId ?? '')
      const tasks = await listUnifiedResearchTasks(vault)
      const task = taskId ? tasks.find((item) => item.id === taskId) : tasks.find((item) => item.noteRel || item.reportRel)
      const sourceRel = task?.noteRel || task?.reportRel
      if (!sourceRel) throw new Error('这个任务还没有已归档的笔记或报告')
      const wiki = new Wiki(vault)
      const chat = makeChatLlm(ctx, { model: defaultModelFor(), purpose: 'wiki-research-propose' })
      const result = await proposeFromResearchReport(wiki, {
        reportRel: sourceRel,
        chat,
        taskId: task.id,
        questionId: task.questionId ?? null,
        gapIds: task.gapIds ?? [],
      })
      await appendResearchEvent(vault, { id: task.id, proposalIds: result.reviewIds ?? [] })
      return { ...result, sourceRel }
    }
    case 'researchArchive': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const result = await archiveResearch(wiki, {
        taskId: payload?.taskId,
        markdown: payload?.markdown,
        title: payload?.title ?? null,
        sources: Array.isArray(payload?.sources) ? payload.sources : [],
      })
      return result
    }
    case 'researchReport': {
      const vault = requireVault(ctx)
      const rel = String(payload?.path ?? '').replace(/\\/g, '/')
      const allowed = rel.startsWith('sources/') || rel.startsWith('notes/inbox/')
      if (!allowed || rel.includes('..') || path.isAbsolute(rel)) throw new Error('只能读取 sources/ 或 notes/inbox/ 下的研究产出')
      const abs = path.join(vault, ...rel.split('/'))
      if (!fs.existsSync(abs)) throw new Error('报告不存在')
      const text = fs.readFileSync(abs, 'utf8')
      return { path: rel, text: text.slice(0, 20000), truncated: text.length > 20000 }
    }
    case 'convertDocument': {
      const vault = requireVault(ctx)
      const rel = String(payload?.path ?? '').replace(/\\/g, '/')
      if (!rel || rel.includes('..') || path.isAbsolute(rel)) throw new Error('文件路径必须相对知识库')
      const abs = path.join(vault, ...rel.split('/'))
      if (!fs.existsSync(abs)) throw new Error(`文件不存在：${rel}`)
      const ext = path.extname(rel).toLowerCase()
      const supported = isConvertibleDocument(rel)
      const manualPrompt = buildConversionPrompt(rel, vault)
      if (!supported) {
        const image = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)
        return {
          ok: true,
          mode: 'manual',
          supported: false,
          reason: image
            ? '图片需要视觉通道：Host 插件拿不到 attachments/agents，暂只能交给对话 Agent 手动转换'
            : '该类型暂不支持自动转换',
          prompt: manualPrompt,
        }
      }
      if (payload?.confirm !== true) {
        return {
          ok: true,
          requiresConfirm: true,
          supported: true,
          mode: 'auto',
          prompt: manualPrompt,
          note: '确认后在插件内运行转换子智能体（不创建 DSH 会话、不占 DSH 子代理）；PDF/PPTX/DOCX/EPUB 直接可用。',
        }
      }
      if (!ctx.llm) throw new Error('DSH LLM 服务不可用')
      if (lifecycle.convertJob?.running) throw new Error(`已有转换任务在运行：${lifecycle.convertJob.path}`)
      const modelInfo = pickModel(payload)
      const job = { running: true, path: rel, startedAt: Date.now(), phase: 'extract', steps: 0, result: null, error: null }
      lifecycle.convertJob = job
      ;(async () => {
        try {
          job.result = await runDocumentConversion(ctx, {
            vaultRoot: vault,
            inputRel: rel,
            provider: modelInfo?.provider,
            model: modelInfo?.model,
            onEvent: (event) => {
              job.steps = event.step ?? job.steps
              job.phase = event.type === 'tool' ? `tool:${event.name}` : event.type === 'assistant' ? 'thinking' : job.phase
            },
          })
        } catch (error) {
          job.error = error.message
        } finally {
          job.running = false
          job.finishedAt = Date.now()
        }
      })()
      return { ok: true, started: true, path: rel, note: '已启动插件内转换；用 convertStatus 轮询，完成后文件在 sources/<hash>/ 下' }
    }
    case 'convertStatus': {
      return { job: lifecycle.convertJob }
    }
    case 'healthCheck': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      return manualHealthCheck(wiki)
    }
    case 'scheduledScan': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      return scheduledScan(wiki)
    }
    case 'afterIngest': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      return afterIngest(wiki, payload)
    }
    case 'costReport': {
      const vault = requireVault(ctx)
      const { costReport } = await import('./src/core/cost-ledger.js')
      return costReport(vault, payload)
    }
    case 'estimateCost': {
      const vault = requireVault(ctx)
      const { estimateSourceCost } = await import('./src/core/cost-ledger.js')
      return estimateSourceCost(vault, payload.sourceLength ?? 10000)
    }
    case 'syncScan': {
      const vault = requireVault(ctx)
      const { scanSyncConflicts, syncConflictReport } = await import('./src/core/sync.js')
      const conflicts = scanSyncConflicts(vault)
      return syncConflictReport(conflicts)
    }
    case 'importLegacy': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const { importLegacyWiki } = await import('./src/core/importer.js')
      return importLegacyWiki(wiki, payload.legacyRoot, payload)
    }
    case 'importObsidian': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const { importObsidianVault } = await import('./src/core/importer.js')
      return importObsidianVault(wiki, payload.obsidianRoot, payload)
    }
    case 'listModels': {
      return { models: await listAvailableModels(ctx) }
    }
    case 'clientGraph': {
      return {
        graph: ctx.clientModules?.graph?.() ?? null,
        clientPath: ctx.clientModules?.clientPath?.('dsh-llm-wiki-plus') ?? null,
      }
    }
    case 'runIngest': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const model = pickModel(payload)
      const llm = makeIngestLlm(ctx, { model, profile: profilePromptContext(vault) })
      const media = await prepareNoteImages(ctx, vault, payload.source, model)
      const result = await ingestSource(wiki, payload.source, {
        llm,
        resume: payload.resume ?? true,
        force: payload.force ?? false,
        images: media.images,
        mediaWarnings: media.warnings,
        alignmentBackend: alignmentBackendFor(ctx),
        provider: model?.provider,
        model: model?.model,
      })
      // 摄入后自动触发钩子
      if (result.status === 'ok') {
        await afterIngest(wiki, result)
      }
      return result
    }
    case 'startIngestBatch': {
      const vault = requireVault(ctx)
      if (!ctx.llm) throw new Error('DSH LLM 服务不可用')
      const queue = jobQueueFor(ctx, vault)
      const model = pickModel(payload)
      const sources = validateIntakeSources(vault, payload.sources, { all: payload.all === true, maxFiles: payload.maxFiles ?? 20 })
      const items = sources.map((source) => ({ source, kind: source.startsWith('notes/') ? 'note' : 'source' }))
      return queue.start(items, { provider: model?.provider, model: model?.model, sessionId: payload.sessionId ?? null })
    }
    case 'listIngestJobs': {
      const vault = requireVault(ctx)
      return { jobs: jobQueueFor(ctx, vault).list(), slots: ingestSlots() }
    }
    case 'resumeIngestJob': {
      const vault = requireVault(ctx)
      return jobQueueFor(ctx, vault).resume(payload.id)
    }
    case 'retryIngestJob': {
      const vault = requireVault(ctx)
      return jobQueueFor(ctx, vault).retry(payload.id)
    }
    case 'cancelIngestJob': {
      const vault = requireVault(ctx)
      return jobQueueFor(ctx, vault).cancel(payload.id)
    }
    case 'clearIngestJobs': {
      const vault = requireVault(ctx)
      return { jobs: jobQueueFor(ctx, vault).clearFinished() }
    }
    case 'graphData': {
      return computeGraphPayload(ctx, payload)
    }
    case 'graphNodeDetail': {
      return computeNodeDetail(ctx, payload.id)
    }
    case 'ontologyDetail': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const ont = wiki.readOntology()
      if (!ont) throw new Error('库未初始化')
      const entities = Object.values(wiki.entities())
      const claims = await wiki.allClaims()
      const classCounts = {}
      for (const e of entities) classCounts[e.type] = (classCounts[e.type] ?? 0) + 1
      const predicateCounts = {}
      for (const c of claims) predicateCounts[c.p] = (predicateCounts[c.p] ?? 0) + 1
      const proposals = listOntologyProposals(vault)
      const schemaPath = path.join(vault, 'schema.md')
      return {
        version: ont.version,
        classes: Object.entries(ont.classes ?? {}).map(([name, def]) => ({
          name, ...def, instances: classCounts[name] ?? 0,
        })),
        properties: Object.entries(ont.properties ?? {}).map(([name, def]) => ({
          name, ...def, usages: predicateCounts[name] ?? 0,
        })),
        invariants: ont.invariants ?? [],
        proposals,
        schema: fs.existsSync(schemaPath) ? fs.readFileSync(schemaPath, 'utf8') : '',
        stats: {
          classes: Object.keys(ont.classes ?? {}).length,
          properties: Object.keys(ont.properties ?? {}).length,
          entities: entities.length,
          claims: claims.length,
        },
      }
    }
    case 'proposeOntology': {
      const vault = requireVault(ctx)
      const proposal = createOntologyProposal(vault, payload)
      return proposal
    }
    case 'approveOntologyProposal': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      return approveOntologyProposal(wiki, payload.id)
    }
    case 'rejectOntologyProposal': {
      const vault = requireVault(ctx)
      return rejectOntologyProposal(vault, payload.id, payload.reason)
    }
    case 'validateOntology': {
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      return validateOntology(wiki.readOntology())
    }
    case 'indexStats': {
      const vault = requireVault(ctx)
      const compact = path.join(vault, 'wiki', 'index.md')
      const full = path.join(vault, 'wiki', 'index.full.md')
      const size = (p) => (fs.existsSync(p) ? fs.statSync(p).size : 0)
      return {
        compactBytes: size(compact),
        fullBytes: size(full),
        compactLines: fs.existsSync(compact) ? fs.readFileSync(compact, 'utf8').split('\n').length : 0,
        fullLines: fs.existsSync(full) ? fs.readFileSync(full, 'utf8').split('\n').length : 0,
      }
    }
    case 'diagnoseEntities': {
      // 只读诊断：伪实体（数字/日期/数量）+ 同物多名候选，供 Agent 决定清理范围
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const { diagnoseEntities } = await import('./src/core/entity-cleanup.js')
      return diagnoseEntities(wiki)
    }
    case 'proposeEntityCleanup': {
      // Agent 一键生成清理提案（只入队，不改库）；人在 Studio「管理」页接受后才生效
      const vault = requireVault(ctx)
      const wiki = new Wiki(vault)
      const { proposeCleanup } = await import('./src/core/entity-cleanup.js')
      return proposeCleanup(wiki, {
        noise: payload.noise !== false,
        duplicates: payload.duplicates !== false,
        limit: Math.max(1, Math.min(200, Number(payload.limit) || 50)),
        mergeTargets: payload.mergeTargets ?? {},
      })
    }
    default:
      throw new Error(`未知 action：${action}`)
  }
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []
    req.on('data', (c) => chunks.push(c))
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')))
    req.on('error', reject)
  })
}

// ─── 页面打开 ───────────────────────────────────────────────
function entityPagePath(entity) {
  const slug = String(entity.canonical ?? '')
    .normalize('NFKC').trim().toLowerCase()
    .replace(/[\s_]+/g, '-').replace(/[^\w一-鿿\-]/g, '')
    .replace(/-+/g, '-').replace(/^-|-$/g, '')
  const t = String(entity.type || '').toLowerCase()
  const dir = t === 'concept' || t === 'theory' ? 'concepts' : 'entities'
  return `wiki/${dir}/${slug}.md`
}

function resolveVaultFile(vault, rel) {
  const root = path.resolve(vault)
  const full = path.resolve(root, String(rel || ''))
  if (full !== root && !full.startsWith(root + path.sep)) throw new Error('路径越界')
  return full
}

function countWikiPages(wikiDir) {
  let n = 0
  if (!fs.existsSync(wikiDir)) return 0
  const walk = (dir) => {
    let entries = []
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return }
    for (const ent of entries) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.isFile() && ent.name.toLowerCase().endsWith('.md')) n++
    }
  }
  walk(wikiDir)
  return n
}

function countLines(file) {
  try {
    return fs.readFileSync(file, 'utf8').split('\n').length
  } catch { return 0 }
}

function openWithDefaultApp(full) {
  const platform = process.platform
  if (platform === 'win32') {
    spawn('cmd', ['/c', 'start', '', full], { detached: true, stdio: 'ignore', windowsHide: true }).unref()
  } else if (platform === 'darwin') {
    spawn('open', [full], { detached: true, stdio: 'ignore' }).unref()
  } else {
    spawn('xdg-open', [full], { detached: true, stdio: 'ignore' }).unref()
  }
}

// ─── 本体提案 ───────────────────────────────────────────────
function proposalsDir(vault) {
  return path.join(vault, '.wiki', 'ontology-proposals')
}

function listOntologyProposals(vault) {
  const dir = proposalsDir(vault)
  if (!fs.existsSync(dir)) return []
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')) } catch { return null }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
}

function createOntologyProposal(vault, payload) {
  const kind = payload.kind
  if (!['class', 'property'].includes(kind)) throw new Error('kind 必须是 class 或 property')
  const name = String(payload.name ?? '').trim()
  if (!name) throw new Error('name 必填')
  const dir = proposalsDir(vault)
  fs.mkdirSync(dir, { recursive: true })
  const proposal = {
    id: `ontp_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`,
    kind,
    name,
    definition: payload.definition ?? {},
    evidence: Array.isArray(payload.evidence) ? payload.evidence : [],
    question: payload.question ?? '',
    status: 'pending',
    createdAt: new Date().toISOString(),
  }
  fs.writeFileSync(path.join(dir, `${proposal.id}.json`), JSON.stringify(proposal, null, 2), 'utf8')
  return proposal
}

function approveOntologyProposal(wiki, id) {
  const file = path.join(proposalsDir(wiki.vaultRoot), `${id}.json`)
  if (!fs.existsSync(file)) throw new Error('提案不存在')
  const proposal = JSON.parse(fs.readFileSync(file, 'utf8'))
  if (proposal.status !== 'pending') throw new Error('提案已处理')
  const ont = wiki.readOntology()
  if (proposal.kind === 'class') {
    if (ont.classes?.[proposal.name]) throw new Error(`类 ${proposal.name} 已存在`)
    ont.classes = { ...(ont.classes ?? {}), [proposal.name]: { parent: null, ...proposal.definition } }
  } else {
    if (ont.properties?.[proposal.name]) throw new Error(`关系 ${proposal.name} 已存在`)
    ont.properties = { ...(ont.properties ?? {}), [proposal.name]: { domain: ['Artifact'], range: ['Artifact'], conflict: 'supersede', ...proposal.definition } }
  }
  ont.version = (ont.version ?? 1) + 1
  wiki.writeOntology(ont)
  proposal.status = 'approved'
  proposal.approvedAt = new Date().toISOString()
  proposal.ontologyVersion = ont.version
  fs.writeFileSync(file, JSON.stringify(proposal, null, 2), 'utf8')
  return { proposal, ontologyVersion: ont.version }
}

function rejectOntologyProposal(vault, id, reason) {
  if (!reason) throw new Error('驳回必须填写原因')
  const file = path.join(proposalsDir(vault), `${id}.json`)
  if (!fs.existsSync(file)) throw new Error('提案不存在')
  const proposal = JSON.parse(fs.readFileSync(file, 'utf8'))
  proposal.status = 'rejected'
  proposal.reason = reason
  proposal.resolvedAt = new Date().toISOString()
  fs.writeFileSync(file, JSON.stringify(proposal, null, 2), 'utf8')
  return proposal
}

function validateOntology(ont) {
  const errors = []
  const warnings = []
  if (!ont) return { errors: ['本体不存在'], warnings }
  for (const [name, def] of Object.entries(ont.classes ?? {})) {
    if (def.parent && !ont.classes?.[def.parent]) errors.push(`类 ${name} 的父类 ${def.parent} 不存在`)
    for (const d of def.disjoint_with ?? []) {
      if (!ont.classes?.[d]) errors.push(`类 ${name} 的不相交类 ${d} 不存在`)
      if (d === name) errors.push(`类 ${name} 不能与自己不相交`)
    }
  }
  for (const [name, def] of Object.entries(ont.properties ?? {})) {
    for (const d of def.domain ?? []) if (!ont.classes?.[d]) errors.push(`关系 ${name} 的 domain 类 ${d} 不存在`)
    for (const r of def.range ?? []) if (!ont.classes?.[r]) errors.push(`关系 ${name} 的 range 类 ${r} 不存在`)
    if (!def.conflict) warnings.push(`关系 ${name} 未声明 conflict 策略，将默认 supersede`)
  }
  // 父类环
  const visiting = new Set(); const done = new Set()
  const walk = (name, trail) => {
    if (done.has(name)) return
    if (visiting.has(name)) { errors.push(`类继承成环：${[...trail, name].join(' → ')}`); return }
    visiting.add(name)
    const p = ont.classes?.[name]?.parent
    if (p) walk(p, [...trail, name])
    visiting.delete(name); done.add(name)
  }
  for (const name of Object.keys(ont.classes ?? {})) walk(name, [])
  return {
    errors,
    warnings,
    ok: errors.length === 0,
    version: ont.version ?? 1,
  }
}
