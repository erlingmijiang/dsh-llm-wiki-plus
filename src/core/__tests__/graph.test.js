import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { GraphIndex, buildGraph } from '../graph-index.js'
import { renderGraphPage } from '../../host/graph-page.js'

test('GraphIndex：构建与遍历', () => {
  const g = new GraphIndex()
  g.addEntity({ id: 'ent_a', type: 'Library', canonical: 'A' })
  g.addEntity({ id: 'ent_b', type: 'Library', canonical: 'B' })
  g.addEntity({ id: 'ent_c', type: 'Library', canonical: 'C' })
  g.addClaim({ id: 'c1', s: 'ent_a', p: 'depends_on', o: 'ent_b', status: 'asserted' })
  g.addClaim({ id: 'c2', s: 'ent_b', p: 'depends_on', o: 'ent_c', status: 'asserted' })

  const stats = g.stats()
  assert.equal(stats.nodes, 3)
  assert.equal(stats.edges, 2)

  // 从 c 反向走：谁依赖 c
  const r = g.traverse(['ent_c'], { predicates: ['depends_on'], direction: 'in', maxHops: 2 })
  assert.ok(r.nodes.has('ent_b'))
  assert.ok(r.nodes.has('ent_a'))
  assert.equal(r.hops.get('ent_b').hop, 1)
  assert.equal(r.hops.get('ent_a').hop, 2)
})

test('GraphIndex：superseded 不进图', () => {
  const g = new GraphIndex()
  g.addEntity({ id: 'ent_a', type: 'Library', canonical: 'A' })
  g.addEntity({ id: 'ent_b', type: 'Library', canonical: 'B' })
  g.addClaim({ id: 'c1', s: 'ent_a', p: 'uses', o: 'ent_b', status: 'superseded' })
  assert.equal(g.stats().edges, 0)
})

test('buildGraph：端到端', () => {
  const entities = {
    ent_a: { id: 'ent_a', type: 'Library', canonical: 'A' },
    ent_b: { id: 'ent_b', type: 'Library', canonical: 'B' },
  }
  const claims = [
    { id: 'c1', s: 'ent_a', p: 'uses', o: 'ent_b', status: 'asserted' },
  ]
  const g = buildGraph(claims, entities)
  assert.equal(g.stats().nodes, 2)
  assert.equal(g.stats().edges, 1)
})

// 回归：v0.7.0 的 renderDetail() 清空整个 detailBody，会把知识缺口等页签一起删掉。
// 这里直接执行页面内联脚本，而不是只检查静态 HTML 中是否写了按钮。
test('图谱页：节点详情只重绘概览，知识健康页签始终保留', () => {
  const html = renderGraphPage()
  assert.match(html, /id="khtab-overview"[\s\S]*?id="detailContent"/)
  for (const label of ['概览', '知识缺口', '断言冲突', '一词多义']) assert.ok(html.includes(label), label)

  let script = html.match(/<script>([\s\S]*?)<\/script>/)?.[1]
  assert.ok(script)
  assert.doesNotThrow(() => new Function(script), '图谱内联脚本必须通过语法检查')
  const bootLine = "document.addEventListener('DOMContentLoaded', boot);"
  assert.ok(script.includes(bootLine))
  script = script.replace(bootLine, 'globalThis.__graphTest = { renderDetail, els, state };')

  class FakeElement {
    constructor(tagName = 'div') {
      this.tagName = tagName
      this.children = []
      this.style = {}
      this.dataset = {}
      this.textContent = ''
      this._innerHTML = ''
    }
    set innerHTML(value) {
      this._innerHTML = String(value)
      if (value === '') this.children = []
    }
    get innerHTML() { return this._innerHTML }
    appendChild(child) { this.children.push(child); child.parentNode = this; return child }
    addEventListener() {}
    remove() {}
  }
  const document = {
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
  }
  const context = vm.createContext({
    document,
    console,
    URLSearchParams,
    encodeURIComponent,
    fetch: () => new Promise(() => {}),
  })
  vm.runInContext(script, context)
  const page = context.__graphTest
  const shell = new FakeElement()
  shell.innerHTML = '<div id="khTabs">概览 知识缺口 断言冲突 一词多义</div><div id="khtab-gaps">研究问题台账</div>'
  const shellBefore = shell.innerHTML
  const content = new FakeElement()
  content.innerHTML = '旧节点详情'
  Object.assign(page.els, {
    detailBody: shell,
    detailContent: content,
    detailMeta: new FakeElement(),
    detailTitle: new FakeElement(),
  })
  page.state.data = {
    nodes: [{ id: 'ent_a', canonical: '实体 A', type: 'Concept', degree: 0 }],
    edges: [],
    stats: { totalNodes: 1, edges: 0 },
  }

  function visibleText(el) {
    return [el.textContent, el._innerHTML, ...(el.children || []).map(visibleText)].join(' ')
  }

  page.renderDetail(null) // 首次 graph-data 加载完成 / Esc 取消选中
  assert.equal(shell.innerHTML, shellBefore, '首次加载不得删除知识健康页签')
  assert.match(visibleText(content), /1 个实体 · 0 条关系/)

  page.renderDetail(page.state.data.nodes[0]) // 点击节点
  assert.equal(shell.innerHTML, shellBefore, '节点详情不得删除知识健康页签')
  assert.match(visibleText(content), /相关节点/)

  page.renderDetail(null) // 再次刷新或取消选中
  assert.equal(shell.innerHTML, shellBefore, '重复重绘仍须保留知识健康页签')
})
