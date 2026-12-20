// 摄入模型解析（v0.1.26）：纯函数，便于单测。
// 优先级：显式单次传参 > 会话实时模型 > 设置备用（settings.ingestModel）> null（=DSH 默认）。
// 「默认跟随会话」由宿主侧 sessionModelOf() 提供会话实时选择；本模块只做优先级裁决。
export function resolveIngestModel(explicit, session, fallback) {
  for (const cand of [explicit, session, fallback]) {
    if (cand && typeof cand.provider === 'string' && cand.provider.trim()
      && typeof cand.model === 'string' && cand.model.trim()) {
      return { provider: cand.provider.trim(), model: cand.model.trim() }
    }
  }
  return null
}
