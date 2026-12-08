# LangExtract 对本插件的价值与接入边界

> 结论：**有帮助，但不替换现有摄入框架，也不把 Python 变成默认依赖。** 采用「Node 负责 DSH 模型调用与知识闸门；LangExtract 仅作为可选的解析/引文对齐 worker；Node 内置对齐始终可回退」的有限接入方式。

## 1. 调研对象与许可证

- 参考目录：`参考项目/langextract-main/`，只读静态阅读，未执行其中代码。
- 包：LangExtract 1.7.2，要求 Python ≥3.10，Apache-2.0。
- 隔离探针使用官方 PyPI wheel，不从参考目录安装，不读取/复制 DSH 凭据，不调用 LLM。

## 2. 真正值得借鉴的能力

| 能力 | 对本插件的价值 | 取舍 |
|---|---|---|
| 抽取结果映射回原文字符区间 | 直接补强证据定位、复验与人机核对 | 已纳入 P1.5 |
| 精确 / 模糊 / 无法对齐分级 | 防止模型编造或错位的“证据”冒充事实 | 必须保留状态，不能只返回坐标 |
| 长文 chunk 的全局偏移 | 多段摄入与后续增量同步共用坐标系 | 与确定性文档树结合 |
| few-shot 示例自身的对齐校验 | 将来若开放自定义抽取示例，可提前发现坏示例 | 当前没有这类配置，不提前扩 API |
| 多遍抽取 | 可能提高召回，但成本成倍增加 | 不默认采用，须有独立对照 |
| 交互式 HTML 可视化 | 可辅助审核 | 已有 Studio/图谱，不重复造一套 |
| provider/批处理生态 | 与 DSH 模型路由重叠 | 不接入，不复制密钥 |

## 3. 实测环境与成本

隔离 venv 实测：

- Python 3.12.0；LangExtract 1.7.2 从 PyPI 安装成功，`pip check` 无依赖冲突。
- 完整环境约 **205.23 MiB、59 个发行版（含 pip）**；LangExtract 自身约 0.93 MiB。
- 直接依赖包含 numpy、pandas、google-genai、google-cloud-storage 等；这就是不能把 Python 设为插件默认依赖的原因。
- 一次 pip 访问出现 SSL EOF，重试成功；Windows/GBK 控制台打印 emoji 曾触发 UnicodeEncodeError，正式 worker 必须固定 UTF-8 stdio。

DSH 当前安装版（0.2.2-rc.5）已核实存在正式 `ctx.subprocess.spawn()` 与 `ctx.llm.stream()`。Host 应使用托管 subprocess 的生命周期、输入输出限制与终止能力，而不是绕开它自行散落裸子进程。

## 4. 中文与坐标探针

合成 Markdown 含 emoji、中文标题和列表项；用公开 `FormatHandler + Resolver` / `WordAligner` 测试，无模型调用。

- 精确词「澄光笔记」可映射回正确全文字符区间；
- 「分层渐进式抽取」对原文「分层渐进抽取」在 **UnicodeTokenizer** 下得到 fuzzy，坐标指向正确全文切片；
- 默认 RegexTokenizer 对这个连续中文样例无法完成汉字级模糊对齐；中文场景不能只使用默认分词器；
- 不存在的「量子打印机」保持无法对齐，不给坐标；
- 前缀含 🧪 时，Python 码点偏移与 JavaScript UTF-16 偏移不同：**IPC 边界必须显式转换坐标**，不能直接混用。

## 5. 为什么不做完整 Python ↔ ctx.llm 桥

完整桥接需要持久双向 JSON-RPC、流式组装、取消、重试、provider/model 同步与崩溃恢复；让 Python 内置 OpenAI/Gemini provider 直接访问模型又会复制凭据并造成配置漂移。两者维护成本都高于收益。

合理形态只有单向请求—响应：

```text
Node ctx.llm.stream → 最终模型文本
  → 源文本 / quote / chunk 范围交给可选 Python worker
  → 返回对齐状态与字符区间
  → Node 重新执行现有形状、本体与证据闸门
```

未安装 Python、未显式启用、worker 超时/失败或输出不合法时，均回退到 `evidence-alignment.js`。缓存与 Python 结果都只是派生物，绝不直接成为真相。

## 6. 对维护工作量的最终判断

- **纯 Node 文档树 + 缓存 + 引文对齐**已经是主要收益来源，覆盖大多数日常使用，不增加用户安装负担。
- 可选 LangExtract worker 适合需要更严格模糊对齐验证的场景；它增加的是可隔离的实验适配层，而不是核心维护责任。
- 不引入 LangExtract 的 provider、批处理、多遍抽取、独立可视化与双向模型桥，避免“为了借鉴一个优点而维护另一套系统”。

## 7. 可选适配器实现状态（v0.9.0）

已保留 `src/host/langextract-adapter.js` 与 `langextract-worker.py`：

- 使用 DSH 正式 `ctx.subprocess.spawn`，stdin/stdout JSON、UTF-8、15 秒默认超时、8 MiB stdout / 64 KiB stderr 上限；
- 批量按 `_chunk/_chunks` 对齐，返回 exact/fuzzy/ambiguous/failed 和全局字符区间；JS UTF-16 ↔ Python 码点双向转换有 emoji 回归测试；
- 只有设置 `DSH_LLM_WIKI_LANGEXTRACT=1` 才启用，可用 `DSH_LLM_WIKI_PYTHON` 指向自己隔离 venv 的 Python；未设置、未安装或 worker 失败时自动回退 Node；
- 适配器 8 项 fake-subprocess 测试、摄入主流程成功/失败回退测试均通过。

**如实限制**：本次新增 worker 文件尚未再次安装 205 MiB 依赖做端到端实测，真实 `ctx.subprocess` 生命周期也由 fake 覆盖。因此它是隔离的实验适配层，不属于默认摄入质量承诺；默认 P0/P1/P2 验收完全使用纯 Node 路径。
