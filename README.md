[以下内容由deepseek harness编写]

# llm-wiki-plus

## 安装

<!-- dsh-plugin-upload:install:start -->

从 npm 下载：

```bash
npm install dsh-llm-wiki-plus
```

在 DSH 中安装并启用（DSH 会通过 npm registry / pnpm 把包装进当前 profile）：

```bash
plugin_manager install_bundle target="dsh-llm-wiki-plus"
plugin_manager set_plugin target="include:dsh-llm-wiki-plus" enabled=true
```

要求 DSH `>=0.2.0`（`engines.dsh`）。

安装后如界面未刷新，重开 DSH 窗口或刷新页面。

npm 页面：<https://www.npmjs.com/package/dsh-llm-wiki-plus>

<!-- dsh-plugin-upload:install:end -->

### 可选：PDF 直读运行环境

纯文本笔记与 `sources/` 文本摄入不依赖 Python；PDF 直读需要可用的 Python 3.11+ 与 PyMuPDF（插件会优先探测 DSH 运行时里的 Python，也可用环境变量 `DSH_WIKI_PYTHON` 指定解释器）：

```bash
python -m pip install pymupdf
```

- PDF 由摄入流水线**直接读取原文件**：文本层可用时读取文本层；低文本/扫描页渲染为临时页面图并随对应块发送给抽取模型；临时图不在知识库内，用完即删。
- 证据 `src` 指向原 PDF，`loc` 写入 PDF 页码（如 `p.3`），不再生成或依赖任何 temp 缓存 Markdown。
- 插件不再提供本地自动转码引擎，也不提供 `save_markdown` / `wiki_material` 缓存工具；旧 `notes/**/temp` 缓存会被忽略。
- 缺少这些依赖时不影响文本摄入与知识库管理；只是 PDF 直读不可用。


> 通用本地知识库引擎；DSH 适配版包名 `dsh-llm-wiki-plus`。**断言即真相，本体即闸门，图谱从断言中生长。**

`llm-wiki-plus` 把 Karpathy 的 LLM Wiki 模式落成一个可配置领域的本地知识库：材料由你提供，Agent 负责编译、维护、检索与发现；知识不是聊天记录里的一次性回答，而是可追溯、可校验、可迭代的本地资产。

## 理念、挑战与改良

### 对卡帕西 LLM Wiki 理念与 nashsu 版实现的肯定

Andrej Karpathy 提出的 LLM Wiki 理念，最珍贵的地方在于换了一个看待知识管理的视角：知识不该在每次提问时重新检索、临时拼出一个答案，而应该像软件编译一样，持续从原始材料中构建出一份可读、可改、可积累的本地 Wiki。它把「每次重新推导」变成「一次编译、反复复用」，也把人类从重复整理中解放出来，把精力留给选材、判断与方向决策。这种「让知识产生复利」的思路，既朴素又非常有远见。

nashsu 的 [llm_wiki](https://github.com/nashsu/llm_wiki) 则把这套方法论认真落成了一个完整的跨平台桌面应用：从多格式文档摄入、增量构建与缓存、持久化 Wiki 页面，到知识图谱、混合检索、审阅队列、深度研究、MCP 接口与浏览器剪藏，做了大量工程化探索。它让 LLM Wiki 从一篇理念文档变成普通人可以安装、导入资料并持续使用的工具，也让更多人第一次直观感受到「会自己生长的知识库」是什么样子。本项目同样从这些实践与讨论中获得了很多启发，并心怀敬意。

### 这一类系统共同面对的挑战

把「页面」作为知识的主要载体，是 LLM Wiki 最初之所以好理解、好上手的原因；但当知识库从几十篇长到成百上千篇，一些挑战会逐渐显现。它们更像是这套方法论在工程化落地时普遍要回答的问题，而不是某一版实现的失误：

- **知识编码的稳定性有限**：以页面而非本体为中心建模时，同一份材料在不同时间、不同模型或不同上下文中摄入，可能得到不同的段落标题、实体命名与页面拆分，摄入结果很难完全重现；命名与归档边界不统一时，还可能生成内容相近的重复页面。
- **维护不及时容易产生版本漂移**：笔记、原始材料和模型都在变化，旧结论、旧链接与旧摘要会慢慢跟不上现实。若缺乏持续的体检、对账与增量更新机制，维护工作会越积越多，仓库最终出现大量人工审核项或维护不及时而「长草」被迫推倒重来。
- **时效性与并存型矛盾的处理空间有限**：知识本身有时间维度，而 Wiki 中的内容也难免会有冲突——冲突分两类，有时是旧内容被新内容取代，有时则是长期并存的不同立场。仅靠页面文字不容易稳定地区分「该被取代」与「应当并存」，也不容易同时做到保留历史版本与突出当前结论。
- **知识膨胀后人工维护量上升**：页面、链接与索引导航随规模增长而变得稠密，检索时的噪音与上下文占用都会增加，人工整理、合并、裁决和清理的工作量也会随之上涨。
- **同步与重复摄入的摩擦**：多设备同步、目录改名、同内容不同路径或不同哈希，都容易触发重复摄入或全量重算；在模型调用有成本的前提下，这类「看起来变了、其实没变」的重复消耗尤其令人头疼。

这些问题并不否定 LLM Wiki 的价值，恰恰说明它值得被继续打磨：好的理念需要与之匹配的知识表示、维护机制和成本控制，才能真正长期运转。

### LLM Wiki Plus 的改良与做法

`dsh-llm-wiki-plus` 不是另起一套叙事，而是在同一理念下，把「可验证、可增量、可维护」放到更中心的位置：

- **断言即真相，页面只是视图**：知识的最小单位是可追溯的断言（主语、谓词、宾语、限定、证据、时间与状态），页面、索引与图谱都由断言渲染或派生。这样既能保留 Markdown 的可读性，也让机器可以稳定地校验、取代和重建。
- **本体是写入闸门**：类型、domain/range、互斥与不变式由代码检查，而不是只写在提示词里让模型「自觉遵守」；页面只是断言的一种呈现方式，避免页面结构随模型发挥而漂移。
- **冲突有策略，时间有层次**：事实性冲突按谓词策略取代，诠释性分歧允许长期并存；断言带有效时间、记录时间与复验时间，陈旧只做提醒、不自动删除，历史折叠展示而当前结论保持清晰。
- **尽量让程序做确定性的事**：确定性文档树、逐字引文对齐、内容寻址摄入缓存、哈希去重、增量笔记同步与 changeset 版本时钟，共同减少重复调用；同步健康检测与台账基线补全都是纯本地计算，只有确认需要语义处理或融合时才请求模型。
- **检索分档、按需调用**：本地倒排快查零模型成本；深查按关系类型沿图谱取证；未摄入原文只读旁路显式标记「不是库内真相」；知识健康、结构体检与缺口台账优先用程序扫出候选，把模型预算留给真正需要判断的地方。
- **Agent 自主性与人工闸门并存**：Agent 可以检索、研究、生成提案和整理建议，但本体与既有断言的变更仍走提案—人工审阅流程；人类负责材料、方向与裁决，Agent 负责日常维护与知识生产，尽量降低长期维护负担。

### 站在 DSH 的技术基底上

`dsh-llm-wiki-plus` 是 DeepSeek Harness（DSH）的本地 Bundle 插件，直接运行在 DSH 的插件体系内，而不是另起一套孤立的服务。DSH 提供的基础能力，让它有一些自然的便利：

- **Cordis 插件与服务注入**：Host 半区通过 Cordis 上下文接入模型、工具、Web 服务与生命周期管理；Client 半区通过 DSH 的 ModuleLoader 挂载到侧栏与主面板。插件可以热重载，能力按需声明，不把外部依赖硬耦合进来。
- **Agent 预设与原生工具**：插件注册了可选的「LLM Wiki 管家」Agent 预设，以及一整套 `wiki_*` 工具；Agent 在普通会话或预设会话里都能按需调用工具，无需额外配置一套独立的 Agent 运行时。库跟随当前会话工作区，切换工作区时自动对齐；已有初始化好的 wiki 仓库时，选择管家预设不会额外插入开场白。
- **复用 DSH 的模型与凭据**：摄入、同步、研究和 AI 解读复用 DSH 中已经配置好的模型与凭据，插件不重复保存一套密钥，模型选择也跟随 DSH 的设置体系。
- **原生界面与本地优先**：侧栏入口、顶部工具页、Studio 浏览器工作台与独立图谱页各司其职；数据以纯本地 Markdown、JSONL 与索引文件保存，无数据库服务、无云端依赖，知识文件随时可读、可改、可备份、可带走。
- **人工审阅与可回滚的工程习惯**：本体与断言的变更保留提案、审阅、changeset 与安全文本撤销；Agent 的自动化被放在可检查、可撤回的轨道上，既发挥 DSH 的 Agent 能力，也保留人对知识库的最终控制权。

## Agent 预设

安装本插件后，新建会话的预设列表会出现 **「LLM Wiki 管家」**（`llm-wiki-steward`）：它先读 `.wiki/profile.json` 与库状态，再引导初始化、功能介绍与本体/目录规则；预设内置 `subagent` / `subagent_fork` / `send_message` / `team_task_*` 等 DSH 委托工具。管家是 **leader**：负责规划批次、建任务、分派、验收与异常排查；子代理/Agent Teams 是 **worker**：按约 10 个文件或一个子目录执行并汇报；单文件/轻量任务由管家直接处理。不会自动创建会话，也不会启动 dsh-master 的总管预设。

- 版本：`0.2.9`（**PDF / .scroll.html 直读**：PDF 读原文件文本层/低文本页页面图并记 `p.N`；`.scroll.html` 直接读取自包含数据包内 `manifest/article.md`，不做 Markdown 转码；其它格式由 worker 按格式灵活处理、优先信息完整性，不强制转 Markdown；继续沿用 v0.2.8 的缓存机制移除）
- 运行环境：DeepSeek Harness desktop（`engines.dsh >= 0.2.0`）、Node.js 20+
- 存储：纯本地 Markdown + JSONL，无数据库服务、无云端依赖
- 私用版另见 `dsh-llm-wiki-plus-personal`；本版本不包含冻结分享/导出能力。

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [理念、挑战与改良](#理念挑战与改良)
- [核心概念](#核心概念)
- [功能](#功能)
- [架构](#架构)
- [目录结构](#目录结构)
- [快速开始](#快速开始)
- [安装与挂载](#安装与挂载)
- [配置](#配置)
- [日常使用](#日常使用)
- [开发指引](#开发指引)
- [数据与文件格式](#数据与文件格式)
- [测试](#测试)
- [设计边界](#设计边界)
- [故障排查](#故障排查)
- [文档](#文档)
- [版本里程碑](#版本里程碑)
- [License](#license)

---

## 它解决什么问题

传统的 RAG 在每次提问时重新检索、重新拼答案，知识不积累；普通的 LLM Wiki 又容易在规模上来后变成一堆互相矛盾、无法追溯、没人维护的 Markdown。

本项目的取舍是：

1. **知识单元是断言（claim），不是页面**。页面只是断言的渲染视图。
2. **本体是写入闸门**，不是给模型看的建议文档。类型、domain/range、互斥、不变式由代码校验。
3. **冲突分两类**：事实冲突可取代，诠释冲突允许长期并存。
4. **检索分档**：本地倒排快查零模型成本；深查按关系类型走图并带证据；另有未摄入原文旁路（只读研究线索，显式标记不是库内真相）。
5. **维护自动化、审阅限流**：不让维护队列长成第二个债务池。

## 核心概念

| 概念 | 一句话解释 |
|---|---|
| vault | 一个知识库目录，包含 `notes/`、`sources/`、`wiki/`、`.wiki/`、`purpose.md`、`schema.md`；旧 `raw/sources/` 继续兼容 |
| 笔记区 | `notes/` 是人类可写笔记的唯一原件，Obsidian 只挂载这里；不会复制成第二份 sources |
| 原始源 | 新副本放在 `sources/<内容哈希>/`；旧库 `raw/sources/` 原地读取，不自动搬迁 |
| 实体 | 知识对象，如产品、库、论文、概念、组织；有唯一 canonical 名 |
| 断言 | `主语 + 谓词 + 宾语 + 限定 + 证据 + 时间 + 状态`，知识的最小单位 |
| 本体 | `ontology.yaml` 中的类、关系、domain/range、冲突策略与不变式 |
| 页面 | 由断言渲染出的 Markdown，人可读，可被 Obsidian 打开 |
| 图谱 | 由实体间断言生成的图，不是页面链接的替身 |
| 索引 | `index.md` 紧凑导航；完整目录在 `index.full.md`，不注入 Agent |

## 功能

- **四层存储**：`notes/` 人写的、`sources/` 收进来的、`wiki/` 算出来的、`.wiki/` 记下来的；Obsidian 只挂载 `notes/`，不再复制一套笔记。
- **笔记分类与块所有权**：目录规则支持对整个 `notes/` 递归生效、路径/文件名通配忽略（如 `**/*.json`、`*.py`）与自定义类别（不再绑定固定类别）；Agent 只改自己的受管块，人类编辑后仅该块转交人类。
- **时间与生命周期**：断言支持有效时间、记录时间、复验时间；陈旧只标记待复验，历史断言折叠展示，不自动删除。
- **Wiki Studio（P1）**：浏览器里的工作台，提供首页、**开始摄入**、笔记分类、同步健康、新手引导和设置；摄入页可勾选笔记/材料、选模型、启动队列并跟踪进度，设置页可更换默认摄入模型与并发等配置，写入需 token + 同源校验。DSH 面板保留快速检索、轻概览、**「＋ 开始摄入」**、设置入口与摄入 dock。
- **批量摄入**：多选源文件、后台队列、逐文件百分比、中断续跑、内容哈希去重；库外文件复制进 `sources/<内容哈希>/`，旧 `raw/sources/` 原地兼容；`notes/` 有效笔记**直接读取、不复制成第二份**。Agent 侧 `wiki_ingest_batch` 支持 `dryRun` 预检与 `notes/` 目录批量处理：纯文本/笔记/**PDF 与 `.scroll.html` 直接入队**；PDF 读取原文件文本层/低文本页页面图并记 PDF 页码；`.scroll.html` 直接读取自包含包内 `article.md`，不做 Markdown 转码；其它复杂格式返回 `workerTasks`，由 worker 按格式灵活读取、优先保证信息完整性，不强制转 Markdown，必要时才写 `notes/` 正式笔记后再入队；不再写 temp 缓存。子代理可用 `wiki_jobs wait` 和按 10 个分组的 `summary.groups` 汇报进度。
- **两档笔记同步（P2）**：启动/打开 Studio 与 `fs.watch` 只做标题、hash、note_id、改名/detached 和 dirty 结构对账，零 LLM；语义同步由 Studio「同步健康」按钮或 `wiki_ingest note=<id/path>` 显式发起。首次全量，后续只抽 added/changed 段；同 `(s,p,o,q)` 复用 active 断言，支撑变化/消失只产生 reverify/retract 提案。保存即摄入可配置但默认关闭。
- **changeset 与版本时钟（P2）**：断言写入、watcher、笔记同步、渲染和受管块写入记录 actor/intent/noteOps/claimOps/结果；`.wiki/changesets/` + `events.jsonl` + `state.json` 提供连续 seq 与 notes/claims/render 哈希。Studio 展示 dirty、claim-stale、render-stale、watcher 和最近变更。
- **安全文本撤销（P2）**：仅有完整 before/after、当前哈希未漂移、且不含 claimOps/ontologyOps 的文本 changeset 可撤销；先预检再确认，成功后追加 reversal 而不抹除历史。create/delete/move、既有断言与本体历史不自动回滚。
- **长文二阶段提炼与压缩**：大纲遍带全文标题地图；逐块抽取后先跨块合并去重，超过阈值再让模型压缩冗余并生成中文摘要（`wiki/digests/<hash>.md`），单源断言数有硬上限；长论文不再把每块原始断言直接堆进库。
- **确定性文档树与引文对齐（P1.5）**：Markdown 按标题拆成非重叠段，记录层级、内容哈希与全局字符范围；抽取提示词要求 `ev.quote` 逐字引用，落地时精确/NFKC+空白归一化对齐回当前原文，写 `char_start/char_end/char_loc/quote_hash/version_hash`。重复位置标 ambiguous，模糊匹配标 fuzzy 且置信度最高 0.6，无法对齐明确标 failed；旧 `loc=chunk:N` 不变。
- **内容寻址摄入缓存（P1.5）**：大纲、逐块抽取与压缩结果按内容 + 阶段 + 模型 + prompt 版本 + 本体版本等生成 SHA-256 key；warm 命中不重复调用 LLM，缓存损坏/版本变化自动重算，同内容跨路径复用时重定向证据路径。结果与摄入台账返回 hits/misses/avoidedLlmCalls/savedTokens。
- **shadow RRF（P1.5，非默认）**：`retrieval-fusion.js` 支持多路候选、加权 RRF、路内去重与贡献明细；基准逐问对照，不上线、不改变 `SearchIndex.search()`。本快照融合 Hit@5 0.96 / MRR@5 0.768，低于现行 1.00 / 0.913，故拒绝切换。
- **本体/规则约束的自动关联**：摄入后与重建索引时按本体的 inverse / symmetric / transitive 推导关联，产出带 `derived:{rule,inputs}` 标记的断言；只推导本体已声明的关系，幂等可重算，减少手工补关联。
- **知识健康三扫描（零 LLM）**：断言冲突（同主语同谓词不同宾语 + 显式 contradicts）、一词多义嫌疑（重名实体 / 类型与谓词 domain 不符 / 已登记多义项）、结构缺口（孤岛实体 / 缺页 / 无证据 / 未用关系 / 空类 / 0 断言源）；`wiki_lint scan` 返回 conflicts/polysemy/gaps 三组清单。
- **知识健康文本选项卡**：图谱右侧栏分「概览 / 知识缺口 / 断言冲突 / 一词多义」四个选项卡，以纯文本清单呈现（按严重度分组、点击行可定位节点）；数据由 `graph-data?view=knowledge` 独立供给，图谱画布本身保持 v0.4.6 干净样式（无叠加层线形）。
- **实体噪声治理**：摄入提示词明确「纯数字/年份/日期/数量度量短语不是实体」，落库前 `entity-noise.js` 噪声闸门拦截（不为它们建档）；既有库伪实体由 `wiki_lint entities` 诊断、`wiki_lint cleanup` 批量生成退休/合并提案，人工在 Studio「管理」页接受后才生效（Agent 不自动删）。
- **哈希去重摄入**：待摄入区对已摄入且内容未变的源变灰、沉底、默认不可选（显示「已摄入 N 条」徽章），内容改动则标「内容已改动」；勾选「允许重摄已处理」才可强制重摄。若内容没变但上次摄入没抽出任何断言（0 条），标「上次 0 条，可重试」——勾选后会真正重新调用模型，不会被静默跳过。清单与摄入跳过共用同一判定（`isSourceSettled`：“本次新写入 + 复用的断言”>0），两边永远同一结论。
- **0 条断言的诊断**：抽取阶段自动选最低推理档、给足预算（默认 8192 tokens）；推理模型把预算烧光没给答案时自动加预算重试一次，仍失败就抛「只输出推理、没有答案」的可操作错误而不是记成 0 条成功。输出不是可解析 JSONL（散文/表格/坏 JSON）时，带「原文 + 上一次输出」修复重试一次；模型可用 `{"claims":[]}` 显式声明本块无断言。队列条目的告警会标出尝试次数、输出类型、推理字数与 finish 原因。
- **摄入锁定浮层**：发起摄入的会话出现红色进度卡并锁定输入（队列滚动可见），其他会话只收到同模型占用提醒；完成后 3 秒自动消失。
- **并发与断点**：全局摄入并发默认 1（可调到 2–3），排队不叠加；队列持久化，DSH 重启后标「已中断」，点「继续」才续跑。
- **增量写入内核（v0.2.0）**：共享 `VaultState` 一次加载 claim/实体真相，维护 `assertedBySP`、`activeBySPOQ`、实体索引与脏实体集合，写入 write-through；`assertMany` 批写并只做一次批级 `claimsVersionHash`，冲突检测只看不同宾语组、查重 O(1)；实体采用追加最新记录 + canonical/alias 索引，不再逐条全量重写；关系推导、增量渲染、搜索索引页面更新复用同一状态；`syncMode` 去重直接查共享索引；批内审计聚合 `claimOps`（单条 `assert` 仍保持正确记录）。
- **容错与性能（v0.1.23–v0.1.26）**：瞬态网络/配额错误自动退避重试；长进度文件名改用哈希名，规避 Windows `MAX_PATH` ENOENT。注：v0.1.25 的 `syncMode` 去重索引只优化了“重复跳过”分支，**新断言写入路径仍会全扫**，该问题在 v0.2.0 才根治。
- **仓库管理工具**：`wiki_ingest_batch`（一键后台摄入、PDF 直读、`dryRun` 预检）/ `wiki_jobs`（list/get/wait/cancel/retry/resume，含分组进度与按供应商并发占用）/ `wiki_lint`（结构体检 + 可选语义缺口）/ `wiki_index`（重建/校验/修复）/ `wiki_config`（白名单配置与修复）。
- **模型解析（v0.1.26）**：摄入默认动态跟随发起会话当时使用的模型并固化到 job（显式传参 > 会话实时模型 > `settings.ingestModel` 仅无会话上下文时备用 > DSH 默认）；会话换模型后新入队 job 自动跟随，设置/摄入页可选模型，工具可临时覆盖。
- **快查**：本地倒排 + 中文二元组，零 LLM 成本；打分含协同因子（覆盖查询词越多分越高）与标题加权（实体名/页名命中更强），导航文件与实体页（断言的渲染视图）不进检索；命中高亮、类型筛选、点击打开。索引 v4 只持久化页面派生物，断言/实体文档加载时从真相现算（基线库索引 439KB→72.5KB，存储比 2.57×）。质量基线见 P0 报告（Hit@5 1.00 / MRR@5 0.913）。
- **未摄入原文旁路（P1）**：`wiki_search scope=raw/auto` 只读检索 notes/sources 原文，结果带 `ingested`/`not_claim_truth` 标记与硬预算（条数/字符/文件数/时间），绝不写库、绝不自动升格为断言。
- **研究问题缺口台账（P1）**：`wiki_ask gap` / `wiki_lint gaps+question` 把研究问题拆成原子要求，逐条判定证据覆盖（covered/partial/missing），附研究动作与原文候选；图谱侧栏「知识缺口」页签可视化。零 LLM。
- **实体类型判定（P1）**：摄入建档按「模型类型提示 > 名称模式推断 > Artifact 兜底」裁决，须过谓词 domain/range 闸门（旧库不满足自动回退，零回归）；新库默认本体通用谓词放宽到 Artifact+Concept。
- **深查**：影响面、沿革、分歧、缺口四个模板，按关系类型走图并返回证据路径。
- **图谱**：由插件单开一个浏览器页面渲染（`/__dsh-llm-wiki/graph`），滚轮以光标为中心缩放、拖拽平移、点击节点看关系、类型筛选、实体搜索；DSH 面板里只留入口按钮。右侧栏默认只显概览与图例（帮助折叠）；点击节点显示**相关节点 / 本体关联 / 断言与笔记片段 / 页面路径**详情（`/__dsh-llm-wiki/graph-node`），支持 `?node=<id>` 深链。
- **本体工程**：类/关系/实例统计、提案-批准-驳回、一致性校验、schema 预览。
- **维护**：写入后查重、摄入后自动渲染/索引、定时一致性扫描、审阅队列限流。
- **成本与同步**：按操作/模型统计 token 与耗时；检测 verysync 多机修改冲突。
- **导入**：旧 `llm_wiki` 库与 Obsidian 库只读导入，不修改原库。
- **Agent 接入**：向模型注入库摘要、17 个 `wiki_*` 工具清单、本体版本与目录规则摘要；「LLM Wiki 管家」预设按 **leader / worker** 分工：纯文本/笔记/PDF/.scroll.html 一键入队（PDF 直读原文件和页码证据；.scroll.html 直读自包含数据包，不转码），其它复杂格式由 worker 按格式灵活读取、优先保证信息完整性，必要时才写 `notes/` 正式笔记后再入队；**不创建只监控队列的 worker**；轻量任务管家直接做；关闭 Agent 接入后 Agent 仍可主动调用工具。
- **DSH 集成**：侧栏 + 主面板启动器（仅顶部按钮：Agent 接入、＋ 开始摄入、打开工作台）+ 顶部工具页（独立快速检索）；模型与凭据复用 DSH。库管理、审批（审阅/本体）与设置均在浏览器工作台。

## 架构

```mermaid
flowchart LR
  subgraph Input
    N[notes<br/>人类笔记 + Agent 受管块]
    R[sources<br/>内容寻址证据<br/>兼容旧 raw/sources]
  end

  subgraph Compile[编译与校验]
    I[摄入队列<br/>大纲遍 + 抽取遍 + 压缩遍]
    C[断言]
    O[ontology.yaml<br/>类/关系/不变式]
    V{本体闸门}
  end

  subgraph Store[.wiki 机器真相]
    CL[claims/YYYY/MM/*.jsonl]
    EN[entities.jsonl]
    IX[index.sqlite / search-index.json]
    RV[review queue]
    JOB[摄入任务状态]
  end

  subgraph View
    P[wiki/*.md 页面视图]
    G[实体关系图<br/>独立浏览器页]
    S[快查 / 深查]
    ST[Wiki Studio<br/>分类 / 健康 / 引导]
  end

  N --> I
  R --> I --> V
  O --> V
  V -->|通过| CL
  V -->|拒绝| RV
  CL --> EN
  CL --> P
  CL --> G
  CL --> IX
  IX --> S
  IX --> ST
  I --> JOB
```

设计原则：`.wiki/` 是真相，`wiki/` 是可读视图；`schema.md` 由本体生成；索引可重建，不作为真相。

## 目录结构

```text
dsh-llm-wiki-plus/
├─ index.js                  Host 半区：工具、HTTP 路由、任务队列、系统提示
├─ client.js                 DSH 半区：快速检索、轻概览、摄入 dock、Studio 入口
├─ （client.js 内还注册 conversation.composer.dock：摄入进度卡与输入锁）
├─ cordis.patch.yml          DSH bundle patch
├─ package.json
├─ icon.svg
├─ locale/{zh,en}.json
├─ docs/
│  ├─ USER_GUIDE.zh.md       零基础用户手册
│  ├─ ARCHITECTURE_V2.zh.md   四层架构与 P1–P3 方案、未来计划（未知网）
│  ├─ REFERENCE_FUSION.zh.md  参考项目融合方案（Corpus2Skill/sirchmunk/LENS）
│  └─ DETAIL.md              插件详情页文案
├─ scripts/
│  ├─ m0-seed.js             骨架/断言/渲染/快检验收
│  ├─ m1-seed.js             摄入、断点、冲突验收
│  ├─ m2-seed.js             图索引、四个查询模板验收
│  ├─ m3-seed.js             审阅队列、钩子验收
│  ├─ m4-seed.js             成本、同步、导入验收
│  ├─ read-pdf-source.py     PDF 文本层读取与低文本页临时页面图渲染（Host 调用）
│  ├─ read-scroll-source.py  .scroll.html 自包含数据包读取（manifest/article.md）
│  ├─ bench-claim-write.mjs   合成写入基准（1K/10K/18K 断言，验证增量写入）
│  └─ graph-page-harness.mjs 图谱页面本地校验台（假数据 + 最小 HTTP 服务）
└─ src/
   ├─ core/                  纯 Node 模块，无外部运行时依赖
   │  ├─ claim.js            断言形状、五态状态与三层时间
   │  ├─ time.js             新鲜度、可见性与 as-of 辅助
   │  ├─ notes-policy.js     递归目录/文件通配分类策略、自定义类别与忽略规则
   │  ├─ notes-index.js      稳定 note_id 与同步状态
   │  ├─ blocks.js           人机分块所有权与原子写入
   │  ├─ ontology.js         本体读取、校验、不变式
   │  ├─ schema-gen.js       schema.md 生成
   │  ├─ render.js           页面渲染与紧凑索引
   │  ├─ search-index.js     中文二元组 + 倒排 + BM25 风格打分
   │  ├─ graph-index.js      实体关系邻接表
   │  ├─ query-templates.js  影响面/沿革/分歧/缺口
   │  ├─ ingest-pipeline.js  两遍摄入 + 二阶段压缩 + 摘要页、分块、断点
   │  ├─ job-queue.js        批量后台队列与持久化进度
   │  ├─ review-queue.js     审阅限流
   │  ├─ cost-ledger.js      成本台账
   │  ├─ sync.js             verysync 冲突检测
   │  ├─ importer.js         旧库/Obsidian 导入
   │  ├─ content-hash.js     规范化内容哈希
   │  ├─ source-intake.js    批量源纳管：解析路径、复制、哈希去重、数量上限
   │  ├─ source-layout.js    sources 与旧 raw/sources 兼容解析
   │  ├─ intake-candidates.js 统一摄入候选白名单（sources + 有效 notes，启动前复核）
   │  ├─ ingest-batch-plan.js 批量摄入规划：notes 文本、PDF/.scroll.html 直读与其它复杂材料分流
   │  ├─ page-source.js       分页文本/pageMap、PDF 与 .scroll.html 类型与证据定位
   │  ├─ vault-state.js      共享增量状态：claim/实体索引、批写、缓存失效
   │  ├─ lint.js             结构体检：孤儿/缺页/无证据/断链/漂移/本体外谓词
   │  ├─ knowledge-health.js 知识健康三扫描：断言冲突 / 一词多义嫌疑 / 结构缺口（零 LLM）
   │  ├─ relation-rules.js   本体规则自动关联：inverse/symmetric/transitive 推导（幂等可重算）
   │  ├─ gap-scan.js         语义缺口扫描（显式开启，只出建议）
   │  ├─ config-repair.js    插件配置归一化与修复（纯函数）
   │  ├─ page-path.js        实体页路径唯一实现
   │  ├─ vault-list.js       库列表纯函数（只移除列表项，不删文件）
   │  ├─ yaml-lite.js        ontology.yaml 子集解析
   │  └─ lib.js              Wiki 门面
   └─ host/
      ├─ llm-adapter.js      DSH 模型复用与消息格式适配
      ├─ graph-page.js       图谱页面渲染入口（每次请求现读 HTML）
      ├─ graph-page.html     图谱独立页面（内联 CSS/JS，无第三方依赖）
      ├─ pdf-source.js       PDF 直读桥接：文本层/页面图准备与附件转存（不写缓存）
      ├─ scroll-source.js    .scroll.html 直读桥接：读取内嵌 manifest/article.md（不转码）
      ├─ studio-page.js      Wiki Studio 渲染入口
      └─ studio-page.html    Studio 工作台（分类、健康、设置）
```

## 快速开始

### 前置条件

- 已安装并运行 DeepSeek Harness desktop
- DSH 中已配置至少一个可用模型（设置 → 模型）
- Node.js 20+（仅开发/跑脚本需要；插件运行时用 DSH 自带运行时）
- 可选：Python 3.11+ 与 `pymupdf`；不安装不影响纯文本/笔记摄入，只影响 PDF 直读（文字层提取与低文本页页面图）（见「安装 → 可选：PDF 直读运行环境」）

### 三步跑起来

1. 把仓库放到 DSH 本地插件目录：

   ```bash
   git clone <repo-url> "D:/.dsh/local-plugin/dsh-llm-wiki-plus"
   ```

2. 挂载进 desktop profile（见下一节）。
3. 刷新 DSH → 侧栏「LLM Wiki」→ 填写一个 vault 路径 →「保存并初始化」。

## 安装与挂载

插件已发布到 npm（包名 `dsh-llm-wiki-plus`），也支持以本地 bundle 方式挂载。下面以本地链接为例；挂载分两步：让 profile 认识包，再启用 bundle。

### 1. 建立链接

Windows（管理员命令行或已开启开发者模式）：

```bat
mklink /J "%USERPROFILE%\.dsh\profiles\desktop\node_modules\dsh-llm-wiki-plus" "D:\.dsh\local-plugin\dsh-llm-wiki-plus"
```

macOS / Linux：

```bash
ln -s "$HOME/.dsh/local-plugin/dsh-llm-wiki-plus" "$HOME/.dsh/profiles/desktop/node_modules/dsh-llm-wiki-plus"
```

### 2. 登记依赖与 bundle

编辑 `~/.dsh/profiles/desktop/package.json`：

```json
{
  "dependencies": {
    "dsh-llm-wiki-plus": "link:D:/.dsh/local-plugin/dsh-llm-wiki-plus"
  },
  "dsh": {
    "profile": {
      "bundles": ["...", "dsh-llm-wiki-plus"]
    }
  }
}
```

改完重启 DSH，或在插件管理里重新启用 `dsh-llm-wiki-plus`。

> 也可用 DSH 插件管理界面安装本地 bundle；不同 DSH 版本入口略有差异，以本机为准。

### 3. 验证

- 侧栏出现「◇ LLM Wiki」
- 顶部页签栏「＋」中可见「Wiki 搜索」与「LLM Wiki」
- 主面板地址路由 `POST /__dsh-llm-wiki/api-v1` 可访问

## 配置

推荐从 DSH 主面板右上角「⚙ 设置」或概览页「设置」进入浏览器 Studio。设置页与「高级功能 → 设置」读写同一份配置，可修改默认摄入模型、全局并发、自动重建、检索打开方式、审阅条数和图谱参数。Studio 设置接口为 `GET/POST /__dsh-llm-wiki/studio-settings`，读取需 token，保存还需同源 Origin；模型保存不会触发真实模型调用。

插件配置保存在：

```text
<DSH_HOME>/dsh-llm-wiki-plus/config.json
```

主要字段：

| 字段 | 含义 |
|---|---|
| `activeVault` | 当前库路径 |
| `vaults` | 已登记库列表（路径、名字、添加时间） |
| `fixedVault` | 人工固定的库路径；为空时跟随当前会话工作区 |
| `agentEnabled` | 是否向 Agent 注入库摘要 |
| `settings.searchOpenMode` | `preview` / `external` / `none` |
| `settings.graphShowLabels` | `graphData` API 的缺省标签开关（Studio 可设，图谱页内也可调） |
| `settings.graphMaxNodes` | `graphData` API 的缺省节点上限（图谱页内可改） |
| `settings.autoRenderAfterIngest` | 摄入后自动渲染与索引 |
| `settings.reviewLimit` | 审阅页每页条数 |
| `settings.defaultModel` | 已移除（旧配置会被兼容清理）；摄入/同步/解读在操作时选择模型，或由工具入参指定 `provider`/`model` |
| `settings.maxIngestConcurrency` | 全局摄入并发 1–3，默认 1 |
| `settings.maxProviderConcurrency` | 同一供应商并发上限 1–3，默认 1；防止同 provider 争抢 TPM，不同供应商可并行（v0.2.0） |
| `settings.ingestModel` | 摄入**备用**默认模型 `{provider, model}` 或 `null`。解析顺序：单次显式传参 > 会话实时模型（动态跟随，v0.1.26）> 本字段（仅无会话上下文时）> DSH 默认 |
| `settings.watchNotes` | 是否监听 `notes/` 做零 LLM 结构对账，默认开启 |
| `settings.autoIngestOnSave` | 保存笔记即触发语义摄入，默认关闭 |
| `settings.freshnessDefaults` | 各来源类别默认复验天数 `{note, literature, reflection}`，默认 180 / 730 / 90 |

库级配置在 `<vault>/.wiki/config.json`，与成本、任务、审阅数据同目录。

### 多供应商并行摄入

不同供应商的配额互不影响，把批次分给不同 provider/model 可以并行提速：

0. 默认行为（v0.1.26）：不显式指定时**动态跟随发起会话当时使用的模型**，入队时固化到 job，后台执行/续跑沿用；会话换模型后新入队的 job 自动跟随。
1. 按批调用 `wiki_ingest_batch`，每批显式传不同的 `provider`/`model`（如 aliyun/qwen4-max 与另一供应商的模型各领一批）；
2. `settings.maxIngestConcurrency` 调到 2–3 让不同供应商的 job 同时跑，同时 `settings.maxProviderConcurrency` 保持 1（同一 provider 串行，防 TPM 挤兑）；
3. 未显式传参的调用回落 `settings.ingestModel`，再回落 DSH 默认。

注意：并行主要加速模型抽取阶段；断言写入是本地闸门操作，v0.1.25 的 `syncMode` 去重索引只优化重复跳过分支，**真正的新断言写入全扫在 v0.2.0 的共享增量状态/批写中才被根治**。同一供应商内开多并发会争用其 TPM 配额，可能反而更慢——优先跨供应商并行，并让 worker 使用与摄入队列不同的供应商/模型。

## 日常使用

### 建库

选择一个空目录或已有 Obsidian vault。点「保存并初始化」只会补建缺失的 `raw/`、`wiki/`、`.wiki/`、`purpose.md`、`schema.md`，不会删除现有文件。

### 摄入

1. 点主面板右上「＋ 开始摄入」（或概览页「开始摄入」、Studio「＋ 开始摄入」）进入摄入页；也可以让 Agent 调 `wiki_ingest_batch`
2. 材料放进 `<vault>/sources/incoming/`，或把库外文件/目录路径交给 Agent 复制进来（不移动原件、按内容哈希去重）；`notes/` 里分类目录下的有效笔记会直接出现在候选里，**不复制**
3. 扫描 → 勾选笔记/文件 → 选模型 → 开始批量摄入；超过 20 个会要求确认
4. PDF 与 `.scroll.html` 直接入队：PDF 读取原 PDF 文本层，低文本/扫描页渲染成临时页面图随块发送，证据落到 PDF 页码（如 `p.3`）；`.scroll.html` 直接读取自包含数据包中的 `manifest.json` / `article.md`，不做 Markdown 转码。EPUB / Office 等其它复杂材料仍返回 `workerTasks`，由 worker 按格式灵活读取原文件、优先保证信息完整性，不强制转 Markdown，必要时才写 `notes/` 正式笔记后再入队；不再有 temp 缓存 Markdown，也没有本地自动转换引擎。
5. 队列逐项显示百分比与阶段；关闭页面不影响后台任务
6. 发起摄入的会话会锁定输入并显示红色进度卡；其他会话只提示同模型占用，不会被锁
7. DSH 重启后任务标「已中断」，不会自动花钱续跑；在浮层或队列里点「继续」才从断点续跑

### 笔记分类规则与通配忽略

【笔记与分类】页的目录读取规则作用于整个 `notes/`（含所有子目录），不读取笔记正文，可覆盖类别、权威度与复验天数：

| 规则写法 | 匹配范围 | 示例 |
|---|---|---|
| 不含 `/` 的规则 | 顶层目录名；对文件则匹配任意目录下的文件名 | `【*`（顶层主笔记目录）、`*.json` / `*.py`（忽略任意层同名文件） |
| 含 `/` 的路径规则 | 相对 `notes/` 的完整路径或祖先目录，支持 `**` 跨目录 | `**/*.json`、`docs/**`、`项目/temp/` |
| 末级默认 | 未命中任何规则时使用「未命中默认」类别 | `note` / `exclude` / 自定义类别名 |

- 通配支持 `*`（不跨 `/`）、`?`（单字符）与 `**`（跨目录）；路径规则和不含 `/` 的文件名规则都会覆盖父目录继承，**同一路径多条命中时后写规则优先**。
- **类别可手动输入自定义名称**（不再限定固定下拉选项）：除 `excluded`（忽略，不摄入）与 `technical`（仅附件，不摄入）外，自定义类别（如 `project`、`paper`、`archive`）都按可摄入笔记处理；筛选、统计、笔记索引、摄入规划与 Agent 草案都会动态识别。
- 被 `excluded` 的文件/嵌套目录不进入摄入候选、待转换清单、批量规划与笔记索引；根目录散文件仍视为草稿排除。
- 规则保存在 `<vault>/.wiki/notes-policy.yaml`；Studio 的「Agent 建议」只生成候选草案，保存仍需人工点击；Agent 系统提示会注入当前默认类别、类别与规则摘要。

### PDF / .scroll.html 直读与证据

- `wiki_ingest_batch` 收到 PDF 后直接入队；队列用宿主的 `preparePdfDocument` 读取原文件，不再要求 worker 写 `temp` 缓存。
- PDF 文本层可用时按页提取文本；低文本页由 Python/PyMuPDF 渲染为临时 PNG，再保存为 DSH 图片附件随该页块发送。临时目录在转存附件后清理，不落在 `notes/**/temp`。
- 证据字段：`src` 是原 PDF 相对路径（如 `notes/.../paper.pdf`），`loc` 是 PDF 页码（`p.1`、`p.2`；跨页时 `p.1,3`），有页码时另写 `page`/`pages` 字段；`hash`/`version_hash` 是 PDF 文件内容哈希。
- `.scroll.html` 由 `make-scrollcase` 自包含数据包承载：HTML 前缀是阅读器，尾部 ZIP 内含 `manifest.json` / `article.md` / `previews/` / `figures/`。摄入直接读取包内 `article.md`（保留原有 Markdown 与结构），不做 HTML→Markdown 转码；证据 `src` 指向原 `.scroll.html`。
- `wiki_ingest` / HTTP 摄入同样支持 PDF 与 .scroll.html 直读。EPUB / Office 等其它格式仍返回 `workerTasks`，由 worker 按格式灵活读取原文件并优先保证信息完整性；不强制转 Markdown，必要时才写 `notes/` 正式笔记后再入队；禁止写入 temp 缓存或使用本地自动转码。
- PDF 直读需要 Python 3.11+ 与 `pymupdf`。如果模型不支持图像输入，文本层可用时仍可正常摄入；无文本层的扫描件会明确报告需要视觉模型/OCR，不会静默产出 0 条。

### 漏洞体检与修复

- `wiki_lint scan`：孤儿页、实体缺页、无证据断言、证据源缺失、断链、过期、重复 canonical、索引漂移、本体外谓词——零 LLM 成本；另附三组知识健康清单：
  - `conflicts`：断言冲突（同主语同谓词不同宾语按本体 conflict 策略分组 + 显式 contradicts），供人工裁决
  - `polysemy`：一词多义嫌疑（归一化重名实体、实体类型与谓词 domain 不符、已登记多义项），拆义项/合并别名走提案
  - `gaps`：结构缺口（孤岛实体、缺页、无证据断言、悬空宾语、未用关系、空类、摄入 0 断言源）
- `wiki_lint gaps`：显式开启才调模型，只给「该写而没写」的建议，不写库；可传 `question` 把研究问题登记进缺口台账（零 LLM 部分随结果返回 questionLedger 摘要）
- `wiki_index rebuild/verify/repair`：重建搜索索引、页面与 `index.md`，修复可重建物；同时按本体 inverse/symmetric/transitive 重跑自动关联推导（幂等，不重复堆断言）
- `wiki_config repair`：修重复库项、活动库不在列表、越界设置
- 断言与本体不在这里修：`wiki_assert mode=propose` 进审阅队列，`wiki_ontology propose` 进本体提案，人工接受/批准后才生效

### 检索与打开

「搜索」页输入关键词回车。点击结果按设置打开：

- 内置右侧预览（默认，可用右上角「✕ 关闭」、Esc 或点遮罩关闭）
- 系统默认应用（如 Obsidian）
- 不打开

### 图谱

「图谱」页只有一个「在浏览器打开图谱」按钮：图谱由插件路由 `/__dsh-llm-wiki/graph` 在系统浏览器里渲染，不画在 DSH 面板内。

页面地址由 Host 用 `webServer.getOrigin()` 拼出来（如 `http://127.0.0.1:59329/__dsh-llm-wiki/graph`），客户端只展示和复制这个地址。桌面壳里界面自身地址是 `dsh-app://...`，浏览器打不开，所以不能用 `location.origin` 拼。

- 滚轮以光标为中心缩放，用 `＋ / － / 适应窗口` 也能缩放
- 按住空白处拖拽平移
- 点击节点看全部关系，点关系里的对方继续跳转
- 连线中点是谓语；整图只有一种谓语时只在统计栏标一次（悬停/选中仍在连线上显示），多种谓语时逐条标注
- 顶部可按实体类型筛选、搜索实体名（回车定位）、切换标签显示、调整节点上限
- 左侧栏选项卡：「概览」显示节点详情与类型图例；「知识缺口 / 断言冲突 / 一词多义」以纯文本清单呈现知识健康（按严重度分组，点击行定位节点）；图谱画布为 v0.4.6 干净样式，无叠加层线形
- 页面只读，依赖 DSH 正在运行；不会修改库内容

### 本体

「本体」页查看类与关系；**修改本体必须走提案**：提交 → 批准并入 → 版本 +1 → 自动重写 `schema.md`。

### Agent

打开「接入 Agent」后，每次模型步骤注入：库路径、工具清单、本体版本、`purpose.md` 截断摘要。不会注入整份索引。

「LLM Wiki 管家」预设额外内置 DSH 的 `subagent` / `subagent_fork` / `send_message` / `team_task_*` 等委托能力，按 **leader / worker** 模式工作：

- **管家（leader）**：先用 `wiki_ingest_batch dryRun` 盘点，规划批次与验收标准；纯文本/笔记/PDF/.scroll.html 可直接入队；`workerTasks` 里的其它格式材料用 `team_task_*` 建共享任务并调度 worker；通过 `wiki_jobs` 汇总计数、核对失败项、验收结果，必要时 retry/resume 或重派。**不创建只负责监控队列的 worker**。
- **子代理（worker）**：对其它复杂格式（EPUB/Office 等）按格式灵活读取原文件、优先保证信息完整性（不强制转 Markdown；必要时才写成 `notes/` 正式笔记），再调用 `wiki_ingest_batch` 入队并验证；PDF 与 .scroll.html 已由流水线直读，不需要 worker 读图或写缓存。不重复规划、不无限再分派、不只在队列里挂机等待。
- **轻量任务**：单文件、单篇笔记或简单查询由管家直接执行，不强行派子代理。
- **硬规则**：摄入、PDF 直读、队列查看一律使用 `wiki_*` 工具；不要通过 terminal/curl 操作 Studio 网页接口，不要另写独立后台摄入脚本或绕过插件队列。

工具共 **17 个**，按域拆开，Agent 可以组合使用：

| 工具                                  | 用途                                                                                                                           |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `wiki_search` / `wiki_ask`          | 快查（scope=claims/raw/auto，raw 为只读原文旁路）/ 深查（impact、history、dispute、gap；gap 登记研究问题进缺口台账）                                        |
| `wiki_page` / `wiki_ontology`       | 读页面 / 读本体；本体可 propose、列 proposals、validate                                                                                   |
| `wiki_ingest` / `wiki_ingest_batch` | 源摄入（resume/force，PDF 与 .scroll.html 直读）或笔记增量同步（`note=<id/path>` / `allDirty:true`，默认后台队列）；`wiki_ingest_batch` 支持 notes 目录、PDF/.scroll.html 直读、`dryRun`、`all`、`maxFiles`（其它复杂格式返回 `workerTasks`） |
| `wiki_jobs`                         | 队列 list/get/wait（1s–300s）/cancel/clear/retry/resume；返回每 10 个一组的 `summary.groups` 进度摘要与当前项 |
| `wiki_research`                     | 多轮研究记账：start/round/status/archive/propose；研究产出一律不可信，笔记写 notes/inbox，证据写 sources/，断言只入审阅队列 |
| `wiki_lint`                         | scan 结构体检（零 LLM，含 conflicts/polysemy/gaps 知识健康清单）/ gaps 语义缺口（显式开启，可传 question 登记缺口台账）/ entities 无效实体诊断 / cleanup 生成清理提案（人工批） |
| `wiki_index`                        | stats/rebuild/verify/repair                                                                                                  |
| `wiki_config`                       | get/set/repair（白名单字段与库列表）                                                                                                    |
| `wiki_assert`                       | apply 直接写；propose 提交 supersede/retract 待审                                                                                    |
| `wiki_review`                       | 审阅队列 list/accept/reject/defer/stats                                                                                          |
| `wiki_health`                       | 健康指标汇总                                                                                                                       |
| `wiki_verify`                       | 新鲜度与复验：stale 到期待复验清单 / verify 复验（更新元数据+追加证据，内容字段不动）/ policy 策略查询                                                             |
| `wiki_diff`                         | 时间旅行（只读）：at as-of 快照 / from/to 两时点 diff（belief/valid），附区间 changeset 事件摘要                                                     |
| `wiki_compact`                      | 压缩归档（熵控制）：scan 候选 / propose 入队 / list 待审；执行须人工在「管理」页接受，不物理删除                                                                 |

## 开发指引

### 代码分层

- `src/core/*`：纯 Node，不依赖 DSH，便于单测与复用
- `index.js`：Host 适配层，只做 DSH 服务接线、工具定义、HTTP 路由
- `client.js`：浏览器半区，纯 React（通过 ModuleLoader 懒加载），不经过打包

### 新增一个 Host API

在 `index.js` 的 `handleApi` 增加 `case`，返回可 JSON 序列化结果；客户端用 `api('action', payload)` 调用。

### 新增一个工具

```js
toolsService.register({
  name: 'wiki_example',
  description: '说明这个工具做什么',
  parameters: { type: 'object', properties: {} },
  output: textOutput,
  async execute(input) { return { ok: true } },
})
```

DSH 工具必须声明 `parameters` 与 `output: { schema, render }`。

### 新增一个页签

在 `client.js` 的 `Panel` 中：

1. 写一个 `XxxView` 组件
2. 在 `tabs` 数组加入 `['xxx', '名称']`
3. 在 `body` 分支渲染它

### 调试

- Host 改动：插件管理里禁用再启用，或重启 DSH
- Client 改动：刷新 GUI；只有 `pnpm run dev:web` 同时运行时才有 HMR
- 接口自测：

  ```bash
  curl -X POST http://127.0.0.1:<port>/__dsh-llm-wiki/api-v1 \
    -H "content-type: application/json" \
    -d '{"action":"getConfig"}'
  ```

## 数据与文件格式

```text
<vault>/
├─ purpose.md                 目标、范围、关键问题
├─ schema.md                  由 ontology.yaml 生成，勿手改
├─ notes/                     Obsidian 唯一挂载点；人类笔记 + Agent 受管块`
├─ sources/<内容哈希>/         新摄入副本，不覆盖旧版本
├─ raw/sources/               可选旧目录：仅兼容读取，不由新库创建
├─ wiki/
│  ├─ index.md                紧凑导航（类别计数 + 代表页）
│  ├─ index.full.md           完整目录（不注入 Agent）
│  ├─ entities/ concepts/ ...
└─ .wiki/
   ├─ ontology.yaml           本体唯一真相
   ├─ notes-policy.yaml       递归目录/文件通配规则、忽略项与自定义类别定义
   ├─ notes/<noteId>/         笔记索引与块所有权注册表
   ├─ ontology-proposals/     提案
   ├─ claims/YYYY/MM/*.jsonl  断言（append-only）
   ├─ entities.jsonl          实体（同 id 追加最新记录，读取取最新）
   ├─ search-index.json       可重建
   ├─ ingest-progress/        断点
   ├─ jobs/                   批量任务状态
   ├─ review/                 审阅队列与冲突
   ├─ cost-ledger.jsonl
   └─ config.json
```

PDF 直读产物约定：

```text
原 PDF 保持原位；
文本层按页提取 → 在内存/临时目录构建 pageMap；
低文本页临时 PNG → DSH 图片附件（随抽取块发送）；
临时目录用后即删，不写入 notes/**/temp，也不生成缓存 Markdown。
```

`.scroll.html` 直读同样不生成缓存：直接使用尾部 ZIP 里的 `article.md` 与 `manifest.json`，不做 HTML→Markdown 转码。

断言记录示例：

```json
{
  "id": "clm_01J...",
  "s": "ent_react",
  "p": "depends_on",
  "o": "ent_vite",
  "q": {"version": "5"},
  "ev": [{"src": "sources/0123456789abcdef/x.md", "locator": "§3.2", "quote": "……", "hash": "..."}],
  "t": {"valid_from": "2024-01", "valid_to": null, "asserted_at": "2026-11-29T...", "last_verified_at": "2026-11-29T...", "verify_after": "2027-05-29"},
  "conf": 0.82,
  "status": "asserted",
  "modality": "fact",
  "source_class": "literature",
  "supersedes": [],
  "derived": null,
  "pages": ["concepts/react.md"]
}
```

## 测试

```bash
# 一键运行（package.json 的 npm test）
npm test

# 单元测试
node --test src/core/__tests__/*.test.js

# 分阶段验收
node scripts/m0-seed.js
node scripts/m1-seed.js
node scripts/m2-seed.js
node scripts/m3-seed.js
node scripts/m4-seed.js
```

当前基线：448/448 单元测试（`npm test`）；其中原 M0–M4 的 45 项保持通过，新增四层目录、notes 分类/索引、块所有权、时间模型、Studio 页面、同步取消、台账基线、管家开场白、递归通配规则、Agent 批量/子代理流程、模型解析/配置、LLM 瞬态重试、进度文件名哈希、去重索引、共享增量状态、批写/增量渲染、PDF 直读与页码证据、Scrollcase 包内 article.md 直读、供应商并发调度、DSH 0.4 预设兼容性、yaml-lite Unicode 键与原子本体写入、client 可选注入测试。

轻量 Obsidian 副本演练（源库只读，目标库必须不存在）：

```bash
node scripts/p1-light-rehearsal.mjs "<源Obsidian目录>" "<全新测试库目录>"
# 对已运行的 DSH 做 Host/Studio 冒烟；结束自动恢复原 activeVault
node scripts/p1-host-smoke.mjs "http://127.0.0.1:<port>" "<轻量测试库目录>"
# Studio 设置接口：认证、同源、模型保存与恢复原配置
node scripts/studio-settings-smoke.mjs "http://127.0.0.1:<port>"
# Studio 摄入：认证、同源、白名单、真实队列启动（预登记哈希使源安全跳过，不调用模型）
node scripts/studio-ingest-smoke.mjs "http://127.0.0.1:<port>" "<轻量测试库目录>"
```

本机 v0.4.0 验收：32 个文件 / 0.48 MiB，原件哈希逐一保持一致；22 篇有效笔记建立稳定 note_id，4 个根文件排除，未匹配目录告警，Clippings 缺失容错。

v0.4.1 设置验收：读取到 21 个 DSH 模型，临时更换默认模型后共享配置同步生效；缺 token / 错误 Origin 均为 403，测试结束已恢复原设置。

v0.4.2 摄入验收：86/86 测试；真实队列启动并完成（2 个源含 notes 直读均安全跳过、0 次模型调用）；缺 token / 错误 Origin / 越界路径均被拒绝；Studio 摄入页用真实库渲染确认（81 篇笔记候选、根目录草稿提示、模型选择与队列面板）。

v0.4.3 修复验收：92/92 测试。① 勾选候选不再重置滚动条（改为原地更新勾选状态）。② 解析器容错代码块/散文包裹的 JSON；抽取提示禁止代码块。③ **0 条断言不再被记为“已完成”而跳过**，重跑会真正调用模型。④ 任务带诊断（解析几条/闸门拒几条/原始输出样本），界面显示 0 条警示。在真实库 `D:\桌面\test111` 用可达模型重跑此前被跳过的源：解析 12 条、落库 10 条、生成 23 个实体页与索引；默认 lm-studio 不可达时明确报“失败/可重试”而非静默跳过。

v0.4.4 图谱验收：92/92 测试。右侧栏默认改为概览+类型图例，「怎么看这张图」折叠；点击节点经 `graph-node` 显示相关节点/本体关联/断言与笔记片段/页面路径，修复了重复追加详情的竞态；支持 `?node=<id>` 深链。真实库截图确认默认态与选中态。**点击失效根因**：拖拽用的 `setPointerCapture(svg)` 会把 click 事件重定向到 svg，节点 click 监听收不到；改为在 pointerup 按「按下节点且位移<5px」判定点击（空白处轻点则取消选中）。需刷新已打开的图谱标签页生效。

v0.4.5 界面验收：92/92 测试。DSH 主面板改为启动器（仅顶部按钮，移除内嵌搜索/库输入行/页签；设置+高级功能 → 打开工作台）；快速检索独立页未搜索时搜索框居中、无灰字占位、无底部提示，搜索后置顶；工作台新增「管理」（审阅接受/驳回/延后 + 本体批准/驳回）与「设置→知识库」（切换/移除/添加初始化库），人工审批与库管理不丢失。截图确认管理页与设置库管理渲染。

v0.4.6 验收：92/92 测试。主面板移除与工作台重复的「＋ 开始摄入」，「打开工作台」改蓝色主按钮；恢复库路径行并拆分为【新建】（初始化空白文件夹）/【打开】（直接打开已建库）/【切换库】；快速检索标题真正居中（打开方式选择移到下方独立居中行）；检索结果富化——实体显示类型/相关断言数/别名+页面可读摘录，断言显示主谓宾句子+状态/置信/证据，页面显示去除 frontmatter/注释/markdown 记号后的可读摘要，不再展示原始代码或配置文档。

脚本会把测试库写到 `D:/桌面/AgentWorspace/llm_wiki优化/.m*-test-vault`（按本机路径可改）；不会修改正式 vault。

### 单独调试图谱页

图谱页不依赖真实 vault 也能验证交互：

```bash
npm run graph:harness
# 打开 http://127.0.0.1:59390/__dsh-llm-wiki/graph
```

它用 30 个假实体起一个最小 HTTP 服务，页面代码与生产完全一致，适合改完 `src/host/graph-page.html` 后先看效果。

## 设计边界

- **不走全量 OWL 推理机**：只做受限子集校验、闭包与一致性检查；语义裁决交模型并记录为断言。
- **不自动合并、不自动删页**：合并只出提案。
- **不替代 Obsidian**：页面仍是标准 Markdown；插件只接管写入与体检。
- **图谱在浏览器页里渲染**：服务端只出实体/关系与初始坐标，页面内做力导向细化；DSH 面板内不自绘图，避免滚轮/拖拽被外层容器争抢。
- **库列表可移除但不动文件**：`removeVault` 只改配置里的 `vaults`，当前活动库禁止移除。
- **预览不是 DSH 原生右栏**：是插件内右侧抽屉，避免依赖未公开的右栏 API。
- **单用户本地优先**：没有账号、云同步、多租户。

## 故障排查

| 现象 | 排查 |
|---|---|
| 侧栏没有入口 | 插件是否启用；`main` 与 `sidebar.panellist` 的 key 是否一致；刷新 GUI |
| 顶部没有「Wiki 搜索」 | `topTools` 是否加载；插件重载后刷新页面 |
| 搜索无结果 | 重建索引；确认当前库路径 |
| 点击结果打不开 | 重建索引；设置里打开方式是否为「不打开」 |
| 摄入报模型错误 | 检查 DSH 模型配置；部分模型只接受默认温度 |
| 摄入中断 | 查看「摄入」页任务状态；同源重新发起可续跑 |
| PDF 直读失败或提示缺依赖 | 安装 `pymupdf`；多 Python 环境用 `DSH_WIKI_PYTHON` 指定；确认 Python 能 `import fitz` |
| 某类 `.json` / `.py` 文件仍在候选里 | 到 Studio「笔记与分类」添加并保存忽略规则（如 `*.json` → `excluded`、`*.py` → `excluded` 或 `**/*.json`）；保存后重新扫描/预览确认 |
| 自定义类别不生效或没有筛选 | 确认规则类别拼写与默认类别；保存后在预览/笔记索引里重扫；除 `excluded`/`technical` 外自定义类别都会按笔记处理 |
| Agent 摄入 PDF/.scroll.html 仍返回 `workerTasks`、没有 `jobId` | 确认运行的是 v0.2.9+ 且已重载插件；PDF 与 .scroll.html 应直接返回 jobId。若是 EPUB/Office 等其它格式，则由 worker 按格式灵活读取，必要时写 `notes/` 正式笔记后再入队 |
| 图谱为空 | 需要实体间的断言；字面量不进图 |
| schema.md 被覆盖 | 预期行为；改 `ontology.yaml` 后重新生成 |
| 端口变化后 API 404 | 用当前 GUI 端口；路由为 `/__dsh-llm-wiki/api-v1` |

## 文档

- [用户手册](docs/USER_GUIDE.zh.md) — 零基础概念、安装、配置、逐步操作
- [首次使用 Agent 预设](docs/FIRST_RUN_AGENT.zh.md) — 管家开场协议、Library=工作区、leader/worker 与多模态/目录规则工作流
- [架构与方案](docs/ARCHITECTURE_V2.zh.md) — 四层架构、P1–P3 方案、未来计划（未知网/知识自进化）
- [参考项目融合方案](docs/REFERENCE_FUSION.zh.md) — Corpus2Skill / sirchmunk / LENS 可借鉴技术与非破坏性融合路线
- [LangExtract 评估](docs/LANGEXTRACT_EVALUATION.zh.md) — 引文对齐价值、隔离探针、中文/坐标坑与可选 Python worker 边界
- [P0 测试计划](docs/P0_TEST_PLAN.zh.md) / [P0 基线报告](docs/P0_BASELINE_REPORT.zh.md) — 检索质量与成本基线（已通过，后续优化须与之 shadow 对照）
- [插件详情](docs/DETAIL.md) — DSH 插件页展示文案

## 版本里程碑

| 版本 | 里程碑 |
|---|---|
| v0.4.6 | 四层架构稳定基线：断言即真相、本体闸门、Studio 工作台、图谱与检索可用 |
| v0.5.0 | 长文二阶段提炼压缩、本体规则自动关联、知识健康三扫描、哈希去重摄入 |
| v0.5.1 | 实体噪声治理（防数字/日期伪实体 + 提案式清理）、图谱回退干净样式 + 文本化知识健康选项卡、参考项目融合方案与未知网愿景 |
| v0.5.2 | 审阅队列人话化（三段说明/悬停详情/状态页签/历史/即时反馈）、审阅状态合并缺陷修复、健康色块降饱和 |
| v0.5.3 | P0 检索基线首跑：修复快查打分退化与导航污染两个真实缺陷，测试台独立审查后 11 项门槛全绿 |
| **v0.6.0** | **P0 验收里程碑（大版本提交）**：基线固化为可复跑测试台（`npm run p0:prepare / p0:run`），检索质量与成本有了对照锚点；P1（缺口台账/未摄入证据旁路/索引瘦身/实体类型判定）自此启动 |
| **v0.7.0** | **P1 完成**：缺口台账（问题—原子要求—证据覆盖，零 LLM）+ 原文旁路（只读/标记/硬预算）+ 索引 v4（只落盘页面派生物，存储比 2.57×）+ 实体类型判定（谓词闸门感知，旧库零回归）；基准扩至 15 项门槛全绿，Hit@5 1.00 / MRR@5 0.913 |
| v0.7.1 | 修复图谱加载/节点详情重绘误删右侧知识健康页签；新增真实渲染回归测试，四个页签常驻 |
| **v0.8.0** | **P1.5 完成**：文档树/全局字符区间 + 内容寻址摄入缓存（cold/warm/版本失效/损坏降级）+ 引文对齐分级；shadow RRF 32 问对照（融合 MRR 0.768 < 基线 0.913）后明确不上线；16 项基准门槛全绿 |
| **v0.9.0** | **P2 完成**：结构 watcher（默认零 LLM）+ 手动段落增量同步 + reverify/retract 提案 + changeset/events/seq + render-stale + Studio 变更列表；安全文本撤销严格校验 base/哈希/路径，不自动回滚既有断言或本体 |
| **v0.10.0** | **工具扩展 + 融合 P2 完成**：新增 wiki_verify/wiki_diff/wiki_compact（契约 13→16）；P2-6 主题树导航（可重建派生物、与语义边分表、抖动 fallback）+ P2-7 查询侧缓存（hard/soft，绝不缓存最终答案，原文永远重读）+ P2-8 技能蒸馏导出（五要素+版本标注，不写回 claims）；Studio 新增「主题导航」页；新鲜度默认 note 180/literature 730/reflection 90 天；291 测试、16 基准门槛全绿 |
| **v0.11.0** | **P3 完成**：新鲜度设置页三字段；archived 断言/实体排除出渲染、index.md 与快查（无 archived 库零变化）；熵指标（stale/重复实体/孤儿页/周变更量）+ 周趋势（历史熵不虚构）；迁移工具（先备份、复制不移动、幂等、失败即停）+ 轻量副本演练 13 项全过 + 迁移手册；Studio 同步健康新增知识演化与旧库迁移卡片；305 测试、16 基准门槛全绿 |
| **v0.11.1** | **两个 Studio bug 修复**：①「同步全部待同步笔记」增加真实进度条（Host 内存记进度、Studio 每秒轮询，显示已完成/总数、当前笔记、失败数），无待同步时按钮保持禁用并常驻「0 篇待同步」说明；②摄入清单与摄入跳过统一口径（`isSourceSettled`：内容哈希未变且上次摄入产出的断言>0），修掉「清单里能选、一摄就跳过」——上次 0 条断言的源标「上次 0 条，可重试」并真正重跑；311 测试、16 基准门槛全绿（Hit@5 1.00 / MRR@5 0.913 不变） |
| **v0.11.2** | **摄入 0 条断言误报修复**：定位到推理模型把 maxTokens 全烧在 `reasoning-delta` 上、零 `text-delta`，导致空文本被当成 0 条「完成」并误报解析/模型能力；抽取改为自动选最低推理档 + 预算 8192、只有推理时加预算重试一次（仍失败抛 `LLM_NO_ANSWER` 可操作错误）、散文/坏 JSON 带上下文修复重试、支持 `{"claims":[]}` 显式空块、告警与台账给出尝试次数/输出类型/推理字数/finish 原因；提示词加 JSONL 小样本与严格格式约束，prompt 版本 p16.1 使旧缓存失效；320 测试、16 基准门槛全绿 |
| **v0.11.3** | **两个可见性 bug 修复**：①主题导航 stale 判定统一口径（`navigationClaimsHash` 只算活跃断言，构建与读取共用），重建后刷新不再误提示「建议重建」，历史/归档断言变化不再让导航失效；②摄入队列计数实时化（每完成一项就刷新 done/skipped/failed，卡片显示「已完成 x/y · 运行中 r · 失败 f」）。322 测试、16 基准门槛全绿 |
| **v0.12.0** | **审阅解读 + 重复断言合并 + 图像随笔记**：①审阅队列打开时自动为缺失缓存的前 2 条生成 AI 解读（确定性事实 = canonical 名/证据引文/冲突对象/影响范围 + 一次 LLM 生成「是什么/为什么/建议」，按 payload 哈希缓存，失败回退静态话术）；②压缩扫描新增 `merge_duplicates` 提案：保留最早一条、证据合并、置信度取高，其余转 archived，人工接受后执行、幂等可撤销；③笔记内 `![[...]]`/`![](...)` 本地图片在模型支持 image 输入时随块发送，非多模态/超限/缺失只告警；被笔记引用的图片不再单列「需要先转换」。332 测试、16 基准门槛全绿；PDF/PPT 一键派 Agent 转换待排期（v0.12.2） |
| **v0.12.1** | **审阅队列交互改造**：①管理页改滚动懒加载（三个页签每次 10 条，滚到底自动追加下一批）；②AI 解读改为「视口触发」——卡片进入视口才进后台顺序队列逐条生成，页面轮询状态并原地补徽章，不再一次生成一批；③新增多选模式，支持批量接受/驳回/延后（驳回可统一填原因）；④驳回原因改为可选 + 快捷原因（证据不足/重复提案/误报/暂不需要），留空写默认说明，审计链仍保留。333 测试、16 基准门槛全绿 |
| **v0.13.0** | **研究层 + 文档代转**：①插件内部检索层（不注册 DSH provider）——默认 DSH 自带 deepseek/Tavily，外部 searxng/brave/bocha/metaso/firecrawl 按 key 自动降级，felo 文档不可达暂未接入；结果统一 `untrusted`、去重、超时/条数上限；②U深研重型深研（create_task/query_task、预算硬上限与二次确认、任务历史、报告落 `sources/<hash>/` 不可信、断言只入审阅队列）；③Studio「研究」页 + 设置页凭据（DSH credentials，不落配置）；④「需要先转换」支持一键派 Agent（强制分段读取，运行时不允许则降级为可复制指令）。344 测试、16 基准门槛全绿 |
| **v0.13.1** | **Host 服务访问修正（实测驱动）**：Host 插件上下文不暴露 `web`/`credentials`/`agents`/`subagents`——①检索改为借道 DSH 已注册工具（`web_search` / `tavily_search`，实测 Tavily 返回 3 条真实结果）；②凭据优先 DSH credentials，不可用时回退本机 `0600` 密钥文件（设置页可写/清除，不回显明文）；③文档代转实测 `agents/subagents` 不可用 → 明确降级为可复制指令（分段读取提示词仍生效）；345 测试、16 基准门槛全绿 |
| **v0.14.0** | **研究 Agent（统一任务流）**：新增 `wiki_research`（契约 16→17，start/round/status/archive/propose）——研究不是内置搜索，而是 **Agent 自己用 DSH 检索/抓取做自主多轮循环**，插件只负责记账；归档 = `notes/inbox` 可读笔记（untrusted）+ `sources/<hash>` 原始证据 + 断言只入审阅；U深研与 Agent 循环共用同一任务/归档/提案模型（`backend=agent|unifuncs`，预留 Host 侧后台研究接口）；Studio 研究页改为任务中心；配套技能 `wiki-research-agent`。349 测试、16 基准门槛全绿 |
| **v0.15.0** | **插件内子智能体（绕过 Host 无 agents 的限制）**：新增 `mini-agent`（LLM 工具调用循环）+ `doc-converter`——PDF/PPTX/DOCX/EPUB 本地 Python 抽取文本，模型分段阅读后写入 `sources/<hash>/`；Studio「需要先转换」改为一键自动转换，并新增「全部自动转换」批量队列；不创建 DSH 会话、不占 DSH 子代理。修复转换/归档路径显示：一律报告绝对路径，不再输出会话内会按 cwd 解析的相对链接。实测 40 页 PDF 自动转换产出 152 KB / 63 个标题、5 分钟；354 测试、16 基准门槛全绿 |
| **v0.15.1** | **研究页重做（对齐 llm_wiki 参考实现）**：移除独立检索栏，研究任务与重型深研合并为**单一入口**（问题 + 后端选择：Agent 多轮 / U深研 重型，U深研参数折叠显示）；任务改为可展开卡片（预算/轮次/来源/笔记/报告/错误），按钮全部可用：打开笔记报告、生成提案、重新研究、轮询、取消、删除；新增 `researchCancel` / `researchDelete`（墓碑，列表即时移除，保留已归档文件）；355 测试、16 基准门槛全绿 |
| **v0.17.0** | **研究队列与命名修正**：笔记改用问题原文命名（非法字符替换，任务 ID 放 frontmatter；重复问题覆盖并告知）；移除「生成提案」「轮询」「开始研究」按钮——归档后自动提案、U深研 自动轮询；发送即入队，单工作线程按创建顺序逐个执行，状态持久化（重启恢复未完成）；新增「清空」（弹窗选清除所有/清除已完成）与「全部重启未完成」；U深研 u3/u3-pro 仅在选择重型模式时出现，Agent 模式改为选检索工具；笔记/报告面板可收起；358 测试、16 基准门槛全绿 |
| **v0.16.0** | **研究改为 WebUI 直接后台执行**：`research-runner` 把 mini-agent 扩展到研究——点「发送」后插件内自动完成 检索→读页→记账→归档（不再要求“对 Agent 说继续研究 <taskId>”）；U深研 创建后后台自动轮询；任务卡 2.5s 实时刷新进度（phase/步数/轮次）；表单收成 输入框 + 模式下拉 + 发送，预算/U深研参数进「高级」；按参考实现补「开始研究/重新研究」。实测：GRPO/PPO 问题 1 轮 3 来源、约 30 秒归档出 7.7KB 带引用笔记；358 测试、16 基准门槛全绿 |
| **v0.18.0** | **P4 第一阶段：未知问题地图**：Studio 新增「未知网」，统一结构/语义缺口、问题台账、研究任务与审阅状态；稳定 `questionId/gapIds/proposalIds` 贯穿任务、笔记和提案；Host 关联入队去重，归档≠解决，人工接受后按当前活跃断言重算覆盖；语义扫描显式花模型，普通刷新零 LLM；维护型缺口不盲转外部研究；364 测试、16 基准门槛全绿；完整自进化闭环留待后续确认 |
| **v0.18.1** | **Studio 交互修正**：①「清空」中「清除所有」也只删终态任务，排队/进行中/U深研 pending 一律保留，不再取消或中断；删除前重读状态，避免清理期间新启动任务被旧快照误删；②深度研究（Agent）与重型深研（U深研）的高级设置整组互斥，修掉 `hidden` 被 `.toolbar{display:flex}` 覆盖导致 u3 模型和检索工具同时出现；③高级设置所有输入补字段名（最大轮数、最多来源、检索工具、U深研模型、最大深度、Token 预算、输出长度、计划审批）；④左侧导航改为首页→开始摄入→知识空缺→深入研究→人工审阅→同步健康→笔记与分类→主题导航→新手引导→设置；⑤设置页顺序改为知识库→外部检索与深研 Key→其余设置；365 测试、16 基准门槛全绿 |
| **v0.18.2** | **研究提案接受修复**：修复审阅队列「研究提案 → 接受」报 `ev[0].hash 必填`。①新提案生成时对真实报告/笔记计算 `hash`（16 位）与 `version_hash`（完整），并记录 `research.sourceRel`；②旧提案接受时按 `ev.src`、关联任务笔记/报告回填；原笔记已删除但 `sources/` 有同名 `-N` 副本时，用引文重合度定位真实副本并改写 `src`（保留 `original_src`）；③无法核验真实来源时明确拒绝、提案保持待处理、绝不写半条断言；④研究提案的 `s/o` 是 canonical 名，接受时复用已有实体，缺失的按摄入规则建档，避免 hash 修好后继续报“实体不存在”；366 测试、16 基准门槛全绿 |
| **v0.19.0** | **P4 第二阶段：知识边界扩展（手动版）**：知识空缺页新增「扩展知识边界」。①先刷新页面/索引/导航与问题覆盖，再从「自上次扩展以来的新接受断言、未覆盖原子要求、结构缺口」生成后续问题；②默认规则候选零模型，可选模型深扫且每次确认费用；③默认最多 5 个新问题 / 3 层推导，UI 可调并持久化到当前库；④问题记录来源、父问题、照亮断言、扩展批次与深度；⑤扩展历史 append-only，可查看生成/去重/登记数量与停止原因；⑥达到上限、无新输入、全部重复或模型失败即停止；失败零问题写入、不推进基线；⑦扩展不自动发起研究、不写断言、不接受提案；17 工具契约不变；371 测试、16 基准门槛全绿 |
| **v0.1.0** | **私用解耦第一版（独立版）**：Profile 定义领域/本体/分类/抽取规则；新增 `profile.js`、通用与咖啡预设、咖啡 7 篇示例；Studio 新增「知识库设定」向导、试抽取、导入导出、自然语言 Agent 草案；摄入提示词动态读取 Profile；修正 `default=note` 时未命中目录被误排除；不包含任务 2 的导出/冻结分享/加密/时效。379 测试、16 基准门槛全绿 |
| **v0.1.1** | **知识库设定收口 + 目录规则**：初始化向导只在新库自动出现，保存后从主导航移除；后续修改移到「设置 → 高级」，并强制「警告 → 差异 → 手敲确认句」。笔记与分类新增 glob 规则编辑器，支持 `*`/`?` 与逐条 `authority`/`freshnessDays` 覆盖；Agent 只生成草案不写盘。381 测试、16 基准门槛全绿 |
| **v0.1.2** | **Studio 体验版**：当前知识库移到首页顶部；移除旧首页宣传栏；第三次确认按钮未输入正确时变灰禁用；人工审阅空态重复叠加修复；设置改动自动保存并 toast；新手引导扩为使用百科（项目/目录/断言/本体/流水线/规则/审阅/FAQ/术语）；Studio 视觉重做为暖纸、墨绿、衬线标题的知识工作台。381 测试、16 基准门槛全绿 |
| **v0.1.3** | **界面微调**：首页知识库与统计卡间距加大；设置页顶部自动保存说明栏移除；新手引导改为全宽横目录，内容区扩大约 40%；FAQ 默认展开并保留折叠三角、增加 ✦ 标记；Obsidian 关系改为“向下兼容、共生互补”的明确表述。381 测试、16 基准门槛全绿 |
| **v0.1.8** | **管家自动启动 + 模型/审阅 UX**：选中预设的新会话由 Host 自动唤醒首轮（不自动建会话）；移除插件级「默认模型」，摄入/同步/AI 解读均需当次选择模型；AI 解读改为默认关闭的开关，开启后按视口每批最多 10 条；审阅卡片把 claim ID 翻成实体与关系名，重复关系给出证据/置信度对照。381 测试 |
| **v0.1.9** | **库 = 工作区 + DSH 0.3 兼容**：Agent 工具优先跟随当前会话工作区（人工固定 > 会话工作区 > 全局 activeVault），新增 workspace-vault 纯函数与测试；DSH v0.3.0-rc.3 的 WebServer 路由默认要求 DSH 登录身份，Studio/图谱外部页面改为显式匿名准入并由插件随机 token 校验，图谱地址与请求自动携带 token，api-v1 保持 DSH 认证。387 测试 |
| **v0.1.10** | **Studio api-v1 兼容修复**：Studio 的 `dshApi()` 统一携带 `x-wiki-studio-token`，`api-v1` 对合法 Studio token 显式匿名准入、其余请求仍走 DSH 认证；修复 DSH 0.3 下「知识空缺 / 深入研究 / 人工审阅 / 主题导航」因 `unauthorized` 纯文本导致的 JSON 解析错误。390 测试 |
| **v0.1.11** | **旧版知识库兼容**：没有 `.wiki/profile.json` 但已有旧版本体、笔记分类策略或摄入数据的库，只读合成「沿用旧版配置」的 Profile，不再被 Studio 初始化向导和管家误判为未初始化；摄取上下文使用实际旧版本体与分类规则；保存修改仍需强确认。391 测试 |
| **v0.1.12** | **同步停止按钮**：【同步健康】新增「停止同步」，运行时取消当前模型请求并在笔记边界停止；未完成笔记保持 dirty，不写 failed changeset，已完成的保留；新增 cancelNoteSync API 与取消回归测试。395 测试 |
| **v0.1.13** | **同步健康避免全库重算**：对「已通过 source_ingested 摄入、内容哈希与台账一致、但尚无 sync.json」的旧笔记，程序化补建同步基线（0 次模型调用）；真实修改 / `source_stale` / 无台账笔记保持 dirty 进入增量同步；new-wiki 实测 576 篇待同步降为 3 篇。397 测试 |
| **v0.1.14** | **管家开场白条件**：选择「LLM Wiki 管家」预设时先检查工作区是否有有效 Profile（含旧版库合成的 Profile）；已有初始化 wiki 仓库则不发开场白，保持 DSH 原始对话框；未初始化工作区仍触发，重复选择不再重复开场白。402 测试 |
| **v0.1.15** | **README 定位与理念**：补充对卡帕西 LLM Wiki 理念与 nashsu 版实现的肯定、同类系统常见挑战的委婉说明、LLM Wiki Plus 的改良做法与 DSH 技术基底介绍；不改变运行时代码。402 测试 |
| **v0.1.16** | **摘要链接与 lint 修复**：规范化 digest 中的 wikilink；`wiki_lint` 接受指向笔记的合法链接，减少误报断链。405 测试 |
| **v0.1.17** | **续跑与材料缓存**：修复摄入续跑从断点恢复已抽取 claims；新增 `temp/<原始材料名>/` 转换缓存约定并让摄入候选优先复用；`wiki_ingest_batch` 开始支持 `notes/` 路径。 |
| **v0.1.18** | **后台 runner 与 OCR 脚本**：加入脱离插件的后台 runner 与扫描 PDF OCR 兜底脚本（v0.1.19 已移除独立 runner，改由插件持久队列承接）。 |
| **v0.1.19** | **Agent 直接接管摄入 + 子代理分派**：①管家预设补齐 `subagent`、`subagent_fork`、`send_message`、`team_task_*` 等 DSH 委托工具，Agent 可调度子代理/Agent Teams 分批处理；②`wiki_ingest_batch` 直接接收 `notes/`、目录与 PDF/EPUB/.scroll.html 材料，自动转换并复用 `temp` 缓存、随后进入持久队列；③`wiki_jobs` 新增 `wait` 与每 10 个一组的进度摘要；④系统提示词明确禁止用 terminal/curl 操作 Studio 接口或另写后台摄入脚本。417 测试 |
| **v0.1.20** | **Leader/Worker + 多模态材料链 + 递归通配目录规则**：①管家 persona/系统提示明确 leader 角色：规划、分派 worker、验收、排查异常与重试；轻量任务直接执行；②`wiki_material` 新工具：单材料多引擎转换、PDF 页面渲染成 PNG 供 `read_image` 调用多模态模型、`save_markdown` 回写 temp 缓存；`prepare-material-cache.py` auto 增加按需的 `opendataloader-pdf` 引擎（需 Java 11+ 与 pip 安装），EPUB 增加 ziphtml 兜底和图片提取；③目录规则递归覆盖整个 notes/，支持 `**`、任意层文件名通配忽略（`*.json`/`*.py` 等）与自定义类别；Studio 类别改为可输入 datalist、默认类别可自定义、Agent 草案与摄入候选/规划/索引同步遵循；④保留 420 测试全绿 |
| **v0.1.21** | **PDF 页面渲染 Python 探测修正**：`wiki_material render_pages` 改为只选择能 import PyMuPDF（fitz）的 Python，避免多 Python 环境命中无 fitz 的解释器。420 测试全绿 |
| **v0.1.22** | **README 全面对齐**：仅文档与版本号更新——补充可选 Python 材料转换依赖（markitdown/PyMuPDF/RapidOCR/OpenDataLoader PDF + Java 11+）、Leader/Worker 工作流与 18 个工具清单（含 `wiki_material`/`wiki_research`）、【笔记与分类】递归通配忽略与自定义类别、材料缓存/多模态兜底流程、配置字段与故障排查；不改变运行时代码。420 测试全绿 |
| **v0.1.23** | **长进度文件名哈希**：进度文件名过长触发 Windows `MAX_PATH` ENOENT 时改用哈希名，避免断点/续跑写入失败。 |
| **v0.1.24** | **LLM 瞬态错误自动重试**：网络/配额类瞬态错误自动退避重试，减少批量摄入因瞬时故障整批失败。 |
| **v0.1.25** | **`ingestModel` 备用默认模型 + `syncMode` 去重索引**：新增 `settings.ingestModel`（无会话上下文时备用，解析优先显式传参/会话模型/DSH 默认）；`syncMode` 去重改为每次摄入只构建一次索引（仅优化“重复跳过”分支；新断言路径全扫在 v0.2.0 根治）。 |
| **v0.1.26** | **摄入默认动态跟随会话实时模型**：未显式指定时跟随发起会话当时使用的模型，入队时固化到 job，后台执行/续跑沿用；`settings.ingestModel` 降级为无会话上下文时的备用值；Studio 与测试同步更新。430 测试全绿 |
| **v0.1.27** | **README 同步 v0.1.26**：更新版本摘要与功能说明（模型跟随/容错/syncMode），补充 v0.1.23–v0.1.26 里程碑与 430 测试基线；仅文档与版本号，不改变运行时代码。430 测试全绿 |
| **v0.2.0** | **增量写入内核 + Worker 执行模型重构**：①共享 `VaultState`（claim/实体索引、write-through、互斥写、缓存失效）与 `assertMany` 批写/批级 changeset、增量渲染/关系/搜索索引/实体追加，根治每断言 O(N) 全扫的 O(N²) 写入；②`wiki_ingest_batch` Agent 默认 `materialMode=worker`，未缓存复杂材料返回 `workerTasks` 而非自动入队；worker 用 `analyze → convert/render_pages+read_image → save_markdown（可 append） → 提交缓存` 亲自执行，不设监控型 worker；③`settings.maxProviderConcurrency` 与供应商感知调度隔离同通道 TPM 挤兑；④WebUI/旧 `materialMode=auto` 行为兼容，旧磁盘格式无需迁移。439 测试全绿 |
| **v0.2.1** | **队列取消修复**：`IngestJobQueue.save()` 写盘前合并磁盘上的 `cancelRequested`，运行中批次的进度写回不再冲掉 `cancel()` 的取消标志与已取消排队项；项目间检查与 `INGEST_CANCELLED` 捕获同步内存标志，终态一致。新增回归测试（运行中取消后进度写回不复活排队项）。440 测试全绿 |
| **v0.2.2** | **输出中断检测**：`llm-adapter` 新增 `isTruncatedFinishReason`，抽取/大纲/压缩阶段检测 `finish_reason` 截断并抛 `LLM_OUTPUT_TRUNCATED`（不重试）；压缩阶段截断从「静默回退」改为显式失败，避免不完整输出标记成功。新增 2 个回归测试。442 测试全绿 |
| **v0.2.3** | **本地模型适配**：`makeIngestLlm` 在抽取阶段优先使用模型声明的 `off` 推理档（关闭长思考），其他阶段仍按最低档；流超时默认 180s→600s 并支持 `opts.streamTimeoutMs` / `WIKI_INGEST_STREAM_TIMEOUT_MS` 覆盖。新增 1 个回归测试。443 测试全绿 |
| **v0.2.4** | **预算跟随模型能力**：`makeIngestLlm` 的抽取/压缩预算默认取 `resolveModelInfo().defaultMaxTokens`（上限 1048576，无声明回落 8192），并修正大预算下的推理重试预算公式；避免本地模型 128k 输出能力被插件 8192 写死截断。新增 1 个回归测试。444 测试全绿 |
| **v0.2.5** | **DSH 0.4.0-rc.1 兼容修复**：移除预设中已删除的 `@deepseek-ai/dsh-workflow-ptc` 与 `@deepseek-ai/dsh-tool-workflow` 及旧 `workflowEngine` isolate 分组，按 DSH 0.4 标准预设改为直接挂载 subagent 工具并补充 `progress-updates`；修复管家预设 `never started` 报错。444 测试全绿 |
| **v0.2.6** | **移除本地自动转码**：删除 `wiki_material convert` 与本地转换引擎/子智能体、`wiki_ingest_batch` 的 `materialMode=auto`/`engine` 及宿主队列材料自动转换；未缓存材料统一返回 `workerTasks`，仅保留 worker 原始材料读取链路（`analyze` / `render_pages` / `save_markdown`）。441 测试全绿 |
| **v0.2.7** | **两个 GitHub issue 修复**：① issue #2——yaml-lite 裸键支持 Unicode，特殊键用双引号写出并解析裸键/单双引号键（含行内对象），只在引号外识别 `#` 注释，双引号值用 JSON 反转义，保留字/数字形字符串写出时加引号；`writeOntology` 写前回读校验并写临时文件后原子 `rename`，失败清理临时文件且不覆盖旧本体；② issue #1——client 仅必需注入 `slots`，`topTools` 改为可选服务访问（`ctx.get` / `window.__dshTopTools` 兜底），DSH 0.3.0-rc.5 下不再 waiting for activation。新增 6 个回归测试，448 测试全绿 |
| **v0.2.8** | **PDF 直读、移除缓存机制**：删除 `material-cache.js` / `material-converter.js` / `prepare-material-cache.py` / `material-cache` 测试与 `wiki_material` 工具；`wiki_ingest_batch` 的 PDF 直接入队，队列读取原 PDF 文本层，低文本页临时渲染页面图并转为附件，证据以原 PDF 路径 + `p.N` 页码落库；`notes/**/temp` 旧缓存被忽略；其它复杂材料改由 worker 读取原文件并写 notes 正式笔记；新增 PDF 直读与队列测试。447 测试全绿 |
| **v0.2.9** | **.scroll.html 直读与格式灵活策略**：`.scroll.html` 直接读取尾部 ZIP 内 `manifest.json` / `article.md`，不做 HTML→Markdown 转码、不写缓存；候选/规划/队列/Studio 识别 `scroll` 直读项；其它格式不强制转 Markdown，由 worker 按格式灵活读取、优先保证信息完整性；新增 Scrollcase 包读取测试，448 测试全绿 |
| **v0.1.7** | **修复预设加载**：`tool-fs-search` 补上必填 `sampleOverCapGlobResults: false`，解决「LLM Wiki 管家」选择时报 `invalid config`。381 测试 |
| **v0.1.6** | **LLM Wiki 管家预设**：`cordis.patch.yml` 注册可选 Agent 预设 `llm-wiki-steward`（order 94），包含人格、指令、时间、文件、搜索、待办、Web 与压缩；只在新会话中手动选择，不自动创建会话，不触碰 dsh-master 总管。381 测试 |
| **v0.1.5** | **使用反馈修复**：首页摘要改内存+磁盘缓存并后台刷新；默认模型选择跳过无模型 provider（修复 Agent 摄入/同步全批失败）；摄入锁定只盖输入框；新增临时忽略列表；图谱支持全部节点、布局缓存、四参数调节与节点拖动；审阅新增「生成 AI 解读」按钮。381 测试、16 基准门槛全绿 |
| **v0.1.4** | **新手引导版式回退并居中**：左侧浮动目录恢复；主内容不再全屏铺满，最大 1680px 的居中工作区、1380px 正文，保留适度留白；FAQ 默认展开、首页间距、设置自动保存等保持。381 测试、16 基准门槛全绿 |

## License

MIT
