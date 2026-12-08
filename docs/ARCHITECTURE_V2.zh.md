# dsh-llm-wiki-plus v2 架构与迁移方案

> 状态：P1 已在 v0.4.0 实现；v0.4.1 Studio 设置页；v0.4.2 一键摄入入口与统一白名单；v0.4.3 修复勾选滚动重置、JSON 解析容错、0 条断言误跳过并加任务诊断；v0.4.4 图谱右侧栏默认概览+折叠帮助、点击节点显示详情（修复指针捕获吞点击）；v0.4.5 DSH 主面板启动器化、快速检索居中美化、工作台新增管理（审批）与设置库管理；v0.4.6 移除重复摄入按钮、打开工作台改主按钮、恢复库管理（新建/打开/切换）、检索结果富化为可读知识；**v0.5.0 长文二阶段提炼与压缩（`wiki/digests/`）、本体规则自动关联（inverse/symmetric/transitive，幂等可重算）、知识健康三扫描（冲突/多义/结构缺口，零 LLM）与图谱可视化叠加层（空心缺口节点/红冲突边/紫多义环/虚线推导边）、摄入候选哈希去重（已处理变灰沉底默认不可选）、摄入进度滚动回顶修复（原位 DOM 更新）**；**v0.5.1 实体噪声治理（摄入提示词+抽取校验防数字/日期/数量伪实体，`entity-noise.js` 噪声闸门，`entity-cleanup.js` Agent 诊断+提案清理机制，人工在 Studio 接受后才退休/合并）、图谱渲染回退 v0.4.6 干净样式、知识健康改为左侧栏文本选项卡（概览/知识缺口/断言冲突/一词多义，`graph-data?view=knowledge` 独立供给）、新增参考项目融合方案与「未知网/知识自进化」未来计划**；**v0.5.2 审阅队列人话化（每条默认「是什么/为什么在这/建议怎么做」三段说明 + 悬停浮窗详情 + 待处理/已延后/已处理状态页签 + 历史日志 + 按钮 toast 即时反馈防重复 + 延后恢复），修复审阅状态合并缺陷（readQueue 原以 createdAt 取最新导致状态更新被原始记录覆盖——表现为点了没反应/历史丢失/延后消失，改为以最早完整记录为基底按时间合并状态），同步健康色块降饱和（圆点改浅色底+彩色描边，不再刺眼遮字）**；**v0.5.3 P0 检索质量与成本基线通过（20 篇分层抽样独立测试库、32 问黄金集、11 项门槛全绿：Hit@5 1.00 / MRR@5 0.90 / 证据链 195/195 可回溯 / 快查 p95 0.3ms）；修复两个真实检索缺陷——快查打分加协同因子与标题加权（防单个高 IDF 泛词压过精确实体名命中）、导航文件 index.md/index.full.md 排除出检索；测试台按独立审查修复 11 项判定缺陷并新增 5 条回归测试；基线与复跑脚本入库（docs/P0_TEST_PLAN、docs/P0_BASELINE_REPORT、scripts/p0-benchmark.mjs），后续 LENS/RRF/缓存优化须与基线 shadow 对照**；**v0.6.0 P0 验收里程碑（大版本提交）：基线固化为可复跑测试台，README 增设版本里程碑表；P1（问题—原子要求—证据覆盖缺口台账、LENS 式未摄入证据旁路、索引瘦身、实体类型判定改进）自本版本启动，完成时升 v0.7.0**；**v0.7.0 P1 完成：①缺口台账 `question-ledger.js`（零 LLM 拆解原子要求、断言证据覆盖判定 covered/partial/missing、研究动作附原文候选；wiki_ask gap 与 wiki_lint gaps+question 登记；图谱侧栏「知识缺口」页签上半展示）；②原文旁路 `raw-search.js`（只读检索 notes/sources+旧 raw/sources，ingested/not_claim_truth 标记，硬预算：≤5 条/单条≤300 字符/合计≤4000 字符/≤600 文件/≤1.5s；wiki_search scope=raw/auto）；③索引瘦身 v4（只持久化页面派生物+差值倒排；断言/实体搜索文档加载时从真相现算 addTruthDocs；页面剥离 frontmatter、实体页与导航文件不进快查、claim 只索引限定条件 q；基线库索引 439KB→72.5KB、存储比 5.65×→2.57×，Hit@5 1.00/MRR@5 0.913 不回退）；④实体类型判定 `entity-typing.js`（模型提示>名称推断>Artifact 兜底，须过谓词 domain/range 沿 parent 链，旧库自动回退零回归；新库默认本体通用谓词放宽至 Artifact+Concept；抽取提示词支持 s_class/o_class，压缩遍按原断言回填）；基准扩至 15 项门槛（新增 storageRatio<3/indexCompact/rawBypass/questionLedger）全绿，run 自重建索引保证测现行结构；138 项单元测试通过**；**v0.8.0 P1.5 完成：`document-tree.js` 确定性标题/段落树（全局字符坐标+hash），`extraction-cache.js` 内容寻址缓存覆盖大纲/逐块/压缩（模型+prompt+本体+前序上下文入 key，损坏降级，warm 零重复 LLM），`evidence-alignment.js` 引文 exact/normalized/fuzzy/ambiguous/failed 分级与 char_loc/version_hash；`retrieval-fusion.js` 仅 shadow，32 问对照融合 MRR 0.768 < 基线 0.913，明确不上线；基准 16 门槛全绿**；**v0.9.0 P2 完成：`notes-watcher.js` 启动/Studio/fs.watch 结构对账（默认零 LLM，autoIngestOnSave=false），`note-sync.js` 首全量/后续 added+changed 段增量，同事实复用 active 断言，变化/消失只出 reverify/retract 提案；`changesets.js` + `version-state.js` 覆盖断言/watcher/同步/渲染/受管块，Studio 展示 seq、dirty、claim-stale、render-stale 与最近变更，安全文本撤销先预检且 drift 零写入；LangExtract 保留可选 worker（显式环境变量开启，失败回退 Node，非默认依赖）**；P3 仍为方案；**未知网/知识自进化按用户决策（2026-12-03）拆为独立最后阶段 P4（见第 15 章），新鲜度默认 note 180 / literature 730 / reflection 90 天已确认**；**v0.10.0 工具扩展+融合 P2 完成：新增 wiki_verify（新鲜度/复验，元数据 apply、内容修正仍提案）/ wiki_diff（as-of 重建+两时点 diff，基于 append-only 历史）/ wiki_compact（压缩只提案，人工接受后执行，visibility 归档不物理删除），契约 13→16；P2-6 navigation-index 主题树（.wiki/navigation.json 与语义边分表、确定性、jitter>0.5 fallback）；P2-7 query-cache 查询侧缓存（key 绑定查询+源哈希+claimsHash+本体版本+prompt 版本，hard 5 分钟新鲜窗、soft 只作先验，原文永远重读，绝不缓存最终答案）接入原文旁路；P2-8 skill-distiller 蒸馏导出 wiki/skills/（五要素+版本标注、包级主题哈希 stale、只清理本模块产物）；Studio 新增「主题导航」页（主题树/技能导出/压缩提案/待复验）；291 测试、16 基准门槛全绿**；**v0.11.0 P3 完成：新鲜度设置页三字段（note/literature/reflection 天数，归一化 clamp 1–3650）；lint 的 claim_stale/evidence_version_stale/evidence_source_retracted/quote_missing/supersede_chain_broken/claim_time_overlap 检查确认已在时间模型轮落地（本轮零改动）；archived 断言/实体排除出渲染页、index.md 与快查（addTruthDocs/writeIndex，无 archived 库逐字节不变）；entropy.js 熵指标（stale 比例/重复实体率/孤儿页率/周变更量，口径复用 freshness/entity-cleanup/health，历史熵不虚构）+ entropyTrend 周桶；migration.js（plan 只读/apply 先备份复制不移动/verify 核对，幂等、失败即停、changeset+迁移清单）+ 轻量副本演练脚本 13 项全过 + docs/MIGRATION_GUIDE.zh.md；Studio 同步健康新增知识演化与旧库迁移卡片；305 测试、16 基准门槛全绿（Hit@5 1.00/MRR@5 0.913 不变）**；**v0.11.1 两个 Studio bug 修复：①批量笔记同步新增真实进度（Host 内存进度状态 + 只读 noteSyncStatus 动作 + Studio 每秒轮询的进度条，无待同步时按钮禁用并常驻说明）；②摄入清单与摄入跳过统一台账口径（`isSourceSettled`：内容哈希未变且上次摄入产出的断言——“本次新写入 + 复用”>0；历史 claim_linked 累计不再作为已完成依据），上次 0 条断言的源标「上次 0 条，可重试」并真正重跑；311 测试、16 基准门槛全绿**；**v0.11.2 摄入 0 条断言误报修复：定位推理模型把 maxTokens 烧在 reasoning-delta、零 text-delta，导致空文本被当 0 条成功并误报「未解析出断言」；抽取改为自动选最低推理档 + 8192 预算，只有推理时加预算重试一次、再失败抛 LLM_NO_ANSWER；散文/坏 JSON 带上下文修复重试一次；支持 `{"claims":[]}` 显式空块；台账与队列告警给出 attempts/outputKind/reasoningChars/finishReason；提示词加 JSONL 小样本与格式禁令，prompt 版本 p16.1；320 测试、16 基准门槛全绿**；**v0.11.3 两个可见性 bug 修复：①导航 stale 判定抽单源 `navigationClaimsHash`（只算 asserted/contested），构建与读取共用，重建后刷新不再误报「建议重建」；②摄入队列每完成一项即刷新 done/skipped/failed，Studio 卡片实时显示已完成/运行中/失败；322 测试、16 基准门槛全绿**；**v0.12.0：审阅解读（确定性事实 + LLM 三段说明，payload 哈希缓存）、重复 active 断言合并提案（保留最早一条+证据合并+其余归档，人工接受、幂等可撤销）、笔记内本地图片随块发送（attachments 注入、模型 inputModalities 判定、失败仅告警）、笔记引用图片不再单列待转换；332 测试、16 基准门槛全绿；PDF/PPT 一键派 Agent 待 v0.12.2（需先解决 Studio 请求无父 Agent 的会话归属）**；**v0.12.1 审阅队列交互：三页签滚动懒加载（每次 10 条）、AI 解读改视口触发（后台顺序队列 + 轮询原地补徽章）、多选模式支持批量接受/驳回/延后、驳回原因改可选 + 快捷原因（留空写默认说明）；333 测试、16 基准门槛全绿**；**v0.13.0 研究层：插件内部检索层（DSH 自带优先，外部 searxng/brave/bocha/metaso/firecrawl 按 key 降级、felo 待接入；结果 untrusted/去重/超时/上限）、U深研重型深研（create_task/query_task、预算硬上限+二次确认、任务历史、报告落 sources 不可信、断言只入审阅队列）、Studio 研究页与 DSH credentials 凭据管理、PDF/PPT 一键派 Agent（强制分段读取，不可用时降级指令）；344 测试、16 基准门槛全绿**；**v0.13.1 服务访问修正：Host 插件上下文不暴露 web/credentials/agents/subagents，检索改借道 DSH 已注册工具（web_search/tavily_search，实测 Tavily 返回真实结果）、凭据回退本机 0600 密钥文件、文档代转降级为可复制指令；345 测试、16 基准门槛全绿**；**v0.14.0 研究 Agent：新增 wiki_research（契约 16→17），研究改为 Agent 自主多轮循环（拆解→检索→读页→记账→收敛→归档），插件只记账；归档=notes/inbox 笔记（untrusted）+ sources 证据 + 断言只入提案；研究任务统一事件流（backend=agent|unifuncs，预留 Host 后台研究接口），U深研复用同一任务/归档/提案模型；Studio 研究页改任务中心；配套技能 wiki-research-agent；349 测试、16 基准门槛全绿**；**v0.15.0 插件内子智能体：mini-agent（LLM 工具调用循环，不依赖 DSH agents/subagents）+ doc-converter（pypdf/python-pptx/python-docx 抽取 → 分段读 → 写 sources），Studio 一键/批量自动转换，路径一律报告绝对路径；354 测试、16 基准门槛全绿**。**v0.15.1 研究页重做：移除独立检索栏，研究任务与重型深研合并为单一入口（问题 + Agent/U深研 后端选择），任务卡展开显示预算/轮次/来源/笔记/报告，按钮全部可用，新增 researchCancel/researchDelete（墓碑删除，保留归档文件）；355 测试、16 基准门槛全绿**。**v0.16.0 研究后台执行：research-runner（mini-agent 扩展）在插件内自动完成检索→读页→记账→归档，WebUI 点发送即跑、任务卡 2.5s 刷新；U深研 自动后台轮询；表单收成 输入+模式下拉+发送，参数进高级；358 测试、16 基准门槛全绿**。**v0.17.0 研究队列：单工作线程按创建顺序执行、状态持久化可恢复；笔记用问题原文命名（非法字符替换，任务 ID 在 frontmatter，重名覆盖）；归档后自动提案、U深研 自动轮询；清空（全部/已完成弹窗）与全部重启未完成；U深研 专属模型只在重型模式显示，Agent 模式选检索工具；报告面板可收起；358 测试、16 基准门槛全绿**。P4（未知网/知识自进化）为独立最后阶段；**v0.18.0 已完成第一阶段未知问题地图与缺口关联研究，完整自进化闭环待后续确认**；**v0.18.1 Studio 交互修正：researchClear 的「清除所有」也只删非活跃记录，排队/研究中/U深研 pending 一律保留且删除前重读状态；研究模式高级设置整组互斥（修复 hidden 被 .toolbar display:flex 覆盖）；高级字段补中文名；左侧导航改为首页/开始摄入/知识空缺/深入研究/人工审阅/同步健康/笔记与分类/主题导航/新手引导/设置；设置页改为知识库→Key→其余设置；365 测试、16 基准门槛全绿**。**v0.18.2 研究提案接受修复：`proposeFromResearchReport` 对真实报告计算 ev.hash/version_hash 并写 research.sourceRel；`research-evidence.js` 在人工接受旧提案时按 ev.src、关联任务笔记/报告回填，原笔记删除而 sources 有同名 -N 副本时用引文重合度定位并保留 original_src，无法核验则拒绝；研究提案 canonical s/o 在接受时复用/补建实体；366 测试、16 基准门槛全绿**。**v0.19.0 P4 第二阶段：`boundary-expansion.js` 手动知识边界扩展——刷新页面/索引/导航/覆盖后，从新接受断言、未覆盖要求和结构缺口生成后续问题；规则候选零模型，模型深扫单次确认；默认 5 问题/3 层可调；问题写 `derivedFrom` 来源、父问题、断言、批次和深度；扩展历史 append-only；不自动研究、不写断言；371 测试、16 基准门槛全绿**。**v0.1.0 独立版私用解耦：新增 Profile（领域/分类/本体/抽取指令）、通用与咖啡预设、知识库设定 WebUI、初始化/试抽取/导入导出、自然语言 Agent 草案；摄入提示词按 Profile 动态生成；修正 default=note 时未命中目录被误排除；379 测试、16 基准门槛全绿；不含任务 2 冻结分享**。**v0.1.1 知识库设定收口与目录规则：初始化向导只在无 Profile 时自动出现，保存后移出主导航；后续修改走设置页高级区，并强制「警告 → 差异 → 手敲确认句」；笔记与分类新增 glob 规则编辑器，支持 `*`/`?` 与逐条 authority/freshnessDays 覆盖；Agent 只出草案不写盘；381 测试、16 基准门槛全绿**。**v0.1.2 Studio 体验版：当前知识库移到首页顶部，旧首页宣传栏移除；第三次确认未输入正确时按钮变灰；人工审阅空态不重复叠加；设置改动自动保存并 toast；新手引导扩为使用百科；视觉重做为暖纸/墨绿/衬线知识工作台；381 测试、16 基准门槛全绿**。**v0.1.3 界面微调：首页知识库与统计卡拉开 26px；设置页自动保存说明栏移除；使用百科改全宽横目录，正文比原版扩约 40%；FAQ 默认展开并保留三角+✦；Obsidian 关系明确为向下兼容、共生互补；381 测试、16 基准门槛全绿**。**v0.1.4 新手引导版式回退并居中：左侧目录恢复 sticky 浮动；主内容最大 1680px、正文 1380px，不再全屏铺满；FAQ 默认展开、首页间距、设置自动保存保持；381 测试、16 基准门槛全绿**。
> 基线：v0.3.1 的 45 项测试保持通过；当前 82/82 通过。  
> 原则：不改真实 Obsidian 库；无 Git；无软链接。P1 迁移期间 DSH 以“高级功能”开关暂时保留旧摄入、本体、审阅和设置页，避免审批入口回退。

## 0. 目的与范围

### 0.1 本文不做什么

- 不修改任何代码；
- 不修改真实 Obsidian 库 `D:\System document\Obsidian\users\LLM_Note_Obsidian`；
- 不执行全量迁移；
- 不写 `.obsidian` 配置；
- 不引入 Git、软链接、外部图数据库或向量库；
- 不把 `wiki/` 页面放进 Obsidian。

### 0.2 关键决策

| 编号 | 决策 | 说明 |
| --- | --- | --- |
| DR-01 | 四层库根 | `notes/` 人写的、`sources/` 收进来的、`wiki/` 算出来的、`.wiki/` 记下来的 |
| DR-02 | 不放在 raw 下 | 新目录直接放库根，不用 `raw/notes` |
| DR-03 | Obsidian 只挂 `notes/` | 机器区物理隔离，不靠排除规则遮挡 |
| DR-04 | 分类只看第一层文件夹前缀 | 文件名、目录内部文件名不参与分类 |
| DR-05 | 根目录文件一律排除 | 直接放 `notes/` 根下的 `.md` 视为未完成笔记 |
| DR-06 | 显式例外 | `inbox/` 为 note staging，`attachments/` 为 technical，`Clippings/` 为 optional excluded |
| DR-07 | `。` 前缀 = literature | 第三方文献，高可信、慢过期 |
| DR-08 | 无 Git | 大 PDF 多，Git 会让体积翻倍 |
| DR-09 | 无软链接 | wiki 页面只在 Studio 读 |
| DR-10 | 块级所有权 | 未标记内容归人类，Agent 只改自己的块 |
| DR-11 | Agent 块内直接应用 | 不先审阅；人类改 Agent 块只转移该块所有权 |
| DR-12 | 文献优先但不自动覆盖 | `literature` 与 `note` 冲突保留双方，人工/Agent 裁决 |
| DR-13 | DSH 保留快速检索 | 顶部页签 + 面板模块；其余重 UI 进 Studio |
| DR-14 | 新库不再创建 `raw/assets` | 旧库该目录为空，不迁移 |

## 1. 现状与差距

### 1.1 当前模块

| 模块 | 职责 |
| --- | --- |
| `index.js` | Host 入口：13 个 Agent 工具、API 路由、图谱路由、设置、摄入队列接线 |
| `client.js` | Client 入口：主面板 10 个页签、快速检索、摄入 dock、图谱入口、设置页 |
| `src/core/store.js` | 库目录布局、JSONL 读写、`ensureVault` |
| `src/core/claim.js` | 断言形状、状态枚举、`createClaim`、`supersedeClaim` |
| `src/core/lib.js` | `Wiki` 类：断言写入、取代、撤回、索引、渲染、健康检查 |
| `src/core/ontology.js` | 本体读写、校验、提案 |
| `src/core/render.js` | 实体页 Markdown 渲染、`index.md` / `index.full.md` |
| `src/core/lint.js` | 结构体检：证据、实体、谓词、断链、孤儿页、索引漂移 |
| `src/core/search-index.js` | 本地倒排 + 中文二元组检索 |
| `src/core/graph-index.js` / `graph-layout.js` | 图谱构建与布局 |
| `src/core/ingest-pipeline.js` | 两遍摄入、分块、进度、写入断言 |
| `src/core/job-queue.js` | 持久化摄入队列、并发、取消、重试、续跑 |
| `src/core/source-intake.js` | 批量纳管、文本复制、哈希去重、非文本分类 |
| `src/core/review-queue.js` | 审阅队列、严重度、限流 |
| `src/core/importer.js` | 旧 llm_wiki / Obsidian 只读导入 |
| `src/core/config-repair.js` | 设置白名单、归一化、配置修复 |
| `src/host/graph-page.js` / `.html` | 浏览器图谱页面 |

### 1.2 当前数据流

- 摄入：`raw/sources/<text>` → 两遍 LLM 抽取 → `.wiki/claims/YYYY/MM/*.jsonl` → 渲染 `wiki/**/*.md`。
- 检索：`.wiki` 的 claims + entities + 页面 → 本地索引，零 LLM。
- 问答：`wiki_ask` 从种子实体出发，按 `maxHops` / `maxNodes` 走图谱。
- 审阅：本体提案、冲突、合并、缺口进入 `.wiki/review/queue.jsonl`。
- 图谱：claims + entities → `buildGraph` → `layoutGraph` → Host 路由页面。
- 队列：`.wiki/jobs/*.json`，全局信号量默认并发 1。

### 1.3 差距

| 维度 | 现状 | 问题 |
| --- | --- | --- |
| 存储 | 笔记库与 wiki 库各存一份源文件 | 双倍体积，两套真相源 |
| 时间 | 只有 `asserted_at` 与有效区间 | 没有最后验证、退休时间、事件日志，页面越用越长 |
| 证据 | `ev: [{src, hash}]` | 源一改，旧断言证据悬空 |
| 同步 | 页面单向投影 | 人改笔记不回填，Agent 改笔记与断言可能错位 |
| 分类 | 无笔记区概念 | 无效笔记、临时文件、第三方文献没有统一策略 |
| UI | 10 个页签，暴露路径与 ID | 技术裸露、缺少引导、学习门槛高 |

## 2. 目标架构

### 2.1 四层

```text
notes/     人写的：Obsidian 唯一挂载点，人类可自由编辑；Agent 只在受管块内写
sources/   收进来的：外部原件/导入件/转换件，内容寻址，只追加版本
wiki/      算出来的：实体页、索引，渲染器生成，可随时重建
.wiki/     记下来的：claims、ontology、notes-index、blocks、events、changesets、jobs、review
```

一句话记法：**notes 是人写的，sources 是收进来的，wiki 是算出来的，.wiki 是记下来的。**

### 2.2 所有权

| 区域 | 谁写 | Obsidian 可见 | 可否重建 | 真相源 |
| --- | --- | --- | --- | --- |
| `notes/` | 人自由编辑；Agent 只改自己的受管块 | 是 | 否 | 文件本身 |
| `sources/` | Agent 只追加版本，不覆盖 | 否 | 否 | 内容寻址 blob + manifest |
| `wiki/` | 只有渲染器 | 否 | 是 | `.wiki` 里的断言 |
| `.wiki/` | Agent + 审批闸门 | 否 | 部分 | 机器真相 |

### 2.3 数据流

```text
人类/Agent 笔记 ──► notes-index ──► 段落级抽取 ──► claims ──► 渲染 ──► wiki/
外部文档      ──► sources/（内容寻址） ──► 抽取 ──► claims
Agent 操作    ──► changeset（noteOps + claimOps） ──► events / 版本时钟
```

### 2.4 Obsidian 边界

- Obsidian vault = `<vault>/notes/`；
- `sources/`、`wiki/`、`.wiki/` 物理上在 vault 之外，Obsidian 看不到；
- 不写 `.obsidian`；`userIgnoreFilters` 只影响 Obsidian 自身的搜索/图谱，与插件分类解耦；
- `deleteUnlinkedAttachments` 已设为“从不”，附件不会被 Obsidian 自动清理；
- `wiki/` 只在 Studio 读，不做软链接。

## 3. 目录布局

### 3.1 新库树

```text
<vault>/
  notes/                         ← Obsidian 唯一挂载点
    .obsidian/
    attachments/
    inbox/                       ← note staging（显式例外）
    【Agent】智能体/              note
    【MCP】AI工具调用/            note
    ...（其余【*】目录）
    = 专题笔记 = agentscope/      note
    = 专题笔记 = langchain/       note
    。相关书籍资料扩展阅读/        literature
      github项目收藏/
      电子书/
      技术文档/
      行业报告/
      研究论文/
    (碎碎念)日记、感悟与心得/      reflection
    @【排除文件】/                excluded
    @管挖不管埋（知识缺口）/       excluded
    Clippings/                    excluded，可选存在
    .trash/                       excluded
  sources/                       不可变证据区
    <logical-id>/<hash>.md|pdf
    assets/
    manifest.jsonl
  wiki/                          生成区
  .wiki/                         机器区
    notes-policy.yaml
    notes/<noteId>/
      index.json
      blocks.json
    materials/                   ← 仅在显式保留素材时使用
    changes/
    events.jsonl
    state.json
```

### 3.2 旧 → 新映射

| 旧位置 | 新位置 | 处理 |
| --- | --- | --- |
| `raw/sources/*` | `sources/<logical>/<hash>.*` | 库内副本移动，不复制；写 manifest |
| `raw/assets/*` | 无 | 当前为空，直接忽略；新库不创建 |
| `wiki/**/*.md` | `wiki/**/*.md` | 保留，重建即可 |
| `.wiki/**` | `.wiki/**` | 保留；补事件日志、状态、笔记索引 |
| `purpose.md` / `schema.md` | 原位置 | 保留 |
| 旧 Obsidian 笔记库 | `notes/` | 一次性移入（同盘移动，不复制）或配置 `notesDir` 外置 |

### 3.3 `raw/assets` 的处置

- 原版用途：Obsidian 的 `attachmentFolderPath`，存 wiki 页面/源 Markdown 引用的本地图片；
- 当前 DSH 版：`store.js` 的 `VAULT_DIRS` 会创建该目录，但全仓库没有读写方，是死目录；
- 新架构：不再创建；图片分三处：
  - `notes/attachments/`：人类笔记附件；
  - `sources/assets/`：从不可变源抽出的图片；
  - `wiki/assets/`：可选，页面渲染副本，可重建；
- 旧库该目录为空，不迁移。

## 4. 笔记分类

### 4.1 规则：只看第一层文件夹

| 第一层文件夹 | 类别 | 处理 |
| --- | --- | --- |
| `【...】/`、`= .../` | `note` | 入 wiki，正常权重 |
| `(...)/` | `reflection` | 入 wiki，低权重、belief 模态 |
| `@.../`、`.` 开头 | `excluded` | 完全不读 |
| `。.../` | `literature` | 入 wiki，高可信、慢过期 |
| `inbox/` | `note`（显式例外，staging） | 入 wiki，标“待归档” |
| `attachments/` | `technical` | 不当作笔记，不告警 |
| `Clippings/` | `excluded`（可选存在） | 不读，缺失不报错 |
| 其他未匹配目录 | `excluded` + 告警 | 需改名加前缀才入库 |

四条硬边界：

1. **前缀只检查第一层文件夹名**，文件名不参与分类。
2. **目录内部一律继承父级类别**。`= 专题笔记 = agentscope/10.1 （进阶）消息广播.md` 仍是 `note`。
3. **根目录文件一律排除**，见 4.3。
4. **任何层级里以 `.` 或 `@` 开头的路径段跳过**，例如笔记目录内的 `.trash/`、`@temp/`。

### 4.2 显式例外

- `inbox/`：兑现 Agent 代写 fallback，类别 `note`，标 `staging: true`；照常入库，但在 Studio 显示“待归档”。
- `attachments/`：Obsidian 附件目录，类别 `technical`；不产笔记、不告警。
- `Clippings/`：网页裁剪工具按需生成，类别 `excluded`、`optional: true`；存在时忽略，不存在时静默跳过。
- `。` 前缀：`literature`；当前 `。相关书籍资料扩展阅读/` 直接命中。

### 4.3 根目录文件

`notes/` 根下的 `.md` 一律视为未完成笔记，不进入 wiki。当前实际有 4 个：

- `AI能力发展模型-圆形与锯齿.md`
- `README.md`
- `待研究的问题.md`
- `未命名.md`

后果：`AI能力发展模型-圆形与锯齿.md` 需要你手工移进任一 `【...】/` 目录后才会入库；插件不会自动移动根目录文件。Studio 首页显示“根目录有 N 个未归档文件”，只提示、不报错。

### 4.4 内部继承与隐藏路径

- 有效目录内部的 `.md` 全部按笔记处理，不再按文件名排除；`README.md` 放进 `【...】/` 也会被当作笔记。
- 内部以 `.` 或 `@` 开头的目录/文件跳过；这条是安全边界，不是分类规则。
- 非 `.md` 文件不参与笔记分类：`note` 目录下的 PDF/图片作为附件/证据；`literature` 目录下的 PDF 作为文献源。

### 4.5 可选目录缺失容错

`Clippings/` 可能随时出现或消失，分类系统按“可选路径”处理：

- 规则是模式，不要求路径存在；扫描只对当前实际存在的条目做匹配。
- `Clippings/` 标 `optional: true`；缺失时静默跳过，不进错误列表。
- 文件监听处理 `addDir` / `unlinkDir`：出现时归入 `excluded`，消失时从索引移除，不抛错。
- 健康检查不把“可选目录不存在”算作漂移。
- 以后想收裁剪内容，把目录改名为 `。Clippings/`（literature）或 `【Clippings】/`（note）即可。

### 4.6 未匹配目录告警

未匹配的顶层目录默认 `excluded`，并在 Studio 首页列出：

```text
未分类目录（不会进入 wiki）：
- Foo/          → 改名加【或=前缀，或移入已有分类目录
- Bar/          → 同上
```

告警是提示，不是错误；不会阻塞摄入或检索。这样未来拆分/改名时，规则跟着名字走，不会静默改变分类。

### 4.7 `notes-policy.yaml`

建议放在 `.wiki/notes-policy.yaml`，Studio 设置页可编辑；首次运行生成默认值。

```yaml
version: 1
default: exclude
warnOnUnmatched: true

rules:
  - match: "【*"
    class: note
  - match: "= *"
    class: note
  - match: "(*"
    class: reflection
  - match: "@*"
    class: excluded
  - match: ".*"
    class: excluded
  - match: "。*"
    class: literature
  - match: "inbox/"
    class: note
    staging: true
  - match: "attachments/"
    class: technical
  - match: "Clippings/"
    class: excluded
    optional: true

classes:
  note:
    authority: 1.0
    freshnessDays: 180
    modality: fact
    conflict: normal
  literature:
    authority: 1.2
    freshnessDays: 730
    modality: fact
    conflict: prefer_not_auto
  reflection:
    authority: 0.6
    freshnessDays: 90
    modality: belief
    conflict: never_auto_supersede
```

规则按顺序匹配，首条命中；`match` 只作用于第一层文件夹名。`default: exclude` 保证未识别内容不会误入库。

### 4.8 类语义

| 类别 | authority | 默认 conf | 新鲜度 | 模态 | 冲突策略 | 图谱权重 |
| --- | --- | --- | --- | --- | --- | --- |
| `note` | 1.0 | 模型给出 | 180 天 | fact | 常规取代/争议 | 1.0 |
| `literature` | 1.2 | 模型给出 + 0.05 | 730 天 | fact | 优先但**不自动覆盖** | 1.2 |
| `reflection` | 0.6 | 模型给出 × 0.8 | 90 天 | belief | 永不自动取代事实 | 0.6 |
| `excluded` | — | — | — | — | 不参与 | — |

`authority` 与 `conf` 分离：`conf` 是模型对单条断言的置信度，`authority` 是来源类别的先验权重；冲突裁决用两者，不只看 `conf`。

### 4.9 当前 21 个可见顶层条目推演

| # | 条目 | 类别 | 说明 |
| --- | --- | --- | --- |
| 1 | `(碎碎念)日记、感悟与心得/` | reflection | 低权重、belief |
| 2 | `= 专题笔记 = agentscope/` | note | 技术专题 |
| 3 | `= 专题笔记 = langchain/` | note | 技术专题 |
| 4 | `@【排除文件】/` | excluded | `@` 前缀；内部 `【...】.md` 不单独分类 |
| 5 | `@管挖不管埋（知识缺口）/` | excluded | 纯人工缺口清单，不进 wiki/本体 |
| 6 | `AI能力发展模型-圆形与锯齿.md` | excluded | 根目录文件，未归档 |
| 7 | `Clippings/` | excluded | 可选存在；当前为空 |
| 8 | `README.md` | excluded | 根目录文件 |
| 9 | `。相关书籍资料扩展阅读/` | literature | 第三方文献，高可信 |
| 10 | `【Agent】智能体/` | note | 主笔记 |
| 11 | `【MCP】AI工具调用/` | note | 主笔记 |
| 12 | `【RAG】知识库/` | note | 主笔记 |
| 13 | `【Safe】AI安全/` | note | 主笔记 |
| 14 | `【人类智能】与意识研究/` | note | 主笔记 |
| 15 | `【名词解析】重要技术、概念与解释/` | note | 主笔记 |
| 16 | `【复杂科学】混沌、秩序与去中心化/` | note | 主笔记 |
| 17 | `【大模型】与模型微调/` | note | 主笔记 |
| 18 | `【技术杂谈】思想、理念、与AI哲学/` | note | 主笔记 |
| 19 | `【提示词】与上下文管理/` | note | 主笔记 |
| 20 | `待研究的问题.md` | excluded | 根目录文件 |
| 21 | `未命名.md` | excluded | 根目录文件，0 字节 |

另有 5 个隐藏项（`.obsidian/`、`.smtcmp_chat_histories/`、`.smtcmp_json_db/`、`.smtcmp_vector_db.tar.gz`、`.trash/`），统一按 `.` 规则排除。

### 4.10 重命名、拆分、移动

- 分类按第一层文件夹前缀重新计算；笔记身份靠 `note_id`，不靠路径。
- 目录拆分：`【Agent】智能体/` → `【Agent】智能体-基础/` + `【Agent】智能体-进阶/`，两个都自动是 `note`。
- 如果拆分后丢了前缀，会落到“未分类目录”并告警，不会静默进库。
- 移动/改名时，Obsidian 的 `alwaysUpdateLinks: true` 会改 `[[链接]]`；插件侧通过 changeset 更新证据路径，不重建 note_id。

### 4.11 Obsidian 忽略清单

`userIgnoreFilters` 保持现状，不改。它只影响 Obsidian 自己的搜索/图谱/链接建议，不影响插件从磁盘读取：

- 当前被忽略的 `。相关书籍资料扩展阅读/` 和 `= 专题笔记 = */` 仍会照常进入 wiki；
- 不需要为了 wiki 去改 Obsidian 配置；
- `deleteUnlinkedAttachments` 已设为“从不”，Obsidian 不会清理附件；
- 插件不写 `.obsidian`。

## 5. 笔记身份、块协议与所有权

### 5.1 身份与索引

- `note_id`：`nte_<ulid>`，创建后不变。
- `.wiki/notes/<noteId>/index.json`：路径历史、当前 hash、分类、maintainer、最后同步 seq。
- `.wiki/notes/<noteId>/blocks.json`：块清单与所有权。

```json
{
  "noteId": "nte_...",
  "path": "notes/【Agent】智能体/xxx.md",
  "class": "note",
  "maintainer": "agent",
  "bodyHash": "sha256:...",
  "managedHash": "sha256:...",
  "lastSeq": 123,
  "status": "clean|dirty|conflict|detached"
}
```

```json
{
  "blocks": [
    {
      "id": "blk_...",
      "owner": "agent:researcher",
      "kind": "summary",
      "baseHash": "sha256:...",
      "updatedSeq": 123
    }
  ]
}
```

### 5.2 块标记

未标记的内容默认归人类，不需要给每段加标记；Agent 写的区域用 HTML 注释包起来：

```md
# 检索增强生成

人类正文、观点、摘录……

<!-- wiki:block:start id="blk_01" owner="agent:researcher" kind="summary" base="sha256:..." -->
- 这一节的结构化摘要……
- 关联：[[...]]
<!-- wiki:block:end -->
```

- `kind` 建议只用：`summary`、`gap`、`links`、`questions`、`review`。
- `base` 是上次写入时的块内容 hash，用于块级三方合并。
- HTML 注释在 Obsidian 阅读模式不可见，源文件模式可见；不引入 Obsidian 专有语法。

### 5.3 所有权转移

| 事件 | 结果 |
| --- | --- |
| 人类编辑 Agent 块 | 该块 `owner` 转 `human`；Agent 不再改它，只能新建块 |
| 人类编辑人类块 | 不影响 Agent；Agent 继续维护自己的块 |
| 人类删除 Agent 块 | 块消失；Agent 不“复活”，只能新建 |
| 人类显式“交还维护权” | 该块重新标 `owner=agent`，Agent 恢复维护 |
| 多个 Agent | `owner=agent:<name>`，互不越权 |

笔记级 `maintainer` 仍是 Agent：块所有权转移不等于整篇停止维护。

### 5.4 冲突与写入

- Agent 在自己块内改动：**直接应用**，不先审阅。
- 人机同时改同一个块：块级三方合并；合不了生成 `.conflict-<timestamp>.md` 并进审阅，绝不整页覆盖。
- 文件写入用“临时文件 + rename”原子替换，避免 Obsidian 读到半截。
- 系统管理的 frontmatter 字段（`wiki_*`）从变更检测中排除，避免自激循环。

### 5.5 Agent 代写笔记

输入：人给的原始素材、多个内容片段，或直接给成品笔记。

流程：

1. 能判断主题 → 写入对应 `【...】/` 目录；判断不了 → `notes/inbox/`。
2. frontmatter 写 `wiki_author: human`、`wiki_origin: agent-assisted`；保存后整篇正文视为人类所有。
3. 默认不留素材：changeset 标 `transient: true`，断言直接引用生成的笔记本身。
4. 如果素材已手工放进 `sources/` 或某个分类目录，只引用现有路径，不复制。
5. 如果你直接给成品笔记，Agent 只负责放进 `notes/`，不改写正文。
6. 创建是一个 changeset，附 diff；不满意可整单 revert。

### 5.6 Frontmatter

```yaml
wiki_id: nte_...
wiki_author: human
wiki_origin: agent-assisted
wiki_maintainer: agent
wiki_status: active
wiki_created: 2026-12-01
wiki_updated: 2026-12-01
```

- `wiki_updated` 是“知识最后变更时间”，不是渲染时间；渲染器另给 `rendered_at`。
- `wiki_*` 字段由系统维护，人类不需要手写；Obsidian 里可见但不影响正文。

## 6. 时间、证据与生命周期

### 6.1 三层时间

| 层 | 字段 | 含义 |
| --- | --- | --- |
| 世界时间 | `valid_from` / `valid_to` | 这条知识在现实中何时成立 |
| 记录时间 | `asserted_at` / `retired_at` | 我们何时写入、何时不再相信 |
| 复验时间 | `last_verified_at` / `verify_after` | 最近一次确认、下次该确认 |

关系时间：`supersedes` 边带 `at`；`derived_from` 边带规则与输入；证据带 `retrieved_at`。

支持两类查询：

- `validAt(D)`：那天世界上什么是真的；
- `believedAt(D)`：那天我们相信什么。

个人库默认 `believedAt`，但两类都保留。`valid_from` 不填时默认等于 `asserted_at`，不强迫用户填六个日期。

### 6.2 断言 v2

```json
{
  "id": "clm_...",
  "s": "ent_...",
  "p": "uses",
  "o": "ent_...",
  "q": null,
  "ev": [{
    "source_id": "src_...",
    "version_hash": "sha256:...",
    "locator": "notes/【Agent】智能体/x.md#§2",
    "quote": "……",
    "quote_hash": "sha256:...",
    "retrieved_at": "2026-12-01T...",
    "method": "human_note|document|derived"
  }],
  "t": {
    "valid_from": "2026-01-01",
    "valid_to": null,
    "asserted_at": "2026-12-01T...",
    "last_verified_at": "2026-12-01T...",
    "verify_after": "2027-06-01",
    "retired_at": null
  },
  "conf": 0.8,
  "status": "asserted",
  "modality": "fact|belief",
  "source_class": "note|literature|reflection",
  "supersedes": [],
  "superseded_by": null,
  "derived": null,
  "pages": []
}
```

向后兼容：旧断言缺字段时，读取层补默认值——`valid_from=null`、`last_verified_at=asserted_at`、`modality=fact`、`source_class=note`；不回写历史，不破坏现有 JSONL。

### 6.3 三态分离

| 维度 | 取值 | 说明 |
| --- | --- | --- |
| `status` | asserted / contested / superseded / refuted / retired | 认识论地位 |
| `freshness` | fresh / stale / unverified | 由 `verify_after` 计算，**不是**第六种 status |
| `visibility` | current / history / archived | 页面与索引的展示层 |

好处：同一条断言可以“已陈旧且仍有争议”；状态机不爆炸；退休与归档不混入 status。

### 6.4 证据链

- 证据项：`source_id + version_hash + locator + quote + quote_hash + retrieved_at + method`。
- 源注册表：逻辑源 → 版本列表，内容寻址；见 7.6。
- 引文锚点：`note_id + heading path + quote_hash`。用户改错别字不会让全库断言失效；只有引文消失或段落语义变化才需要复验。
- 推导：`derived: {rule, inputs[]}` 形成 claim→claim 推导边；源撤回时沿入边传播“待复验”。

### 6.5 生命周期

| 当前 | 事件 | 目标 |
| --- | --- | --- |
| asserted | 检测到冲突 | contested |
| asserted / contested | 新断言取代 | superseded |
| asserted / contested | 人工驳回 | refuted |
| 任意 | 人工或策略退休 | retired |
| superseded / refuted / retired | 压缩 | archived（visibility） |
| contested | 证据补齐且冲突消解 | asserted |

`contested` 是合法终态，不自动降级。退休必须记录 `retired_at` 与 `retire_reason`；取代链保留，不物理删除。

### 6.6 新鲜度

- `verify_after` 由类默认新鲜度或本体属性策略计算；`note` 180 天、`literature` 730 天、`reflection` 90 天，可配置。
- 到期只是 `stale` 标志，不自动退休；进入审阅队列“待复验”。
- `wiki_verify` 更新 `last_verified_at`、追加证据、重算 `verify_after`。
- 本体可给属性加 `freshness: {mode: never|duration|on_source_change, days}`；软件版本类短，定义/理论类 `never`。
- 不做“到期自动删除”；宁可提示，不静默改变知识。

### 6.7 as-of 与 diff

- `wiki_ask` 增加 `asOf` 与 `mode: valid|belief`。
- 新增 `wiki_diff {from, to}`：返回新增、取代、退休、复验、实体合并。
- Studio 时间线显示“这周知识变化”，支持回看某天的 belief 状态。

### 6.8 压缩与熵控制

- 渲染默认只出 `current`；`superseded/refuted/retired` 收进“历史与变更”折叠区；`archived` 不进 `index.md`。
- 写入纪律：同一 `(s,p,o,q)` 只允许一条 active；冲突走 contested/supersede，不追加重复；建实体前先查 alias。
- 压缩操作：合并同名/近义实体；折叠 supersede 链（事件保留全链）；无有效断言且无入链的实体转 dormant→archived。
- 熵指标：stale 比例、重复实体率、孤儿页率、周变更量；Studio 首页展示趋势。
- `wiki_compact`：只产出提案，人工批准后执行。

### 6.9 lint 新增

在现有检查上增加：

- `claim_stale`：`verify_after < now` 且仍 active；
- `evidence_version_stale`：证据引用的不是当前源版本；
- `evidence_source_retracted`：源已撤回；
- `quote_missing`：引文在目标段落找不到；
- `claim_time_overlap`：同一 `(s,p,q)` 的活动断言有效区间重叠且宾语冲突；
- `supersede_chain_broken`：取代链断头；
- `note_unclassified`：未匹配顶层目录；
- `note_root_file`：根目录临时文件（提示级）。

现有证据、实体、谓词、断链、孤儿页、索引漂移检查保留。

### 6.10 渲染

- 页面分“当前断言 / 被引用 / 历史与变更 / 人工笔记”四段。
- `updated` 改为知识最后变更时间；另给 `rendered_at`。
- 断言行带状态、时间、来源类别；`contested` 显示双方证据。
- `index.md` 只列 current 实体；`index.full.md` 保留全量，供人工查阅。
- claim 锚点格式 (`<!-- claim:... -->`) 保持兼容。

## 7. 同步与版本

### 7.1 触发与两档同步

| 档 | 触发 | 成本 | 内容 |
| --- | --- | --- | --- |
| 结构索引 | 文件保存/启动/打开 Studio | 零 LLM | 标题、标题层级、链接、标签、body hash、dirty 标记 |
| 语义摄入 | 手动“同步”/队列/可选的保存即摄入 | LLM | 改动段落的 claim 抽取、diff、changeset |

- 不在每次按键时跑 LLM；保存只做结构索引，语义摄入进队列。
- Studio 和 DSH 概览显示 `note-dirty`；问答前若知识落后，提示“先同步”。
- 可选“保存即摄入”按库开启，带成本提示。

### 7.2 段落级 diff 与引文锚点

1. 按标题切段，算段落 hash；只对变动段落重新抽取。
2. 新断言：可自动进 `asserted`（过本体闸门）。
3. 同一 `(s,p,o,q)`：只更新证据版本/引文，不追加重复。
4. 支撑文本消失：产出 retire/reverify 提案，不自动删除。
5. 引文还在但段落变了：保留断言，更新 `version_hash`，标记待复验。

### 7.3 changeset

```json
{
  "id": "chg_...",
  "seq": 123,
  "actor": "human|agent:<name>",
  "intent": "标准从 v1 升到 v2",
  "noteOps": [{
    "op": "create|edit_block|append_block|move|delete",
    "note": "nte_...",
    "block": "blk_...",
    "base": "sha256:...",
    "patch": "..."
  }],
  "claimOps": [{
    "op": "assert|supersede|retire|verify",
    "claim": "clm_...",
    "payload": {}
  }],
  "ontologyOps": [],
  "status": "proposed|applied|reverted",
  "created_at": "...",
  "applied_at": "...",
  "reversePatch": "..."
}
```

- 一次 changeset 要么全成，要么全不成；写入前落 staging，失败补偿。
- Agent 块内改动直接 `applied`；本体/既有断言的取代/退休仍走提案或人工批准。
- 文本变更保存反向补丁用于 revert；二进制不存副本，靠 `sources/` 版本与引用清理。

### 7.4 版本时钟

- 全局 `seq`：每次 changeset +1，写入 `.wiki/events.jsonl`。
- `.wiki/state.json`：`{seq, notesHash, claimsHash, renderHash, ontologyVersion}`。
- notes-index：每篇 `lastSeq`、`bodyHash`、`managedHash`。
- claims：`sourceSeq`、证据 `version_hash`、`quote_hash`。
- 渲染清单：`claimsSeq`。

健康状态：

| 状态 | 含义 |
| --- | --- |
| clean | 笔记、断言、页面、本体对齐 |
| note-dirty | 笔记改了，未重新提取 |
| claim-stale | 引文/段落已变 |
| render-stale | 断言变了，页面未重渲染 |
| conflict | 人机同块冲突 |
| ontology-pending | 有本体提案未批 |

**拒绝静默分叉**：任何一侧落后都显示；打开问答/Studio 时提示，不假装没事。

### 7.5 冲突、改名、删除

- 冲突：块级三方合并；失败生成 `.conflict-<ts>.md` 并进审阅；不覆盖。
- 改名：`note_id` 不变；路径历史保留；证据路径通过 changeset 更新；Obsidian 链接由 `alwaysUpdateLinks` 处理。
- 删除：标 `detached`，不硬删；只由该笔记支撑的断言进入退休提案，人工批。
- 根目录文件：不进 wiki；Studio 提示“未归档”，不自动移动。

### 7.6 无 Git 的历史与保留

- 文本：changeset 存反向补丁或压缩旧块，默认保留 90 天，可配。
- 二进制：`sources/` 内容寻址；永不覆盖；只有没有任何断言引用时才允许按保留策略清理。
- 事件日志：`.wiki/events.jsonl` 记录 seq、actor、changeset、结果。
- Obsidian 自带文件恢复可作额外保险，不作系统依赖。
- 全库不出现 `.git/`；verysync 配置和临时文件继续排除。

### 7.7 典型流程

**人改笔记**

1. watcher 算 bodyHash，标 dirty；
2. 结构索引即时更新；
3. 同步时按段 diff，只重算改动段；
4. 新断言入 asserted，消失的支撑出提案；
5. 渲染、更新 state、健康度回 clean。

**Agent 改笔记**

1. 生成 changeset（noteOps + claimOps），校验块 `base`；
2. 原子写笔记；
3. 应用 claimOps（过本体闸门）；
4. 追加事件、递增 seq；
5. 渲染、更新健康度。

**Agent 改 wiki**

1. 断言/本体走提案或批准；
2. 写 claims；
3. 重渲染；
4. 如果某篇笔记可能过时，生成“笔记更新建议”，写入受管块或建议区，等应用。

**改名/删除**

1. 更新 notes-index 路径或标 detached；
2. 证据路径 changeset 更新；
3. 只由该笔记支撑的断言出退休提案；
4. 不硬删，不自动移动用户文件。

## 8. Agent 代写笔记

### 8.1 输入

- 人给的原始素材、多个内容片段；
- 已手工放进 `sources/` 或某个分类目录的素材；
- 直接给的成品笔记。

### 8.2 流程

1. 判断主题：命中现有 `【...】/` 目录 → 写进去；判断不了 → `notes/inbox/`。
2. 生成 changeset：`noteOps: create` + `claimOps`（本次整理出的断言）。
3. frontmatter 写 `wiki_author: human`、`wiki_origin: agent-assisted`、`wiki_maintainer: agent`。
4. 默认 `transient: true`，不保存素材；断言引用生成的笔记本身。
5. 应用 changeset，索引、渲染、事件日志。
6. Studio 显示 diff；不满意可整单 revert。

### 8.3 所有权

- 保存后整篇正文归人类；Agent 以后只能新增/更新自己的受管块，不能重写正文。
- 如果 Agent 之后要补充，走块协议：新建块或改自己的块。
- 人类编辑 Agent 块 → 该块转人类；笔记级 maintainer 仍是 Agent。

### 8.4 素材

| 情况 | 处理 |
| --- | --- |
| 纯文本片段，未保存 | 默认不留；`transient: true` |
| 人明确要求保留 | 写 `.wiki/materials/<changeset>/`，按 hash 去重 |
| 素材已在 `sources/` | 只引用现有路径，不复制 |
| 素材已在分类目录 | 只引用现有路径，不复制 |
| 直接给成品笔记 | 放进 `notes/`，不改写正文 |

### 8.5 落点

- 命中主题目录：直接写入；
- 不确定：`notes/inbox/`，类别 `note` + `staging: true`；
- Studio 首页显示“待归档笔记 N 篇”，用户后续移动；移动不改 note_id。

### 8.6 护栏

- 不自动移动用户根目录文件；
- 不覆盖已有人类正文；
- 不在未读通素材时编造内容；
- 不改本体；需要新谓词/类型时走提案；
- 单次创建超过阈值（建议 20 篇或 2 MB）先提示，不静默批量。

## 9. UI 架构

### 9.1 DSH 侧轻入口

保留：

- 顶部页签：`Wiki 搜索`（`llm-wiki-plus:search`）与 `LLM Wiki`（概览）；
- 面板内：**快速检索模块原样保留**；
- `conversation.composer.dock`：摄入进度卡与取消；
- 概览页：同步健康徽标、待归档、未同步笔记、待复验断言、冲突数、“打开 Wiki Studio”。

移除/迁移到 Studio：

- 本体、审阅、库与索引、成本、同步、导入、设置等重页签；
- DSH 面板只留 `快速检索` + `概览`，不再有 10 个页签的技术裸露。

### 9.2 Studio 信息架构

路由：`/__dsh-llm-wiki/studio`；图谱保留 `/__dsh-llm-wiki/graph`。

| 区 | 内容 |
| --- | --- |
| 首页 | 健康状态、计数、最近变更、三个主按钮、引导入口 |
| 问答 | 提问、引用、as-of 时间点、保存为页面 |
| 摄入 | 队列、文件选择、非文本处理、模型/并发 |
| 笔记 | 分类结果、未分类告警、根目录提示、同步状态、块查看 |
| 维护 | lint、审阅、复验、压缩、冲突 |
| 同步健康 | 六种状态、版本时钟、逐笔记明细 |
| 设置 | 模型、并发、rawPolicy、新鲜度、notes-policy、Studio 外观 |
| 图谱 | 打开独立图谱页 |
| 帮助 | 术语表、首跑向导、常见问题 |

### 9.3 引导与降噪

- 首跑向导：建库/选库 → 选本体模板 → 导入或摄入 → 第一次提问。
- 简单模式默认只露：问一问、摄入、体检、设置；专家模式才露断言、本体、成本、同步、导入。
- 每个技术词配“这是什么”气泡：claim/断言、本体、证据、changeset。
- 空状态给示例，不让用户面对空白页。
- 错误信息给人话 + 下一步，不直接甩 JSON、路径、ID。

### 9.4 视觉

- 统一间距、字号、色板；沿用 DSH 主题 token。
- provider/model ID、hash、JSONL 路径默认折叠进“高级”。
- 不使用纯技术表格做首页；用卡片 + 状态色 + 趋势。
- 保留显式关闭按钮、Esc、遮罩关闭（沿用现有 UI 偏好）。

### 9.5 路由、认证与端口

- Studio 由 Host 的 `webServer.register` 提供，仅绑 `127.0.0.1`。
- 写操作需要一次性 token：Host 启动时生成，拼进 `studioUrl`，校验 `Origin`，不接受外部来源。
- 端口每次可能变，入口必须每次向 Host 取 `getOrigin()`，不能写死；桌面壳 `dsh-app://` 不能当浏览器地址。
- 深链：`?vault=<id>&view=sync&note=<id>`。
- P1 用单页 HTML + 原生 JS（与图谱页一致），不引入构建链；后续若需要框架再单独评估。

### 9.6 wiki 页面只在 Studio

- `wiki/` 不放进 Obsidian，不做软链接；
- 快速检索命中页面时，在 Studio 内打开；
- 笔记命中时，可用 `obsidian://open?vault=<notes库名>&file=<相对路径>` 打开 Obsidian；
- 不在 Obsidian 中提供 wiki 页面镜像，避免第二真相源。

### 9.7 工具面

现有 13 个工具保持兼容；新增建议：

| 工具 | 作用 |
| --- | --- |
| `wiki_notes` | 笔记分类/状态/重建索引/list |
| `wiki_sync` | 笔记↔断言同步（scan/apply） |
| `wiki_changeset` | 变更集 list/get/apply/revert |
| `wiki_verify` | 复验断言，更新 last_verified/verify_after |
| `wiki_diff` | as-of / 两时点 diff |
| `wiki_compact` | 压缩提案与执行 |

设置新增：`rawPolicy`、`autoIndexNotes`、`autoIngestNotes`、`freshnessDefaults`、`notesPolicyPath`、`keepMaterials`。

## 10. 迁移方案

### 10.1 原则

- 先备份、后迁移；真实库只读，演练用轻量副本；
- 库内副本可移动，用户原件只读、只复制；
- 不硬删；迁移失败可回退；
- 迁移不改变 note_id 之外的业务语义。

### 10.2 采用现有 Obsidian 库

两种方式：

**A. 单树（推荐）**

把现有 Obsidian 库整体移入 `<vault>/notes/`，同一磁盘移动，不复制；`sources/`、`wiki/`、`.wiki/` 与 `notes/` 并列。路径最干净，证据相对路径稳定。

**B. 外置 notesDir**

`notes/` 留在原位置，通过配置 `notesDir` 指向它；机器区在另一个目录。适合不想移动大库的用户，但跨目录相对路径和可移植性较差；作为兼容选项，不作为默认。

### 10.3 迁移步骤

1. 选新库根；创建 `notes/`、`sources/`、`wiki/`、`.wiki/`（实现阶段执行）。
2. 移入/挂载 Obsidian 库；不复制全量。
3. `raw/sources/*` → `sources/<logical>/<hash>.*`：库内副本移动，写 `manifest.jsonl`。
4. `raw/assets/*`：当前为空，直接忽略；新库不再创建。
5. `wiki/` 保留；渲染器重建。
6. `.wiki/` 保留；补 `events.jsonl`、`state.json`、`notes/` 索引。
7. 旧断言补默认字段（读取层补，不回写历史）。
8. 首次分类扫描；输出 21 个可见条目 + 5 个隐藏项的结果。
9. 渲染、lint、健康检查；确认无回归。
10. 备份旧库目录或保留只读副本，观察一个周期后再清理。

### 10.4 轻量副本演练清单

不复制全量；只复制代表性内容：

| 复制项 | 数量 | 目的 |
| --- | --- | --- |
| `(碎碎念)日记、感悟与心得/` | 全部 5 篇 | reflection |
| `= 专题笔记 = agentscope/` | 12 篇 | note |
| `【Agent】智能体/` | 3–5 篇 | note |
| `@【排除文件】/` | 2 篇 | excluded（内部 `【...】` 不误判） |
| `@管挖不管埋（知识缺口）/` | 3 篇 | excluded |
| `。相关书籍资料扩展阅读/研究论文/` | 2 个 PDF | literature |
| `。相关书籍资料扩展阅读/` 其余子目录 | 空目录 | 继承 literature |
| 根目录 4 个文件 | 全部 | 根文件排除 |
| `Foo/`（手工新建） | 1 个目录 | 未匹配告警 |
| `Clippings/` | 不复制 | 缺失容错 |

预期：note/reflection/literature/excluded 分类正确；根文件全排除；`Foo/` 告警；`Clippings` 缺失不报错；`@【排除文件】/【...】.md` 仍 excluded。

### 10.5 回退

- 迁移前保留旧库只读副本；
- 每步 changeset 可 revert；
- 源版本内容寻址，旧断言仍可指旧版本；
- 演练通过前不做真实库写入。

## 11. 测试与验收

### 11.1 自动化测试矩阵

新增测试文件（建议名）：

| 文件 | 覆盖 |
| --- | --- |
| `notes-policy.test.js` | 前缀分类、根文件排除、`inbox/`/`attachments/`/`Clippings` 例外、未匹配告警、可选目录缺失、内部 `.`/`@` 跳过 |
| `notes-index.test.js` | note_id、路径变更、bodyHash、dirty 状态、根目录提示 |
| `blocks.test.js` | 块解析、owner 转移、交还维护权、多 Agent、冲突副本 |
| `changeset.test.js` | noteOps+claimOps 原子性、失败回滚、reversePatch、事件 seq |
| `time-model.test.js` | 三层时间默认值、status/freshness/visibility 分离、as-of/diff |
| `sync.test.js` | 段落级 diff、引文锚点、错别字不失效、冲突、改名/删除 |
| `studio-routes.test.js` | Studio 路由、token/Origin、graphUrl/studioUrl 动态端口 |
| `migration.test.js` | 旧 `raw/sources` 映射、`raw/assets` 忽略、旧断言默认字段 |

保持现有 45 个测试通过；新增用例以不依赖真实库、可临时目录运行为主。

### 11.2 轻量副本演练

按 10.4 的清单复制；预期结果写成表格，逐项勾选：

- 分类正确；
- 根目录 4 个文件全排除；
- `@【排除文件】/【...】.md` 仍 excluded；
- `Foo/` 告警；
- `Clippings` 缺失不报错；
- 首次同步只重算改动段；
- 一次 changeset 失败不留下半截笔记。

### 11.3 手工检查

- DSH 顶部页签：`Wiki 搜索` 可用；
- DSH 面板：快速检索模块可用，结果可预览/打开；
- DSH 概览：健康徽标、待归档、未同步、冲突数正确；
- 摄入 dock：进度、取消、完成摘要；
- Studio：首页、问答、笔记分类、同步健康、图谱入口、设置；
- Obsidian：打开 `notes/` 能看到笔记，看不到 `sources/wiki/.wiki`；`userIgnoreFilters` 未变。

### 11.4 文档更新清单

- `README.md`：架构图、四层目录、分类规则、Studio、迁移说明；
- `docs/USER_GUIDE.zh.md`：零基础向导、笔记区、同步、块协议、常见问题；
- `docs/DETAIL.md`：数据模型、changeset、版本时钟；
- `D:\.dsh\skills\dsh-wiki-builder\SKILL.md`：新增笔记分类/同步/块维护流程；
- 本文档：实现后回填“已实现/偏差”。

### 11.5 验收对照

| 确认项 | 验收方式 |
| --- | --- |
| 方案完整 | 本文档覆盖 0–14 章 |
| 21 条目推演 | 4.9 表 + 隐藏项说明 |
| 根文件排除 | 4.3 + 测试用例 |
| Clippings 容错 | 4.5 + 测试用例 |
| 轻量副本 | 10.4 清单 |
| 自动化测试 | 11.1 矩阵 + 现有 45 |
| 手工检查 | 11.3 清单 |
| 文档更新 | 11.4 清单 |
| 分阶段 | 12 章 P1/P2/P3 |

## 12. 分阶段实施计划

### 12.1 P1：四层地基与分类

**范围**

- 目录：`notes/`、`sources/`、`wiki/`、`.wiki/`；移除 `raw/assets` 创建。
- 分类：`notes-policy.yaml`、第一层文件夹前缀、根文件排除、例外、未匹配告警。
- 笔记索引：note_id、notes-index、blocks registry。
- 块协议：标记、owner、base、转移/交还。
- 时间字段：claim v2 字段与读取默认值；status/freshness/visibility。
- 渲染：当前/历史分段；`updated` 语义。
- lint：stale、证据版本、引文缺失。
- UI：DSH 保留快速检索与概览；Studio 首页/笔记分类/健康骨架。
- 测试：11.1 中分类、块、时间、迁移的前半部分。

**涉及文件（建议）**

- 修改：`src/core/store.js`、`claim.js`、`lib.js`、`render.js`、`lint.js`、`index.js`、`client.js`。
- 新增：`src/core/notes-policy.js`、`notes-index.js`、`blocks.js`、`time.js`、`src/host/studio-page.*`。
- 测试：`notes-policy.test.js`、`notes-index.test.js`、`blocks.test.js`、`time-model.test.js`。

**完成定义**

- 轻量副本分类结果全部符合 4.9；
- 根目录 4 个文件被排除且 Studio 有提示；
- Agent 块内改动直接应用，人类编辑后块所有权转移；
- 现有 45 个测试 + 新增测试通过；
- DSH 快速检索与摄入 dock 无回归；
- Studio 首页可打开，显示健康状态。

**回滚**

- 目录/索引新增不破坏旧数据；`raw/assets` 只是不再创建；
- 保留旧 `wiki/` 与 `.wiki/`；渲染可重建；
- 分类策略可整体关闭（`notes-policy` 不存在时退回旧逻辑）。

### 12.2 P2：同步、changeset 与版本时钟

**范围**

- watcher + 两档同步（结构索引/语义摄入）。
- 段落级 diff、引文锚点、claim diff。
- changeset（noteOps + claimOps）原子提交、反向补丁、事件日志。
- 版本时钟与六种健康状态；拒绝静默分叉。
- 冲突、改名、删除处理。
- 新增工具：`wiki_notes`、`wiki_sync`、`wiki_changeset`、`wiki_verify`。
- Studio：笔记页、同步健康页。

**涉及文件**

- 新增：`src/core/sync-engine.js`、`changeset.js`、`version-clock.js`、`watcher.js`。
- 修改：`lib.js`、`index.js`、`render.js`、`review-queue.js`。
- 测试：`changeset.test.js`、`sync.test.js`。

**完成定义**

- 人改笔记后只重算改动段；
- Agent 改笔记与 claim 在同一 changeset 原子生效；
- 人机同块冲突不覆盖，生成冲突副本并进审阅；
- 健康状态可准确显示 note-dirty/claim-stale/render-stale；
- 改名/删除不产生孤儿证据。

**回滚**

- changeset 可整单 revert；
- watcher 可关闭，退回手动同步；
- 版本时钟只增不改，旧 state 可重建。

### 12.3 P3：演进、压缩、迁移与完整 Studio

> 说明（v0.5.0）：原列在 P3 的「单源摄入内压缩」已提前落地为摄入管线的二阶段提炼与压缩（跨块合并 + 模型压缩遍 + `wiki/digests/` 摘要页 + 单源断言上限），与 P3 的「跨库压缩/归档提案」不是同一件事——后者仍是方案。同理，「自动关联」以本体规则推导形式落地（`relation-rules.js`），「结构缺口/冲突/多义体检」以 `knowledge-health.js` 落地并接入 `wiki_lint scan` 与图谱可视化；语义缺口（`gap-scan.js`）仍需显式开模型。

**范围**

- 新鲜度策略、`wiki_verify` 全流程、stale 审阅队列。
- as-of/diff、事件日志、熵指标。
- 压缩/归档、实体合并提案。
- 迁移工具与轻量副本演练、真实库迁移手册。
- Studio 完整 IA（问答、摄入、维护、设置、帮助、首跑向导）。
- 文档与技能更新。

**涉及文件**

- 新增：`src/core/compact.js`、`migration.js`、`as-of.js`、`src/host/studio-views/*`。
- 修改：`lint.js`、`render.js`、`index.js`、README/用户手册/技能。

**完成定义**

- stale/verify 流程可走通；
- as-of 查询返回历史 belief；
- 压缩提案人工批准后页面变短、索引变干净；
- 轻量副本演练通过，真实库迁移手册可执行；
- 文档与技能同步。

**回滚**

- 压缩只提案，人工批准；不自动删；
- 迁移前备份；每步 changeset 可 revert。

### 12.4 P4：未知网与知识自进化（独立最后阶段）

见第 15 章。用户决策（2026-12-03）：单独拆分、最后开发，后续探索/自进化类新功能统一挂在本阶段扩展。

## 13. 风险与缓解

| 风险 | 影响 | 缓解 |
| --- | --- | --- |
| watcher 自激 | 无限同步 | 系统 frontmatter 字段排除；写入忽略窗口；debounce |
| LLM 成本 | 频繁重摄入 | 段落级 diff；保存只做结构索引；语义摄入进队列 |
| 人机冲突 | 覆盖人类内容 | 块级所有权；三方合并；冲突副本；不整页覆盖 |
| 改名/删除 | 证据断链 | note_id；路径历史；detached；退休提案 |
| 大文献库 | 摄入慢/贵 | 白名单/采样；单次上限；增量；literature 慢过期 |
| 存储增长 | 体积 | 内容寻址；二进制不复制；按引用清理；无 Git |
| 端口变化 | Studio 打不开 | 每次取 `getOrigin()`；不硬编码 |
| 本地安全 | 其他进程读写 | 仅绑 127.0.0.1；token；Origin 校验 |
| 回归 | 现有功能坏 | 保留 13 工具与搜索；45 测试基线；P1 可关闭新逻辑 |
| 本体闸门 | 新谓词被拒 | 先提案；不绕过；失败回滚 changeset |
| Obsidian 配置 | 用户配置被改 | 插件不写 `.obsidian`；忽略清单不动 |

## 14. 假设与待决

### 14.1 假设

- 本次只交付方案，不改代码、不改真实库；
- 以 v0.3.1 与 45 个测试为基线；
- `。` 作为 literature 前缀；
- `inbox/` 为 note staging，`attachments/` 为 technical，`Clippings/` 为 optional excluded；
- 根目录文件一律排除；
- 无 Git、无软链接、wiki 页面只在 Studio 读；
- Studio P1 用单页 HTML + 原生 JS，不引入构建链；
- 多 Agent 并发编辑 P1 不展开，只保留 `owner=agent:<name>` 数据结构。

### 14.2 待决（实现前需确认）

- 真实库采用“单树移入”还是“外置 notesDir”；
- `rawPolicy` 默认档位（建议 `versioned`）；
- 是否开启“保存即摄入”（建议默认关闭，手动/队列）；
- Studio 是否需要多语言（P1 中文优先）；
- 旧 `wiki/` 页面是否保留一段时间只读，还是迁移后直接重建。

### 14.3 与现有实现的兼容边界

- 13 个工具名称与参数保持向后兼容；新字段可选；
- `wiki_search`/`wiki_ask`/`wiki_page`/`wiki_ingest*`/`wiki_jobs`/`wiki_lint`/`wiki_index`/`wiki_config`/`wiki_assert`/`wiki_review`/`wiki_health` 不删除；
- 旧 vault 可打开；缺 `notes/` 时只读旧模式，提示迁移；
- 旧 `.wiki` claims 读取时补默认值，不批量改写；
- 图谱路由与页面保留；Studio 新增独立路由；
- 45 个测试作为回归基线，新增测试不依赖真实库。

## 15. P4（独立最后阶段）：未知网与知识自进化

> 早期说明：本节原为愿景与研究方向，不展开方案、不做原型。**v0.18.0 已开始第一阶段**：未知问题地图 + 缺口关联研究 + 审阅状态追踪 + 人工接受后的覆盖重算；完整自进化闭环仍未实现。
> 用户决策（2026-12-03）：本愿景从「未来计划」升格为**独立的最后阶段 P4**，与 P3 分开排期；后续新增的探索/自进化类功能统一挂在本阶段下扩展，不挤占 P3 范围。

### 15.1 愿景

已有知识内容如同一个**边界范围**，边界之外是模糊的**迷雾**。知识生产的过程，就是不断弥补知识漏洞、不断得出新知识的过程——如同把迷雾之外的路线照亮。新知识一旦确立，又回过头成为旧知识之间的相互支持，成为下一次前进的路。

任何已知与未知的知识点，理应可交织成一张**「未知网」**：已知是已照亮的节点与边，未知是边界上可枚举、可定位的空白。顺着网的任何一条路，都可以无穷无尽地深入探索下去，直至碰到学科前沿的尽头。这就是知识自身的**自进化**功能。

### 15.2 与现有架构的映射

- **已知 = 已照亮的网**：当前 claims/entities/ontology 构成已确立的真相层；图谱是其视图。
- **未知 = 边界上的空白节点**：结构缺口（孤岛/缺页/无证据/未用关系/空类）已是零 LLM 可判定的空白；语义缺口需显式开模型。下一步把空白升级为「问题—原子要求—证据覆盖」台账（见融合方案 P1-5），让未知可枚举、可追踪。
- **照亮迷雾 = 研究任务**：每个空白节点对应一个可执行研究任务（建议提问、候选来源、探索历史）；「研究技能 + 未知问题地图」（融合方案 P2-8）把它沉淀为可复用流程。
- **降低照亮成本 = 未摄入证据旁路**（融合方案 P1-2）：探索不必先付出完整摄入成本。

### 15.3 自进化闭环（最后开发）

真正的自进化需要补上「**新知识 → 再成为旧知识的相互支持 → 再前进**」的闭环：
1. 沿未知网选一个空白节点，发起研究（内部检索 + 外部检索/深研 API，待接入）。
2. 候选新证据经摄入、本体闸门、人工审阅后成为新断言（**不绕过闸门**）。
3. 新断言与旧知识建立关联（本体规则推导已可自动补 inverse/symmetric/transitive）。
4. 新断言照亮新的边界，产生新的空白节点，回到第 1 步。

### 15.4 第一阶段实现（v0.18.0）

- `unknown-map.js` 是只读联接投影：结构缺口实时计算；语义扫描显式保存到 `.wiki/unknown-map/semantic-gaps.json`；问题、任务、审阅仍各用原真相文件。
- 稳定外键：结构 `gapId = kind + sorted(refs)` 哈希，语义 `gapId = kind + title + suggested_question` 哈希；问题沿用 `q_<ulid>`。任务首事件保存 `questionId/gapIds`，归档笔记写 `question_id/gap_ids`，审阅项保存独立 `research` 元数据，绝不塞进断言限定条件 `q`。
- Host 按 vault 串行化“关联问题查重 → 建档”：活跃任务复用；归档后重研须确认；失败/取消的 Agent 任务重试保留关联。U深研 无 remoteTaskId 的中断 pending 标失败，不进入伪轮询。
- 地图阶段与覆盖状态分离：`researching / awaiting_review / archived / failed / open` 是流程投影，`open / resolved` 是问题覆盖状态；`archived` 永不直接推出 `resolved`。
- 覆盖只用当前 `asserted/contested` 断言构建内存检索，记录 `claimsHash/evaluatedAt`。人工接受关联提案后只重算相关问题；普通地图刷新零 LLM。
- Studio 新增「未知网」视图，复用研究队列与管理页审阅；保持 17 个 Agent 工具，`wiki_lint gaps` 持久化语义建议，`wiki_research start` 可选携带 `questionId/gapIds`。
- 本阶段不自动无限探索，不自动接受提案，不把缺页/摄入零断言等维护问题盲转成外部研究。
- 验证：364/364 测试、16/16 P0 基准门槛全绿；Host 并发入队、关联事件 round-trip、提案元数据、活跃断言覆盖与退休重开均有专项回归。

### 15.5 第二阶段实现（v0.19.0）：手动知识边界扩展

- `boundary-expansion.js` 是纯手动闭环：Studio「知识空缺 → 扩展知识边界」按钮触发，不自动研究、不自动接受提案。
- 每次先刷新可重建物与问题覆盖：页面、搜索索引、主题导航、问题台账覆盖；刷新失败记录 warning，不阻断候选生成。
- 规则候选（默认零模型）：自上次扩展以来新接受的活跃断言、未覆盖/弱覆盖的原子要求、未关联研究问题的结构缺口；按优先级和上限生成。
- 模型深扫（可选）：一次模型调用，输入库目的、新断言、开放问题、结构缺口和已有问题；输出仅作研究线索，UI 必须逐次确认费用。
- 推导元数据：`derivedFrom={parentQuestionIds, claimIds, gapIds, expansionIds, mode, depth}` 写入问题台账；同一问题重复出现时合并来源。
- 硬上限：默认 5 个新问题 / 3 层推导，可调范围 1–20 / 1–5，持久化到 `.wiki/unknown-map/expansion-config.json`；达到上限、无新输入、全部重复、深度超限或模型失败即停止。
- 基线：`.wiki/unknown-map/expansion-state.json` 保存已知断言与结构缺口 ID；成功/停止的扩展会推进基线，模型失败不推进，便于重试。
- 历史：`.wiki/unknown-map/expansion-history.jsonl` 只追加，记录模式、输入摘要、刷新结果、生成/去重/登记数、停止原因、token、错误与耗时。
- 安全：扩展问题只是不可信研究线索，不能写断言；研究仍需人工发起，断言仍需提案与人工接受；17 个 Agent 工具契约不变。

### 15.6 开发顺序约定

- P4 是**独立最后阶段**，前置依赖：P2（同步/changeset/版本时钟，已完成）、P3（新鲜度/as-of/压缩归档）、融合方案 P0–P2（检索度量、LENS 旁路、派生导航、技能蒸馏）。
- 子里程碑现状：①未知问题地图（v0.18.0 第一阶段已落地）→ ②研究任务执行与探索历史（队列/轮次/归档已落地）→ ③外部检索/深研 API（v0.13–v0.17 已接入）→ ④**手动知识边界扩展（v0.19.0 已落地）**。全自动循环仍不做，除非另行确认预算、并发、停止与循环检测。
- 接入外部检索/深度研究 API 时，须遵守与摄入一致的安全边界：外部内容一律视为不可信数据，不自动成为断言。

## 16. 独立版 v0.1.0：Profile 解耦

### 16.1 定位

私用版 `dsh-llm-wiki-plus-personal` 冻结在 v0.19.0；独立版 `llm-wiki-plus`（DSH 包名 `dsh-llm-wiki-plus`）从 v0.19.0 复制后解耦。核心不再假设“AI 开发笔记”的目录前缀、中文领域本体或某个人的抽取提示词。

### 16.2 Profile 数据

`.wiki/profile.json` 保存：

- 领域、库目的、说明、语言
- 分类策略（rules/default）
- 抽取指令、实体提示、单块断言上限
- onboarding 状态

本体仍以 `.wiki/ontology.yaml` 为唯一真相；`profile.js` 同时维护 profile、ontology、notes-policy.yaml、purpose.md 和 schema.md，避免多份口径分叉。

### 16.3 预设与分类

- `generic`：Thing/Concept/Person/Organization/Work/Event/Place + 通用关系；分类 `default=note`，不再排除未命中中文前缀的目录。
- `coffee`：CoffeeBean/RoastLevel/BrewMethod/Equipment/Grinder/Water/Flavor/Parameter + 咖啡关系；作为 7 篇合成示例库的验收 Profile。
- `classifyNotesTree` 已修正：未命中规则且 `default != exclude` 时落到默认类，不再无条件排除。

### 16.4 摄入提示词

`makeIngestLlm` 接收 `profilePromptContext(vault)`，把领域、抽取规则、实体提示、类列表和谓词列表动态注入大纲/抽取/压缩/修复提示词；不再硬编码 BM25 示例和固定谓词列表。

### 16.5 Studio 与 API

- 新视图「知识库设定」：预设、基础信息、对象/关系编辑、分类/抽取高级区、试抽取、导入导出。
- 无 `.wiki/profile.json` 时 Studio 首次打开自动进入向导；保存后主导航不保留入口，只能从「设置 → 高级」进入。
- 已有 Profile 保存时，UI 强制「红字警告 → 结构差异 → 手敲固定确认句」；Host `saveProfile` 也校验确认句，不能只靠前端。
- 自然语言 Agent：`profileDraft` 生成 Profile/本体草案，返回差异说明；不写库，人工确认后 `saveProfile`。
- `profilePreset` / `profileTestExtract` / `profileExport` / `profileImport`。
- `profileTestExtract` 只预览，不写断言；模型无正文时自动加预算重试。
- 「笔记与分类」新增规则编辑器：glob `*`/`?`，每条规则可覆盖 `class/authority/freshnessDays`；`notesRulesPreview` 只预览，`notesRulesDraft` 只出 Agent 草案，`saveNotesRules` 才写分类并重扫。
- 保留 17 个 Agent 工具契约；本版不包含任务 2 的冻结分享/加密/时效。
- v0.1.2 UI：当前知识库卡片移到首页顶部；设置自动保存（400ms debounce + toast）；人工审阅空态去重；第三次本体确认按钮 disabled 变灰；新手引导重写为 10 章使用百科；视觉采用暖纸、墨绿、衬线标题与编辑部式版心。

### 16.6 验证边界

- 咖啡临时库验收：7 篇示例、Profile 写入、分类识别、自然语言草案、模型试抽取（非推理模型返回 8 条预览）。
- 全量测试和 P0 基准门槛作为回归门槛。
- 浏览器视觉点击若通道不可用，必须以 Host API/HTML 证据替代，不冒充视觉验收。

