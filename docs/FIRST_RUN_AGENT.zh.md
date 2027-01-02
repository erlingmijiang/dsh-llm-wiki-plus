# 首次使用 Agent 预设（已注册，可按需选择）

> 目标：新工作区第一次打开时，由 Agent 主动完成「认识这个库 → 初始化目录 → 介绍功能 → 协助设置本体/目录规则」，而不是让用户先读一篇长文档。  
> **已加入 `cordis.patch.yml`，注册为可选预设 `llm-wiki-steward`（界面名「LLM Wiki 管家」，order 94）。它只在新会话被手动选择时生效，不会自动创建/启动会话；也不会触碰 dsh-master 的总管预设。**

## 库 = 工作区

早期实现把「库目录」做成插件级全局单值（`config.json` 的 `activeVault`），与会话 cwd 解耦：Agent 在 A 工作区说话，工具却读写 B 库。现在的规则：

1. 工具调用一律用**会话工作区**（`agent.session.header.cwd`）当库根，经 `AsyncLocalStorage` 带进 `requireVault`；优先级 `fixedVault` > 工作区 > `activeVault` > `DSH_LLM_WIKI_VAULT`。
2. 工作区还不是库（无 `.wiki/`、无 `notes/`）时，工具明确拒绝（`VAULT_NOT_READY`），提示去「知识库设定」初始化本工作区，**不静默落到别的库**。
3. 面板里的「固定到当前库」是唯一能全局覆盖工作区绑定的入口；取消固定即回到跟随工作区。
4. 管家开场时会自动把 `activeVault` 对齐到会话工作区（无会话上下文的工作台/HTTP 才能看到同一个库），并换掉 notes watcher 的根。

## 触发方式

预设本身是一个 `@deepseek-ai/dsh-agent-preset` 插件行。宿主在两个点唤醒第一轮：

1. `agent/created`：新建会话时已选好「LLM Wiki 管家」；预设服务晚就绪时短轮询最多 10 × 250ms 补触发。
2. `session/event` 的 `agent-preset/selected`：在**已有会话里**切到管家 —— 早期版本只认 `startup`，这一步会静默不触发，是「没开场白」的直接原因。

两条路径都按会话 id 去重；会话里已经出现过 `user/message` 就不再自我介绍（切预设只补库对齐，不插话）。不要在插件加载时无提示地抢占当前会话。

## 开场协议

1. 只认会话工作区这一个目录；读取 `.wiki/profile.json`、`.wiki/ontology.yaml`、`.wiki/notes-policy.yaml`、`notes/` 是否存在；只读，不写入。
2. 若没有 Profile：先用 3 个问题确认学科/用途/材料类型（领域 / 用途 / 材料类型），生成 Profile 草案，等用户确认后再写入。
3. 若已有 Profile，或旧版库没有 `profile.json` 但已有本体/分类策略/摄入记录（只读合成「沿用旧版配置」的 Profile）：用一句话说明当前库的领域、类数量、断言数、待同步数，不要重复初始化，也不要求用户重新走初始化向导。
4. 给出三个下一步按钮式选项：`先摄入一篇材料`、`检查目录规则`、`打开使用百科`。
5. 任何本体/既有断言变更仍走「警告 → 差异 → 手敲确认句」；首次引导不能绕过人工闸门。

## Agent 直接接管摄入与子代理分派（v0.1.19）

- 摄入、PDF/.scroll.html 直读与队列操作只走 `wiki_*` 工具：不要在 terminal 里查 Studio token / curl 网页接口，也不要另写独立后台 runner。
- 批量摄入用 `wiki_ingest_batch`：先 `dryRun:true` 看清单；纯文本/笔记/**PDF 与 `.scroll.html` 直接入持久队列**并立即返回 `jobId`；PDF 读取原文件文本层/低文本页页面图并记 PDF 页码（`p.N`）；`.scroll.html` 直接读取自包含数据包内 `manifest/article.md`，不做 Markdown 转码；其它复杂格式返回 `workerTasks`，由 worker 按格式灵活读取原文件、优先保证信息完整性（不强制转 Markdown），必要时才写 `notes/` 正式笔记后再入队；不再使用 temp 缓存 Markdown，也没有本地自动转码。
- 用 `wiki_jobs action=wait` / `get` 跟进进度；`summary.groups` 每 10 个一组汇总，适合逐组汇报。
- 文件很多时用预设内置的 `subagent` / `subagent_fork` 与 Agent Teams：纯文本/PDF/.scroll.html 批次可直接入队；其它复杂格式按 `workerTasks` 分给子代理按格式灵活读取原文件，优先保留信息完整性（不强制转 Markdown）；共享任务写 `team_task_*`，最后由管家汇总各组结果与失败项。

## Leader / Worker 与多模态材料链（v0.1.20）

- 管家是 leader：先 `dryRun` 盘点与规划，写验收标准，用 `team_task_*` 建共享任务与依赖；再派 `subagent` / Agent Teams（worker）执行；管家负责核对 `wiki_jobs` 计数、验收结果、排查失败项并 retry/resume 或重派。单文件/轻量任务由管家直接做。
- **worker 执行模型**：不再创建只监控队列的 worker。PDF 与 .scroll.html 由摄入流水线直接读取原文件/自包含数据包，不需要 worker 读图或写缓存；worker 只对其它复杂格式负责：用文件/图像工具按格式灵活读取原始材料，优先保证信息完整性，不强制转 Markdown，必要时才写 `notes/` 下的正式笔记，再 `wiki_ingest_batch` 入队，`wiki_jobs wait/get` 验证并汇报完成数/失败数/异常/证据/jobId；不重复规划、不无限再分派。
- worker 优先使用支持图像输入且与摄入队列不同 provider/model 的模型；只有一个通道时只设一个执行 worker，leader 低频 `wiki_jobs wait` 跟踪，不增设监控 worker；同供应商并发默认 1（`settings.maxProviderConcurrency`），不同供应商可并行。
- 目录规则（Studio【笔记与分类】）作用于整个 `notes/` 并递归子目录：`*`/`?`/`**`；不含 `/` 的规则匹配顶层目录名或任意目录下同名文件（如 `*.json`、`*.py` 忽略），含 `/` 的规则匹配相对 notes/ 路径（如 `**/*.json`、`docs/**`）；同一路径后写规则优先；类别可手动输入自定义名称。
- 摄入候选、批量规划、笔记索引与 Agent 系统提示均同步遵循递归排除规则与自定义类别。

## 预设骨架（已注册）

```yaml
- insert:
    - id: llm-wiki-steward-preset
      name: '@deepseek-ai/dsh-agent-preset'
      config:
        id: llm-wiki-steward
        name: LLM Wiki 管家
        description: 首次进入工作区时介绍并初始化 LLM Wiki；不直接改本体或断言。
        order: 94
        plugins:
          - id: persona
            name: '@deepseek-ai/dsh-persona'
            config:
              prefix: 你是 LLM Wiki 管家。先读库状态，再给下一步；不绕过人工确认。
          - id: agent-instructions
            name: '@deepseek-ai/dsh-agent-instructions'
          - id: time-context
            name: '@deepseek-ai/dsh-time-context'
          - id: tool-fs
            name: '@deepseek-ai/dsh-tool-fs'
          - id: tool-fs-search
            name: '@deepseek-ai/dsh-tool-fs-search'
          - id: tool-todo
            name: '@deepseek-ai/dsh-tool-todo'
```

## 启用前必须补的检查

- 预设已随 bundle 注册；用户在新会话里选择「LLM Wiki 管家」即可。
- 首次触发只在「无 `.wiki/profile.json` 且没有旧版本体/分类策略/摄入记录」时要求初始化；已有 Profile 与旧版已有库都不重复打扰。
- 开场消息必须可关闭；用户选择「跳过」后写一个本地标记，不再自动弹出。
- 所有写入都复用现有 Host API，不在预设提示词里直接写文件。
