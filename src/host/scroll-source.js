// Scrollcase 直读：.scroll.html 尾部自带 ZIP，内含 manifest.json 与 article.md。
// 直接使用包内 article.md，不把 HTML 转成 Markdown，也不写任何缓存或临时文件。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { isScrollSource } from '../core/page-source.js'
import { fileContentHash } from '../core/content-hash.js'

const SCRIPT = path.join(import.meta.dirname, '..', '..', 'scripts', 'read-scroll-source.py')

function run(cmd, args, { timeoutMs = 120000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { windowsHide: true })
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

async function probePython(candidate) {
  try {
    await run(candidate, ['-c', 'import zipfile, sys; sys.exit(0)'], { timeoutMs: 15000 })
    return true
  } catch {
    return false
  }
}

let pythonCache

async function findPython() {
  if (pythonCache !== undefined) return pythonCache
  let found = null
  for (const candidate of pythonCandidates()) {
    if (await probePython(candidate)) { found = candidate; break }
  }
  pythonCache = found
  return found
}

function assertScrollInsideVault(vaultRoot, sourceRel) {
  const rel = String(sourceRel ?? '').replace(/\\/g, '/')
  if (!rel || rel.includes('..') || path.isAbsolute(rel)) throw new Error(`材料路径必须位于知识库内：${sourceRel}`)
  if (!isScrollSource(rel)) throw new Error(`不是 .scroll.html 文件：${rel}`)
  const abs = path.resolve(vaultRoot, ...rel.split('/'))
  if (!fs.existsSync(abs) || !fs.statSync(abs).isFile()) throw new Error(`材料不存在：${rel}`)
  return { rel, abs }
}

/** 读取 Scrollcase 的 manifest/article；不写盘。 */
export async function extractScrollSource(vaultRoot, sourceRel) {
  const { rel, abs } = assertScrollInsideVault(vaultRoot, sourceRel)
  const python = await findPython()
  if (!python) throw new Error('未找到可用的 Python 环境（读取 .scroll.html 内嵌 ZIP 需要 Python 3）')
  const { stdout, stderr } = await run(python, [SCRIPT, '--file', abs], { timeoutMs: 120000 })
  const line = stdout.split(/\r?\n/).reverse().find((item) => item.startsWith('RESULT '))
  if (!line) throw new Error(`Scrollcase 读取脚本没有返回结果：${(stderr || stdout).trim().slice(-400) || '空输出'}`)
  const parsed = JSON.parse(line.slice('RESULT '.length))
  if (parsed?.status !== 'ok') throw new Error(parsed?.error || 'Scrollcase 读取失败')
  return { rel, ...parsed }
}

/** 准备一次 .scroll.html 直读摄入：直接使用包内 article.md，不做 Markdown 转码。 */
export async function prepareScrollDocument(vaultRoot, sourceRel) {
  const extracted = await extractScrollSource(vaultRoot, sourceRel)
  const text = String(extracted.article ?? '').replace(/^\uFEFF+/, '')
  if (!text.trim()) throw new Error(`Scrollcase 内 article.md 为空：${sourceRel}`)
  const { abs } = assertScrollInsideVault(vaultRoot, sourceRel)
  return {
    rel: extracted.rel,
    text,
    pageMap: null,
    identity: {
      hash: fileContentHash(abs),
      length: text.length,
      lines: text.split('\n').length,
    },
    images: [],
    mediaWarnings: [],
    metadata: {
      title: extracted.title,
      sourceUrl: extracted.sourceUrl,
      sections: extracted.sections,
      figures: extracted.figures,
      translations: extracted.translations,
      payloadEntries: extracted.payloadEntries,
    },
  }
}
