// 确定性 Markdown 文档树：标题层级、非重叠段落与全局字符区间。
// 只读取文本并计算派生物；段落 hash 用于增量同步，坐标始终指向当前原文。

import { contentHash, sourceIdentity } from './content-hash.js'

export const DOCUMENT_TREE_SCHEMA = 1

function lineIndex(text) {
  const lines = []
  let start = 0
  let inFence = false
  let fenceMarker = null
  while (start <= text.length) {
    const nl = text.indexOf('\n', start)
    const end = nl < 0 ? text.length : nl + 1
    const raw = text.slice(start, nl < 0 ? text.length : nl)
    const fence = /^\s*(`{3,}|~{3,})/.exec(raw)
    if (fence) {
      const marker = fence[1][0]
      if (!inFence) { inFence = true; fenceMarker = marker }
      else if (marker === fenceMarker) { inFence = false; fenceMarker = null }
    }
    const heading = inFence ? null : /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(raw)
    lines.push({ start, end, raw, heading })
    if (nl < 0) break
    start = nl + 1
  }
  return lines
}

function cleanTitle(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

/**
 * 生成扁平、非重叠的抽取段。父标题的直接正文与子标题分开，避免重复抽取。
 * segment.start/end 含本段标题（若有），hash 对同一切片计算；fullEnd 是标题子树末尾。
 */
export function buildDocumentTree(input) {
  const text = String(input ?? '')
  const lines = lineIndex(text)
  const headings = []
  for (const line of lines) {
    if (!line.heading) continue
    headings.push({
      level: line.heading[1].length,
      title: cleanTitle(line.heading[2]),
      start: line.start,
      headingEnd: line.end,
    })
  }

  const segments = []
  if (!headings.length || headings[0].start > 0) {
    const end = headings[0]?.start ?? text.length
    if (end > 0) segments.push({ title: '', level: 0, path: [], start: 0, headingEnd: 0, end, fullEnd: end })
  }

  const stack = []
  headings.forEach((heading, index) => {
    while (stack.length && stack[stack.length - 1].level >= heading.level) stack.pop()
    const path = [...stack.map((item) => item.title), heading.title]
    stack.push(heading)
    const end = headings[index + 1]?.start ?? text.length
    let fullEnd = text.length
    for (let i = index + 1; i < headings.length; i++) {
      if (headings[i].level <= heading.level) { fullEnd = headings[i].start; break }
    }
    segments.push({ ...heading, path, start: heading.start, end, fullEnd })
  })

  const occurrences = new Map()
  segments.forEach((segment, index) => {
    const base = segment.path.length ? segment.path.join(' / ') : '(preamble)'
    const occurrence = (occurrences.get(base) ?? 0) + 1
    occurrences.set(base, occurrence)
    segment.index = index
    segment.id = `sec_${String(index).padStart(4, '0')}`
    segment.key = occurrence === 1 ? base : `${base} #${occurrence}`
    segment.hash = `sha256:${contentHash(text.slice(segment.start, segment.end))}`
    segment.length = segment.end - segment.start
  })

  const identity = sourceIdentity(text)
  return {
    schema: DOCUMENT_TREE_SCHEMA,
    sourceHash: `sha256:${identity.hash}`,
    rawLength: text.length,
    normalizedLength: identity.length,
    segments,
  }
}

/** 新旧树按标题路径对账；同 hash 即未变，新增/删除/变化均显式列出。 */
export function diffDocumentTrees(previous, next) {
  const before = new Map((previous?.segments ?? []).map((segment) => [segment.key, segment]))
  const after = new Map((next?.segments ?? []).map((segment) => [segment.key, segment]))
  const added = []
  const removed = []
  const changed = []
  const unchanged = []
  for (const [key, segment] of after) {
    const old = before.get(key)
    if (!old) added.push(segment)
    else if (old.hash !== segment.hash) changed.push({ before: old, after: segment })
    else unchanged.push({ before: old, after: segment })
  }
  for (const [key, segment] of before) if (!after.has(key)) removed.push(segment)
  return { added, removed, changed, unchanged }
}

/** 找包含某个全局字符位置的段；边界空白归前一段，末尾归最后一段。 */
export function segmentAtOffset(tree, offset) {
  const segments = tree?.segments ?? []
  if (!segments.length || !Number.isInteger(offset)) return null
  return segments.find((segment) => offset >= segment.start && offset < segment.end)
    ?? (offset === (tree.rawLength ?? 0) ? segments[segments.length - 1] : null)
}

/** 提供大纲遍用的全文标题地图，保留旧 sectionMap 的字符串输出形态。 */
export function sectionMapFromTree(tree, limit = 60) {
  return (tree?.segments ?? [])
    .filter((segment) => segment.level > 0)
    .slice(0, limit)
    .map((segment) => `${'#'.repeat(segment.level)} ${segment.title.slice(0, 80)} (chars ${segment.start}-${segment.end})`)
}
