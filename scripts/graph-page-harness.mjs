// 图谱页面本地校验台：起一个最小 HTTP 服务，用假数据渲染 src/host/graph-page.js，
// 便于在浏览器里验证滚轮缩放、拖拽平移、节点点击等交互（不依赖真实 vault）。
// 用法：node scripts/graph-page-harness.mjs [port]
import http from 'node:http'
import { renderGraphPage } from '../src/host/graph-page.js'

const port = Number(process.argv[2] ?? 59390)

function demoData() {
  const nodes = []
  const edges = []
  const types = ['Library', 'Paper', 'Concept', 'Tool', 'Model']
  for (let i = 0; i < 30; i++) {
    nodes.push({
      id: 'ent_' + i,
      canonical: '实体样本 ' + (i + 1),
      type: types[i % types.length],
      degree: (i % 5) + 1,
      x: Math.cos((i / 30) * Math.PI * 2) * 300,
      y: Math.sin((i / 30) * Math.PI * 2) * 300,
      radius: 8,
    })
  }
  const preds = ['uses', 'depends_on', 'cites', 'implements', 'extends']
  for (let i = 0; i < 30; i++) {
    edges.push({
      s: 'ent_' + i,
      o: 'ent_' + ((i * 7 + 3) % 30),
      p: preds[i % preds.length],
      claim: 'clm_demo_' + i,
    })
  }
  return {
    vault: '<harness> 假数据',
    nodes,
    edges,
    stats: { nodes: 30, edges: 30, predicates: {}, shownNodes: 30, totalNodes: 30, capped: false },
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1')
  if (url.pathname === '/__dsh-llm-wiki/graph') {
    res.statusCode = 200
    res.setHeader('content-type', 'text/html; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(renderGraphPage())
    return
  }
  if (url.pathname === '/__dsh-llm-wiki/graph-data') {
    res.statusCode = 200
    res.setHeader('content-type', 'application/json; charset=utf-8')
    res.setHeader('cache-control', 'no-store')
    res.end(JSON.stringify({ ok: true, result: demoData() }))
    return
  }
  res.statusCode = 404
  res.end('not found')
})

server.listen(port, '127.0.0.1', () => {
  console.log('graph harness on http://127.0.0.1:' + port + '/__dsh-llm-wiki/graph')
})
