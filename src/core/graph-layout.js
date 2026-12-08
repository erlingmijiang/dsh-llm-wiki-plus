// 轻量图谱布局：力导向布局的简化版（圆形布局 + 按类型分簇）。
// 不引 sigma.js / d3，纯 SVG，适合 M2 的 50 节点规模。

export function layoutGraph(nodes, edges, { width = 800, height = 600 } = {}) {
  if (!nodes.length) return { nodes: [], edges: [] }

  // 按类型分簇
  const types = [...new Set(nodes.map((n) => n.type ?? 'unknown'))]
  const typeAngle = new Map(types.map((t, i) => [t, (i / types.length) * Math.PI * 2]))

  const cx = width / 2
  const cy = height / 2
  const radius = Math.min(width, height) * 0.35

  const positioned = nodes.map((n, i) => {
    const t = n.type ?? 'unknown'
    const baseAngle = typeAngle.get(t) ?? 0
    // 同类型节点沿圆弧分布
    const sameType = nodes.filter((x) => (x.type ?? 'unknown') === t)
    const idx = sameType.indexOf(n)
    const angle = baseAngle + (idx / Math.max(sameType.length, 1)) * (Math.PI / 3) - Math.PI / 6
    const r = radius * (0.7 + 0.3 * (idx % 3) / 2)
    return {
      ...n,
      x: cx + Math.cos(angle) * r,
      y: cy + Math.sin(angle) * r,
      radius: 6 + Math.min((n.degree ?? 1) * 2, 10),
    }
  })

  const nodeMap = new Map(positioned.map((n) => [n.id, n]))
  const positionedEdges = edges
    .filter((e) => nodeMap.has(e.s) && nodeMap.has(e.o))
    .map((e) => ({
      ...e,
      source: nodeMap.get(e.s),
      target: nodeMap.get(e.o),
    }))

  return { nodes: positioned, edges: positionedEdges }
}

/** 生成 SVG 字符串（可下载）。 */
export function toSVG(layout, { width = 800, height = 600, title = '知识图谱' } = {}) {
  const lines = []
  lines.push(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}">`)
  lines.push(`<rect width="${width}" height="${height}" fill="#fafafa"/>`)
  lines.push(`<text x="${width / 2}" y="30" text-anchor="middle" font-size="18" font-weight="600" fill="#333">${escapeXml(title)}</text>`)

  // 边
  for (const e of layout.edges) {
    lines.push(`<line x1="${e.source.x}" y1="${e.source.y}" x2="${e.target.x}" y2="${e.target.y}" stroke="#ccc" stroke-width="1.5" marker-end="url(#arrow)"/>`)
    const mx = (e.source.x + e.target.x) / 2
    const my = (e.source.y + e.target.y) / 2
    lines.push(`<text x="${mx}" y="${my}" text-anchor="middle" font-size="10" fill="#888">${escapeXml(e.p)}</text>`)
  }

  // 节点
  for (const n of layout.nodes) {
    const color = typeColor(n.type)
    lines.push(`<circle cx="${n.x}" cy="${n.y}" r="${n.radius}" fill="${color}" stroke="#fff" stroke-width="2"/>`)
    lines.push(`<text x="${n.x}" y="${n.y + n.radius + 14}" text-anchor="middle" font-size="11" fill="#333">${escapeXml(n.canonical ?? n.id)}</text>`)
  }

  // 箭头定义
  lines.push(`<defs><marker id="arrow" markerWidth="10" markerHeight="10" refX="9" refY="3" orient="auto" markerUnits="strokeWidth"><path d="M0,0 L0,6 L9,3 z" fill="#ccc"/></marker></defs>`)
  lines.push('</svg>')
  return lines.join('\n')
}

function typeColor(type) {
  const colors = {
    Library: '#4a90d9',
    Concept: '#059669',
    Theory: '#7c3aed',
    Paper: '#d97706',
    Artifact: '#6b7280',
    Model: '#dc2626',
    Organization: '#0891b2',
  }
  return colors[type] ?? '#888'
}

function escapeXml(s) {
  return String(s ?? '').replace(/[<>&'"]/g, (c) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;',
  }[c]))
}
