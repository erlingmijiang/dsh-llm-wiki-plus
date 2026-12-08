// Wiki Studio：每次请求重新读取 HTML，便于与图谱页一样热调整，无构建链。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))

export function renderStudioPage() {
  return fs.readFileSync(path.join(HERE, 'studio-page.html'), 'utf8')
}
