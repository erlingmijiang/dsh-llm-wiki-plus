// DSH 0.3+ 的 WebServer 路由默认需要 DSH 登录身份。Studio 由外部浏览器打开，
// 没有 DSH Cookie，只能用插件自己的随机 token 作为准入凭据。

/** 从请求 URL（query）或 x-wiki-studio-token 头校验插件 token。 */
export function hasStudioToken(request, expectedToken) {
  if (typeof expectedToken !== 'string' || !expectedToken) return false
  try {
    const rawUrl = request?.url
    const url = rawUrl && typeof rawUrl === 'object' && typeof rawUrl.searchParams?.get === 'function'
      ? rawUrl
      : new URL(String(rawUrl ?? '/'), 'http://127.0.0.1')
    if (url.searchParams.get('token') === expectedToken) return true
    const headers = request?.headers
    const headerToken = typeof headers?.get === 'function'
      ? headers.get('x-wiki-studio-token')
      : headers?.['x-wiki-studio-token']
    return headerToken === expectedToken
  } catch {
    return false
  }
}

/** api-v1 的准入选择器：合法插件 token 显式匿名，否则交回 DSH 认证。 */
export function studioTokenAuth(request, expectedToken) {
  return hasStudioToken(request, expectedToken) ? 'anonymous' : 'required'
}
