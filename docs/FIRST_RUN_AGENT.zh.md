# 首次使用 Agent 预设（已注册，可按需选择）

> 目标：新工作区第一次打开时，由 Agent 主动完成「认识这个库 → 初始化目录 → 介绍功能 → 协助设置本体/目录规则」，而不是让用户先读一篇长文档。  
> **已加入 `cordis.patch.yml`，注册为可选预设 `llm-wiki-steward`（界面名「LLM Wiki 管家」，order 94）。它只在新会话被手动选择时生效，不会自动创建/启动会话；也不会触碰 dsh-master 的总管预设。**

## 触发方式

参考 `dsh-master` 的机制：预设本身是一个 `@deepseek-ai/dsh-agent-preset` 插件行；用户在新建会话时选择「LLM Wiki 管家」，或在某个工作区第一次运行时由宿主的 workspace 生命周期投递一条开场消息。不要在插件加载时无提示地抢占当前会话。

## 开场协议

1. 读取 `.wiki/profile.json`、`.wiki/ontology.yaml`、`notes/` 是否存在；只读，不写入。
2. 若没有 Profile：用 3 个问题确认学科/用途/材料类型，生成 Profile 草案，等用户确认后再写入。
3. 若已有 Profile：用一句话说明当前库的领域、类数量、断言数、待同步数，不要重复初始化。
4. 给出三个下一步按钮式选项：`先摄入一篇材料`、`检查目录规则`、`打开使用百科`。
5. 任何本体/既有断言变更仍走「警告 → 差异 → 手敲确认句」；首次引导不能绕过人工闸门。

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
- 首次触发只在「无 `.wiki/profile.json`」时发生，已有 Profile 不重复打扰。
- 开场消息必须可关闭；用户选择「跳过」后写一个本地标记，不再自动弹出。
- 所有写入都复用现有 Host API，不在预设提示词里直接写文件。
