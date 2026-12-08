// 图谱独立页面：由 Host 路由 /__dsh-llm-wiki/graph 直接返回，内容放在同目录的
// graph-page.html 里，每次请求现读磁盘——改完 HTML 不用重启 DSH 就生效。
import fs from 'node:fs'

const PAGE_URL = new URL('./graph-page.html', import.meta.url)

export function renderGraphPage() {
  return fs.readFileSync(PAGE_URL, 'utf8')
}
