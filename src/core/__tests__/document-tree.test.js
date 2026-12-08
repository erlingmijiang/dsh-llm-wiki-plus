import test from 'node:test'
import assert from 'node:assert/strict'
import { buildDocumentTree, diffDocumentTrees, segmentAtOffset, sectionMapFromTree } from '../document-tree.js'

test('文档树：标题层级、非重叠段、全局字符区间与 fenced code', () => {
  const text = '# 总览\r\n第一段\r\n## 原理\r\nBM25 原理\r\n```md\r\n# 假标题\r\n```\r\n## 优化\r\n减少重算\r\n'
  const tree = buildDocumentTree(text)
  assert.equal(tree.segments.length, 3)
  assert.deepEqual(tree.segments.map((s) => s.title), ['总览', '原理', '优化'])
  for (const segment of tree.segments) {
    assert.equal(text.slice(segment.start, segment.end).length, segment.length)
    assert.match(segment.hash, /^sha256:[0-9a-f]{64}$/)
  }
  assert.equal(segmentAtOffset(tree, text.indexOf('BM25')).title, '原理')
  assert.equal(text.includes('假标题'), true)
  assert.equal(tree.segments.some((s) => s.title === '假标题'), false)
  assert.equal(sectionMapFromTree(tree).length, 3)
  assert.equal(buildDocumentTree(text).segments.map((s) => s.key).join('|'), tree.segments.map((s) => s.key).join('|'))
})

test('文档树 diff：只报告实际变化段，支持新增/删除/同名段', () => {
  const before = buildDocumentTree('# A\n甲\n# B\n乙\n# B\n丙\n')
  const after = buildDocumentTree('# A\n甲改了\n# B\n乙\n# B\n丙\n# C\n新\n')
  const diff = diffDocumentTrees(before, after)
  assert.equal(diff.changed.length, 1)
  assert.equal(diff.changed[0].after.title, 'A')
  assert.equal(diff.unchanged.length, 2)
  assert.equal(diff.added[0].title, 'C')
  assert.equal(diff.removed.length, 0)
  const removed = diffDocumentTrees(after, before)
  assert.equal(removed.added.length, 0)
  assert.equal(removed.removed[0].title, 'C')
})
