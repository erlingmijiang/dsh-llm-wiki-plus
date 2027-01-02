// PDF 直读：读取原 PDF 文本层，低文本页渲染成临时页面图并保存为附件。
// 不向 notes/**/temp 或任何知识库缓存写文件；临时工作目录用完即删。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { buildPagedText, isPdfSource } from '../core/page-source.js'
import { fileContentHash } from '../core/content-hash.js'

const SCRIPT = path.join(import.meta.dirname, '..', '..', 'scripts', 'read-pdf-source.py')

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

async function probePython(candidate, expression) {
  try {
    await run(candidate, ['-c', `import importlib.util as u; raise SystemExit(0 if (${expression}) else 1)`], { timeoutMs: 15000 })
    return true
  } catch {
    return false
  }
}

let pdfPythonCache

/** 找到能 import PyMuPDF（fitz）的 Python；PDF 文本层读取与页面图渲染都需要它。 */
export async function findPdfPython() {
  if (pdfPythonCache !== undefined) return pdfPythonCache
  let found = null
  for (const candidate of pythonCandidates()) {
    if (await probePython(candidate, "u.find_spec('fitz')")) { found = candidate; break }
  }
  pdfPythonCache = found
  return found
}

function assertPdfInsideVault(vaultRoot, materialRel) {
  const rel = String(materialRel ?? '').replace(/\\/g, '/')
  if (!rel || rel.includes('..') || path.isAbsolute(rel)) throw new Error(`材料路径必须位于知识库内：${materialRel}`)
  if (!isPdfSource(rel)) throw new Error(`只有 PDF 支持直读摄入：${rel}`)
  const abs = path.resolve(vaultRoot, ...rel.split('/'))
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`材料不存在：${rel}`)
  return { rel, abs }
}

/**
 * 只读提取 PDF：每页文本层 + 低文本页的临时 PNG。
 * 返回的 tmpDir 由调用方负责清理；它不在知识库内，不是持久缓存。
 */
export async function extractPdfPages(vaultRoot, materialRel, {
  maxPages = 60,
  dpi = 120,
  lowTextThreshold = 40,
  timeoutMs = 10 * 60 * 1000,
} = {}) {
  const { rel, abs } = assertPdfInsideVault(vaultRoot, materialRel)
  const python = await findPdfPython()
  if (!python) throw new Error('未找到可用的 Python 环境（需要 PyMuPDF/fitz 读取 PDF 文本层）')
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-wiki-pdf-'))
  try {
    const { stdout, stderr } = await run(python, [
      SCRIPT,
      '--file', abs,
      '--out-dir', tmpDir,
      '--max-pages', String(maxPages),
      '--dpi', String(dpi),
      '--low-text-threshold', String(lowTextThreshold),
    ], { timeoutMs })
    const line = stdout.split(/\r?\n/).reverse().find((item) => item.startsWith('RESULT '))
    if (!line) throw new Error(`PDF 读取脚本没有返回结果：${(stderr || stdout).trim().slice(-400) || '空输出'}`)
    const parsed = JSON.parse(line.slice('RESULT '.length))
    if (parsed?.status !== 'ok') throw new Error(parsed?.error || 'PDF 读取失败')
    return {
      rel,
      tmpDir,
      pages: Array.isArray(parsed.pages) ? parsed.pages : [],
      images: Array.isArray(parsed.images) ? parsed.images : [],
      pageCount: parsed.pageCount ?? 0,
      truncatedPages: parsed.truncatedPages === true,
      dpi,
      lowTextThreshold,
    }
  } catch (error) {
    fs.rmSync(tmpDir, { recursive: true, force: true })
    throw error
  }
}

/**
 * 准备一次 PDF 直读摄入：文本层 → 分页文本/pageMap；低文本页 → DSH 图片附件。
 * 不写知识库缓存；临时 PNG 在转存附件后立即删除。
 */
export async function preparePdfDocument(ctx, vaultRoot, materialRel, {
  model = null,
  maxPages = 60,
  dpi = 120,
  lowTextThreshold = 40,
} = {}) {
  const extracted = await extractPdfPages(vaultRoot, materialRel, { maxPages, dpi, lowTextThreshold })
  const warnings = []
  try {
    const pages = extracted.pages.map((page) => ({
      page: page.page,
      text: String(page.text ?? ''),
      image: Boolean(page.image),
    }))
    const { text, pageMap } = buildPagedText(pages)
    const imagePages = pages.filter((page) => page.image).map((page) => page.page)
    let imageSupported = false
    if (imagePages.length) {
      if (!model?.provider || !model?.model) {
        warnings.push('未配置摄入模型：低文本页的页面图未发送')
      } else {
        try {
          const info = await ctx.llm.resolveModelInfo(model.provider, model.model)
          const modalities = info?.inputModalities ?? []
          imageSupported = modalities.includes('image')
          if (!imageSupported) warnings.push(`当前模型不支持图像输入：${imagePages.length} 页页面图未发送`)
        } catch (error) {
          warnings.push(`无法确认模型是否支持图像（${error.message}）：页面图未发送`)
        }
      }
    }
    const images = []
    if (imageSupported) {
      let attachments = null
      try { attachments = ctx.get?.('attachments') ?? null } catch { attachments = null }
      if (!attachments) {
        warnings.push('attachments 服务不可用：页面图未发送')
      } else {
        const limits = attachments.imageLimits ?? {}
        const mediaTypes = new Set(limits.mediaTypes ?? ['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
        const maxBytes = Number(limits.maxImageBytes) || 8 * 1024 * 1024
        for (const image of extracted.images) {
          const page = pageMap.find((item) => item.page === image.page)
          if (!page) continue
          try {
            const data = fs.readFileSync(image.path)
            const mediaType = 'image/png'
            if (!mediaTypes.has(mediaType)) {
              warnings.push(`页面图格式不支持：p.${image.page}`)
              continue
            }
            if (data.length > maxBytes) {
              warnings.push(`页面图超过上限 ${Math.round(maxBytes / 1024 / 1024)}MB：p.${image.page}`)
              continue
            }
            const ref = await attachments.saveImage({ data, mediaType, name: path.basename(image.path) })
            images.push({ ref, index: page.start, page: image.page })
          } catch (error) {
            warnings.push(`页面图保存失败 p.${image.page}：${error.message}`)
          }
        }
      }
    }
    const hasText = pages.some((page) => page.text.trim().length > 0)
    if (!hasText && images.length === 0) {
      throw new Error(`PDF 无可用文本层，且没有可发送的页面图（${warnings.join('；') || '需要支持图像输入的模型与 attachments 服务'}）`)
    }
    const { abs } = assertPdfInsideVault(vaultRoot, materialRel)
    const identity = {
      hash: fileContentHash(abs),
      length: text.length,
      lines: text.split('\n').length,
    }
    return {
      rel: extracted.rel,
      text,
      pageMap,
      identity,
      images,
      mediaWarnings: warnings,
      pageCount: extracted.pageCount,
      truncatedPages: extracted.truncatedPages,
      imagePages,
    }
  } finally {
    fs.rmSync(extracted.tmpDir, { recursive: true, force: true })
  }
}
