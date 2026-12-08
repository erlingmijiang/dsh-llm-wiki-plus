// 实体页路径的唯一实现：渲染与体检都用它，避免两处规则漂移。
import { slugify } from './render.js'

export function pagePathForEntity(entity) {
  const t = String(entity?.type || '').toLowerCase()
  const dir = t === 'concept' || t === 'theory' ? 'concepts' : 'entities'
  return `wiki/${dir}/${slugify(entity?.canonical ?? entity?.id ?? '')}.md`
}
