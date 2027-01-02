// 分页源（PDF）文本与页码映射：让摄入证据落到原 PDF 页码。
// 不写任何缓存文件；页面图由宿主按需渲染成附件，与文本块一起交给抽取模型。

export function isPdfSource(sourceRel) {
  return /\.pdf$/i.test(String(sourceRel ?? '').replace(/\\/g, '/'))
}

/** Scrollcase 自包含数据包：HTML 前缀 + 尾部 ZIP（manifest.json / article.md / previews / figures）。 */
export function isScrollSource(sourceRel) {
  return /\.scroll\.html$/i.test(String(sourceRel ?? '').replace(/\\/g, '/'))
}

export function isDirectDocumentSource(sourceRel) {
  return isPdfSource(sourceRel) || isScrollSource(sourceRel)
}

/** 将各页文本拼成完整源文本，同时记录每页的字符区间。 */
export function buildPagedText(pages = []) {
  let text = ''
  const pageMap = []
  for (let i = 0; i < pages.length; i++) {
    const item = pages[i]
    const page = Number(item?.page) || i + 1
    if (i > 0) text += '\n\n'
    const start = text.length
    text += `[PDF 第 ${page} 页]`
    const body = String(item?.text ?? '').trim()
    if (body) text += `\n\n${body}`
    else text += '\n\n[本页无文本层]'
    const end = text.length
    pageMap.push({ page, start, end, hasImage: Boolean(item?.image || item?.hasImage) })
  }
  return { text, pageMap }
}

export function pageOfOffset(pageMap, offset) {
  if (!Array.isArray(pageMap) || !Number.isFinite(offset)) return null
  for (const item of pageMap) {
    if (offset >= item.start && offset < item.end) return item.page
  }
  const last = pageMap[pageMap.length - 1]
  if (last && offset >= last.end && offset <= last.end + 2) return last.page
  return null
}

/** 一条证据对应的 PDF 页码：引文已对齐时按字符位置定位，否则回退到所属块。 */
export function evidencePageNumbers(evidence, claim, chunks = [], pageMap = []) {
  const pages = new Set()
  if (evidence && Number.isFinite(evidence.char_start)) {
    const page = pageOfOffset(pageMap, evidence.char_start)
    if (page !== null) pages.add(page)
  }
  if (!pages.size) {
    const ids = Array.isArray(claim?._chunks) && claim._chunks.length
      ? claim._chunks
      : (claim?._chunk !== undefined ? [claim._chunk] : [])
    for (const id of ids) {
      const chunk = chunks.find((item) => item.index === id)
      if (Number.isFinite(chunk?.page)) pages.add(chunk.page)
    }
  }
  if (!pages.size && evidence && Number.isFinite(evidence.page)) pages.add(evidence.page)
  return [...pages].filter((page) => Number.isFinite(page)).sort((a, b) => a - b)
}
