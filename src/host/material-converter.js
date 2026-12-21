// 把原始材料（PDF / EPUB / .scroll.html / Office 等）转换为 temp 缓存，
// 供插件摄入队列与 Agent 工具直接调用；不读取任何凭据，不依赖外部后台脚本。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { findMaterialCache, isCacheableMaterial, writeMaterialMarkdown } from '../core/material-cache.js'

const SCRIPT = path.join(import.meta.dirname, '..', '..', 'scripts', 'prepare-material-cache.py')
const DEFAULT_TIMEOUT_MS = 30 * 60 * 1000

function run(cmd, args, { timeoutMs = 120000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    let settled = false
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      try { child.kill() } catch { /* 已退出 */ }
      reject(new Error(`命令超时：${cmd}`))
    }, timeoutMs)
    child.stdout.on('data', (data) => { stdout += data })
    child.stderr.on('data', (data) => { stderr += data })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      reject(error)
    })
    child.on('close', (code) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(stderr.trim() || `命令退出码 ${code}`))
    })
  })
}

function pythonCandidates() {
  const home = process.env.DSH_HOME || (process.env.HOME ? `${process.env.HOME}/.dsh` : null) || `${os.homedir()}/.dsh`
  return [
    process.env.DSH_WIKI_PYTHON,
    'python',
    'python3',
    path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'),
  ].filter(Boolean)
}

let docsPythonCache
let basicPythonCache
let fitzPythonCache

async function probePython(candidate, expression) {
  try {
    await run(candidate, ['-c', `import importlib.util as u; raise SystemExit(0 if (${expression}) else 1)`], { timeoutMs: 15000 })
    return true
  } catch {
    return false
  }
}

/** 找到能 import 文档转换依赖（markitdown 或 fitz）的 Python。 */
export async function findMaterialPython({ docs = true } = {}) {
  if (docs && docsPythonCache !== undefined) return docsPythonCache
  if (!docs && basicPythonCache !== undefined) return basicPythonCache
  const expression = docs
    ? "u.find_spec('fitz') or u.find_spec('markitdown') or u.find_spec('opendataloader_pdf')"
    : 'True'
  let found = null
  for (const candidate of pythonCandidates()) {
    if (await probePython(candidate, expression)) { found = candidate; break }
  }
  if (docs) docsPythonCache = found
  else basicPythonCache = found
  return found
}

/** 找到能 import PyMuPDF（fitz）的 Python：PDF 页面渲染必须有 fitz。 */
export async function findPdfRenderPython() {
  if (fitzPythonCache !== undefined) return fitzPythonCache
  let found = null
  for (const candidate of pythonCandidates()) {
    if (await probePython(candidate, "u.find_spec('fitz')")) { found = candidate; break }
  }
  fitzPythonCache = found
  return found
}

/**
 * 把单个材料转换为 temp 缓存；已存在缓存默认直接复用。
 * @returns {Promise<{status:'cached'|'ok', mdRel:string, images:number, method:string|null, cache:object}>}
 */
export async function convertMaterialToCache(vaultRoot, materialRel, { force = false, timeoutMs = DEFAULT_TIMEOUT_MS, engine = 'auto' } = {}) {
  const rel = String(materialRel ?? '').replace(/\\/g, '/')
  if (!rel || rel.includes('..') || path.isAbsolute(rel)) throw new Error(`材料路径必须位于知识库内：${materialRel}`)
  if (!isCacheableMaterial(rel)) throw new Error(`不是可转换材料：${rel}`)
  const abs = path.resolve(vaultRoot, ...rel.split('/'))
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`材料不存在：${rel}`)

  const existing = !force && (engine === 'auto' || engine === '') ? findMaterialCache(vaultRoot, rel) : null
  if (existing) {
    return { status: 'cached', mdRel: existing.mdRel, images: 0, method: null, cache: existing }
  }

  const isScroll = /\.scroll\.html$/i.test(rel)
  const python = await findMaterialPython({ docs: !isScroll })
  if (!python) {
    throw new Error('未找到可用的 Python 文档转换环境：需要安装 markitdown 或 PyMuPDF（fitz）；扫描版 PDF 还需要 rapidocr_onnxruntime。可设置环境变量 DSH_WIKI_PYTHON 指向可用 Python。')
  }
  const args = [SCRIPT, '--vault', vaultRoot, '--file', abs, '--json', '--engine', engine || 'auto']
  if (force) args.push('--force')
  const { stdout, stderr } = await run(python, args, { timeoutMs })
  const resultLine = stdout.split(/\r?\n/).reverse().find((line) => line.startsWith('RESULT '))
  if (!resultLine) {
    throw new Error(`材料转换脚本没有返回结果：${(stderr || stdout).trim().slice(-500) || '空输出'}`)
  }
  let parsed
  try { parsed = JSON.parse(resultLine.slice('RESULT '.length)) } catch (error) {
    throw new Error(`材料转换结果无法解析：${error.message}`)
  }
  if (parsed?.status === 'failed' || parsed?.status === 'error') {
    throw new Error(parsed.error || '材料转换失败')
  }
  const cache = findMaterialCache(vaultRoot, rel)
  if (!cache) throw new Error(`材料转换完成但没有找到缓存 markdown：${rel}`)
  return {
    status: parsed.status === 'cached' ? 'cached' : 'ok',
    mdRel: cache.mdRel,
    images: parsed.images ?? 0,
    method: parsed.method ?? null,
    cache,
  }
}

/**
 * 渲染 PDF 页面为 PNG（供多模态模型 / 子代理用 read_image 阅读）。
 * @returns {Promise<{pages:string[], pagesRel:string[], count:number, totalPages:number, dir:string}>}
 */
export async function renderMaterialPages(vaultRoot, materialRel, { pages = '', dpi = 120, maxPages = 60, timeoutMs = 10 * 60 * 1000 } = {}) {
  const rel = String(materialRel ?? '').replace(/\\/g, '/')
  if (!rel || rel.includes('..') || path.isAbsolute(rel)) throw new Error(`材料路径必须位于知识库内：${materialRel}`)
  if (!/\.pdf$/i.test(rel)) throw new Error(`只有 PDF 支持页面渲染：${rel}`)
  const abs = path.resolve(vaultRoot, ...rel.split('/'))
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`材料不存在：${rel}`)
  const python = await findPdfRenderPython()
  if (!python) throw new Error('未找到可用的 Python 环境（需要 PyMuPDF/fitz 渲染 PDF 页面）')
  const args = [SCRIPT, '--vault', vaultRoot, '--file', abs, '--json', '--render-pages', '--dpi', String(dpi), '--max-pages', String(maxPages)]
  if (pages) args.push('--pages', String(pages))
  const { stdout, stderr } = await run(python, args, { timeoutMs })
  const resultLine = stdout.split(/\r?\n/).reverse().find((line) => line.startsWith('RESULT '))
  if (!resultLine) throw new Error(`页面渲染脚本没有返回结果：${(stderr || stdout).trim().slice(-400) || '空输出'}`)
  const parsed = JSON.parse(resultLine.slice('RESULT '.length))
  if (parsed?.status === 'failed' || parsed?.status === 'error') throw new Error(parsed.error || '页面渲染失败')
  const list = Array.isArray(parsed.pages) ? parsed.pages : []
  return {
    pages: list,
    pagesRel: list.map((item) => path.relative(vaultRoot, item).replace(/\\/g, '/')),
    count: list.length,
    totalPages: parsed.totalPages ?? list.length,
    dir: parsed.dir ?? '',
  }
}

/**
 * 只读探测材料结构（不转换、不写缓存），供 worker 自主选择引擎/多模态路径。
 */
export async function analyzeMaterial(vaultRoot, materialRel, { timeoutMs = 60 * 1000 } = {}) {
  const rel = String(materialRel ?? '').replace(/\\/g, '/')
  if (!rel || rel.includes('..') || path.isAbsolute(rel)) throw new Error(`材料路径必须位于知识库内：${materialRel}`)
  if (!isCacheableMaterial(rel)) throw new Error(`不是可转换材料：${rel}`)
  const abs = path.resolve(vaultRoot, ...rel.split('/'))
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`材料不存在：${rel}`)
  const python = /\.pdf$/i.test(rel)
    ? await findPdfRenderPython()
    : (await findMaterialPython({ docs: false }) || await findMaterialPython({ docs: true }))
  if (!python) throw new Error('未找到可用的 Python 环境（PDF 需要 PyMuPDF/fitz；EPUB/scroll 需要基础 Python 3）')
  const args = [SCRIPT, '--vault', vaultRoot, '--file', abs, '--json', '--analyze']
  const { stdout, stderr } = await run(python, args, { timeoutMs })
  const resultLine = stdout.split(/\r?\n/).reverse().find((line) => line.startsWith('RESULT '))
  if (!resultLine) throw new Error(`材料分析脚本没有返回结果：${(stderr || stdout).trim().slice(-400) || '空输出'}`)
  let parsed
  try { parsed = JSON.parse(resultLine.slice('RESULT '.length)) } catch (error) { throw new Error(`材料分析结果无法解析：${error.message}`) }
  if (parsed?.status === 'failed' || parsed?.status === 'error') throw new Error(parsed.error || '材料分析失败')
  return {
    path: rel,
    cache: findMaterialCache(vaultRoot, rel),
    ...parsed,
  }
}

/** 把多模态模型/子代理整理出的 Markdown 写入 temp 缓存，供后续摄入复用。 */
export function saveMaterialMarkdown(vaultRoot, materialRel, markdown, { append = false } = {}) {
  const rel = String(materialRel ?? '').replace(/\\/g, '/')
  if (!rel || rel.includes('..') || path.isAbsolute(rel)) throw new Error(`材料路径必须位于知识库内：${materialRel}`)
  const abs = path.resolve(vaultRoot, ...rel.split('/'))
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`材料不存在：${rel}`)
  const cache = writeMaterialMarkdown(vaultRoot, rel, markdown, { append })
  if (!cache) throw new Error(`写入后没有找到缓存 markdown：${rel}`)
  return cache
}
