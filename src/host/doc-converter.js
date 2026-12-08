// 插件内部的文档转换子智能体：Python 抽取文本 → 工具循环分段阅读 → 写回 sources/。
// 不依赖 DSH agents/subagents，也不建立 DSH 会话；图片（无 Host 侧视觉通道）仍走人工/Agent 路径。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'

import { runToolAgent } from './mini-agent.js'

const SUPPORTED = ['.pdf', '.pptx', '.docx', '.epub']
const SCRIPT = path.join(import.meta.dirname, '..', '..', 'scripts', 'doc_extract.py')
const READ_LIMIT = 12000
const OUTLINE_PREVIEW = 140
const OUTLINE_UNITS = 200

export function isConvertibleDocument(relPath) {
  return SUPPORTED.includes(path.extname(String(relPath ?? '')).toLowerCase())
}

function sha256File(abs) {
  const hash = createHash('sha256')
  hash.update(fs.readFileSync(abs))
  return hash.digest('hex')
}

function run(cmd, args, { timeoutMs = 120000, cwd } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, windowsHide: true })
    let stdout = ''
    let stderr = ''
    const timer = setTimeout(() => { try { child.kill() } catch { /* 已退出 */ } reject(new Error(`命令超时：${cmd}`)) }, timeoutMs)
    child.stdout.on('data', (d) => { stdout += d })
    child.stderr.on('data', (d) => { stderr += d })
    child.on('error', (error) => { clearTimeout(timer); reject(error) })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (code === 0) resolve({ stdout, stderr })
      else reject(new Error(stderr.trim() || `命令退出码 ${code}`))
    })
  })
}

/** 找到能 import pypdf/pptx/docx 的 Python；找不到返回 null。 */
let pythonCache
export async function findPython() {
  if (pythonCache !== undefined) return pythonCache
  const home = process.env.DSH_HOME || (process.env.HOME ? `${process.env.HOME}/.dsh` : null) || `${os.homedir()}/.dsh`
  const candidates = [
    process.env.DSH_WIKI_PYTHON,
    path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'python.exe'),
    path.join(home, 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'python', 'bin', 'python3'),
    'python',
    'python3',
  ].filter(Boolean)
  for (const candidate of candidates) {
    try {
      await run(candidate, ['-c', 'import pypdf, pptx, docx'], { timeoutMs: 15000 })
      pythonCache = candidate
      return candidate
    } catch { /* 试下一个 */ }
  }
  pythonCache = null
  return null
}

export async function extractDocumentText({ vaultRoot, inputAbs, timeoutMs = 180000 }) {
  const stat = fs.statSync(inputAbs)
  if (!stat.isFile()) throw new Error('不是文件')
  const hash = sha256File(inputAbs)
  const cacheDir = path.join(vaultRoot, '.wiki', 'convert')
  fs.mkdirSync(cacheDir, { recursive: true })
  const cacheFile = path.join(cacheDir, `${hash}.json`)
  if (fs.existsSync(cacheFile)) {
    try {
      const cached = JSON.parse(fs.readFileSync(cacheFile, 'utf8'))
      if (cached?.ok && Array.isArray(cached.units)) return { ...cached, hash, cached: true }
    } catch { /* 缓存坏了就重抽 */ }
  }
  const python = await findPython()
  if (!python) throw new Error('找不到可用的 Python（需要 pypdf / python-pptx / python-docx）')
  const outFile = path.join(cacheDir, `${hash}.tmp.json`)
  await run(python, [SCRIPT, inputAbs, outFile], { timeoutMs })
  let parsed
  try { parsed = JSON.parse(fs.readFileSync(outFile, 'utf8')) } catch (error) { throw new Error(`抽取结果无法解析：${error.message}`) }
  fs.rmSync(outFile, { force: true })
  if (!parsed?.ok) throw new Error(parsed?.error || '文档抽取失败')
  fs.writeFileSync(cacheFile, JSON.stringify(parsed), 'utf8')
  return { ...parsed, hash, cached: false }
}

export function buildConversionTools({ vaultRoot, inputRel, extraction }) {
  const units = extraction.units ?? []
  const state = { output: null }
  const tools = [
    {
      name: 'doc_outline',
      description: '查看文档结构：类型、单元数（PDF 页 / PPTX 幻灯片 / DOCX 段落 / EPUB 章节）与前若干个单元预览。先调用它。',
      parameters: { type: 'object', properties: {} },
    },
    {
      name: 'doc_read',
      description: `读取指定单元范围（1-based，含首尾）的正文，单次最多约 ${READ_LIMIT} 字；长文档必须分批读，不要一次读完。`,
      parameters: {
        type: 'object',
        properties: {
          start: { type: 'number', description: '起始单元（1-based）' },
          end: { type: 'number', description: '结束单元（含）' },
        },
        required: ['start', 'end'],
      },
    },
    {
      name: 'write_markdown',
      description: '写入最终转换结果（只能用于正式输出，不要拿它做测试）。默认覆盖；正文超长时可先 write 再 append 分段，追加时不要重复已有内容。',
      parameters: {
        type: 'object',
        properties: {
          markdown: { type: 'string', description: 'Markdown 正文（不要带 frontmatter）' },
          mode: { type: 'string', enum: ['write', 'append'], description: 'write=覆盖（默认）；append=追加到已写文件末尾' },
        },
        required: ['markdown'],
      },
    },
  ]
  const handlers = {
    doc_outline() {
      return {
        type: extraction.type,
        unitCount: units.length,
        cached: Boolean(extraction.cached),
        units: units.slice(0, OUTLINE_UNITS).map((text, index) => ({
          index: index + 1,
          preview: String(text ?? '').replace(/\s+/g, ' ').slice(0, OUTLINE_PREVIEW),
        })),
      }
    },
    doc_read(args) {
      const start = Math.max(1, Math.min(units.length, Math.floor(Number(args?.start) || 1)))
      const end = Math.max(start, Math.min(units.length, Math.floor(Number(args?.end) || start)))
      const parts = []
      let total = 0
      let used = 0
      for (let index = start; index <= end; index++) {
        const text = String(units[index - 1] ?? '')
        const block = `\n\n--- 单元 ${index} ---\n\n${text}`
        if (total + block.length > READ_LIMIT && used > 0) break
        parts.push(block)
        total += block.length
        used++
      }
      return {
        start,
        end: start + used - 1,
        requestedEnd: end,
        truncated: start + used - 1 < end,
        text: parts.join('').slice(0, READ_LIMIT),
      }
    },
    write_markdown(args) {
      const markdown = String(args?.markdown ?? '').trim()
      if (!markdown) throw new Error('markdown 不能为空')
      const base = path.basename(inputRel).replace(/\.[^.]+$/, '')
      const rel = `sources/${extraction.hash}/${base}.md`
      const abs = path.join(vaultRoot, ...rel.split('/'))
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      const header = [
        '---',
        `title: ${base}`,
        'source: converted',
        `converted_from: ${inputRel}`,
        'converter: plugin-mini-agent',
        `converted_at: ${new Date().toISOString()}`,
        'untrusted: true',
        '---',
        '',
      ].join('\n')
      const append = args?.mode === 'append' && fs.existsSync(abs)
      const text = append ? fs.readFileSync(abs, 'utf8') + '\n' + markdown : `${header}${markdown}`
      fs.writeFileSync(abs, `${text}\n`, 'utf8')
      state.output = { relativePath: rel, absolutePath: abs, bytes: Buffer.byteLength(text), mode: append ? 'append' : 'write' }
      return { ...state.output, saved: true }
    },
  }
  return { tools, handlers, state }
}

export function buildConversionPrompt({ inputRel, extraction }) {
  const system = [
    '你是知识库的文档转换助手，运行在一个插件内的小型工具循环里。',
    '只做格式转换：把文档转成适合摄入的 Markdown，不写断言、不启动摄入、不评价内容。',
    '长文档必须分批读取（doc_read 每次 3–6 个单元，最多约 12000 字），禁止一次读完。',
    '保留原文的标题层级、定义、结论、关键数据与表格；不可辨认处写「[未能读取]」，不要补全原文没有的内容。',
    '图片如需引用，用 Obsidian wikilink 指向库内原图（如 ![[notes/.../x.png]]），不要编造路径。',
    '读完全部单元后再写：先调用 write_markdown 写正文；内容太长时再用 mode=append 追加剩余部分。',
    'write_markdown 只能用于正式输出，禁止拿它做测试写入；不要重复写完全相同的内容。',
    '最后只回一行：文件绝对路径（用反引号包裹，不要 markdown 链接）。',
  ].join('\n')
  const user = [
    `文件（相对知识库）：${inputRel}`,
    `类型：${extraction.type}；单元数：${(extraction.units ?? []).length}`,
    '',
    '流程：先 doc_outline 了解结构 → 分批 doc_read（每次 3–6 个单元）→ 读完整理成 Markdown → write_markdown。',
    '不要输出 frontmatter（写入时会自动加）。',
  ].join('\n')
  return { system, messages: [{ role: 'user', content: [{ type: 'text', text: user }] }] }
}

/** 跑一次完整转换；返回写入路径与循环统计。 */
export async function runDocumentConversion(ctx, { vaultRoot, inputRel, provider, model, onEvent, signal, maxSteps = 40 }) {
  const rel = String(inputRel ?? '').replace(/\\/g, '/')
  const abs = path.join(vaultRoot, ...rel.split('/'))
  if (!fs.existsSync(abs)) throw new Error(`文件不存在：${rel}`)
  if (!isConvertibleDocument(rel)) throw new Error(`暂不支持自动转换该类型：${path.extname(rel) || '无扩展名'}`)
  const extraction = await extractDocumentText({ vaultRoot, inputAbs: abs })
  const { tools, handlers, state } = buildConversionTools({ vaultRoot, inputRel: rel, extraction })
  const { system, messages } = buildConversionPrompt({ inputRel: rel, extraction })
  const unitCount = (extraction.units ?? []).length
  const effectiveMaxSteps = Math.max(maxSteps, Math.min(80, unitCount * 2 + 12))
  let loop = null
  try {
    loop = await runToolAgent(ctx, {
      provider,
      model,
      system,
      messages,
      tools,
      handlers,
      maxSteps: effectiveMaxSteps,
      maxTokens: 8000,
      signal,
      purpose: 'wiki-doc-convert',
      onEvent,
    })
  } catch (error) {
    if (state.output) {
      throw new Error(`${error.message}；已写入部分内容（${state.output.relativePath}），请重试覆盖`)
    }
    throw error
  }
  if (!state.output) throw new Error('模型没有调用 write_markdown，转换未产出文件')
  const body = fs.readFileSync(state.output.absolutePath, 'utf8')
  if (unitCount > 5 && body.length < 300) {
    throw new Error(`转换结果过短（${body.length} 字节），疑似测试写入；请重试覆盖`)
  }
  return { ok: true, ...state.output, steps: loop.steps, text: loop.text, toolCalls: loop.toolCalls }
}
