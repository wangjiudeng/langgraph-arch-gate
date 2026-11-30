# Changelog

遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范。

## [1.9.0] - 2026-11-30

从"没统计过"到"能报数、能归因、能降级"：模型调用加可观测与韧性。

### Added

- `src/obs/metrics.ts`：失败分类看板（调用级成功率 / 请求级成功率 / 四类占比 / P50·P95 / 首字延迟 / 额度 / 按 provider 统计 / 最近 50 条明细）
- `src/llm/failure.ts`：四类归因——`timeout_rate_limit` / `format_tool` / `step_loop` / `protocol`，带错误码与是否可重试
- `src/llm/resilient.ts`：`ResilientProvider` 包装（单次超时 → 指数退避重试 ±30% 抖动 → 备模降级 → Mock 兜底）
- `src/obs/context.ts`：`trace_id` 用 AsyncLocalStorage 贯穿，并发不串
- `GET /api/metrics`、`POST /api/metrics/reset`
- SSE `error` 事件带 `failureClass` / `retryable` / `traceId`；`done` 事件带 `traceId` 与 `callStats`
- `scripts/pressure.mts` + `npm run pressure`：本地故障注入压测，输出分类看板
- `tests/obs.test.ts` 7 条：归因、退避重试、备模降级、全链失败、流式首字后不重试、账本 P95、请求级口径

### Changed

- 所有 provider 一律套 `withResilience`：设置页热切换后重建的实例同样有超时与降级
- `buildGraph` 新增 `onReactStop`：ReAct 刹车（步数上限 / 重复动作 / 工具不存在）记入 `step_loop`
- 失败率口径拆成两级：调用级（分母=尝试次数）与请求级（分母=用户请求数），降级成功计请求成功但标 `degraded`

### Fixed

- 503 曾归到"限流"，处置会等退避窗口；改为协议异常（可直接切备模），限流只留 429 / 529
- 分类器整体失败不再重复记一笔汇总，避免调用级分母被放大

## [1.8.0] - 2026-11-29

Agent 获得写权限，按风险分三档：读直接跑、草稿自动写、改现有页必须人放行。

### Added

- `src/tools/write.ts`：`prepareWriteDoc`（只算 diff 不落盘）/ `applyWrite`（放行后才写）/ `appendNote`（新建草稿页）
- 工具权限档 `ToolRisk`：`read` / `safe-write` / `gated-write`，写死在各工具声明里
- `write_doc`：改 `docs/*.md` 某小节，产出 `WriteRequest`（doc/section/content/reason/diff）
- `GET /api/agent/write`（查待批）、`POST /api/agent/write`（放行/驳回）
- 放行后 `resealDoc()` 只重封该页 + `ragReady = null` 重建索引，下一轮读到新内容
- SSE `write-request` 事件；前端 `WriteCard.vue`（diff 预览 + 放行/驳回）
- `tests/write.test.ts` 6 条：小节替换、申请不落盘、放行才写、三道校验、草稿不覆盖、子图只收集

### Changed

- `architect` 接真模型：有 Key 用 `provider.chat` 生成方案（失败回落规则模板），无 Key 仍走模板
- `BuildOptions.provider` 支持 getter，设置页热切换模型后 architect 立刻生效
- 子图收集到写申请即收口（不再"巡视"到重复动作才停）

### Fixed

- 写申请队列原为闭包内 Map，`handleRoute` 引用不到；改为模块级 `PENDING_WRITES`

## [1.7.0] - 2026-11-29

图从纯线性升级为「固定骨架 + ReAct 子图」：调研段由 Agent 自主决定查什么。

### Added

- `src/graph/react/decider.ts`：`Decider` 契约 + `RuleDecider`（零 Key 确定性）+ `LlmDecider`（真模型，工具白名单校验）
- `src/graph/react/subgraph.ts`：`decide ⇄ act` 循环子图，三条刹车（步数上限 6 / 重复动作 / 决策失败）
- `src/tools/index.ts`：`list_files` / `read_file` / `search_code` / `search_docs` / `read_page`，路径沙箱（禁仓库外、禁 `.git`/`.data`）
- 图：`scan → investigate → architect`；方案里写「调研 N 步」与「依据」
- SSE `react` 事件：每步 tool/input/thought/ok + 收口理由；`done.react` 汇总
- 前端「Agent 自查（ReAct）」面板
- `tests/react.test.ts` 6 条：多步收敛、步数上限、重复动作、工具不存在、沙箱越界、LlmDecider 白名单

### Changed

- `BuildOptions` 增加 `tools` / `decider` / `maxReactSteps` / `searchDocs`；demo 与 server 给 `search_docs` 接真知识库
- task 分支进图前先 `await ensureRag()`，否则 Agent 只能空手摸代码

### Fixed

- `RuleDecider` 在知识库未装配时会直接跳到 `list_files`，让调研看起来像流水线

## [1.6.0] - 2026-11-29

wiki 与检索开始混用：按意图分流，页面有封存与过期标记。

### Added

- `src/rag/route.ts`：`classifyRagMode()` 三档（page / chunk / both）+ 可解释原因；纯大写缩写不算标识符
- `src/rag/wiki.ts`：`contentHash` / `outlineOf` / 封存清单读写；`npm run wiki:seal` 重封全部页面
- `docs/.wiki-manifest.json`：每页 hash + sealedAt，stale 判定的唯一依据
- `GET /api/rag/search?mode=auto|page|chunk|both`：返回 `mode` / `reason` / `pages`（整页原文、大纲、pageScore、stale）
- `GET /api/rag/structure` 增加 `pages`（含 outline / stale / sealedAt）与 `stale` 汇总
- 整页模式：`searchPages()` 返回页面原文（截 1400 字）+ 大纲 + 最相关一节
- SSE `rag` 事件与 `done.rag` 增加 `mode` / `stale`

### Changed

- 注入的检索片段带 `kind`（整页 / 节）与过期警告；整页截断 1000 字、节截断 400 字
- stale 页分数乘 0.9（只让位不排除）；README/docs 补「一层真值、两种粒度、一条过期线」

### Fixed

- 纯大写缩写被当成标识符会把「RAG 的优缺点」误分到 chunk 分支

## [1.5.0] - 2026-11-29

知识层从「块 RAG」升级为「页面优先（wiki 形态）」：检索单元是页面，不是 chunk。

### Added

- `docs/index.md`：wiki 首页（页面清单 + 一句话摘要 + 三条约定），人和 agent 共用的目录
- `RagIndex.structure()` → `{ docs, nav }`：结构先行，先给目录再挑页
- `GET /api/rag/structure`：目录与页面清单的 HTTP 入口
- `RagHit.pageRank` / `pageScore`：本条证据属于第几篇页面、该页面分多少
- `tests/rag.test.ts` +2：页面聚合定序、导航页不参与打分

### Changed

- 排序由「块分排序」改为「页面聚合定序 + 跨页轮流取一节」：topK=3 出三页各一节，不再同页堆三块
- `limit role=system` 里的检索资料带页面名，回答可指回「哪一篇 · 哪一节」
- `docs/rag-and-kg.md` 新增 §5「LLM Wiki」，原 §5/§6 顺延为 §6/§7

### Fixed

- `index.md` 曾被当普通文档切块参与打分，会把真正的页面顶掉；现在只做目录

## [1.4.0] - 2026-11-29

补齐「能被别人接手用」和「RAG 追问答得上」：设置页热切换模型、长期记忆人工编辑、混合检索。

### Added

- `src/config/settings.ts`：模型配置落 `.data/settings.json`，`resolveProvider()` 优先级 = 界面设置 > 环境变量 > Mock
- `GET /api/settings` / `PUT /api/settings`：保存即热切换，接口只回打码 key，`clearKey` 才清空
- `POST /api/settings/test`：真调一次模型；Mock 模式明确返回「没真调模型」，不假装连通
- `GET/POST /api/memory/facts`、`PUT/DELETE /api/memory/facts/:key`：长期记忆全量增删改
- `patchFact()`：改内容走版本化，只改 `pinned`/`tags` 是元数据修正（不产生无意义版本）
- `src/rag/chunk.ts`：按 Markdown 标题切块，段落优先、超长再切
- `src/rag/bm25.ts`：中文 2-gram + 英文词，标准 BM25（k1=1.5, b=0.75）
- `src/rag/index.ts`：精确通道（强标识符）+ BM25 → RRF → 启发式重排 → 相关度门槛
- `GET /api/rag/search` / `GET /api/rag/stats`
- 装配新增 `ragHits`：检索片段进 system【检索到的项目资料】，与工具结果共用 `tools` 配额，水位红了先砍（`trim-rag`）
- 新增 SSE 事件 `rag`；`done.rag` 回报注入段数与 top1 出处
- `web/src/components/SettingsDrawer.vue`：模型接入 + 长期记忆表格（可改内容 / tags / 硬约束 / 删除 / 新增）
- `docs/rag-and-kg.md`：存几份、七段链路、优缺点、RAG vs KG/GraphRAG 的取舍
- `tests/rag.test.ts`（7 条）、`tests/settings.test.ts`（5 条）

### Changed

- 主面板去掉「会话摘要」与「长期偏好」两块：短期记忆只展示水位与压缩步骤，长期记忆移入设置页
- 相关度判定由「分数阈值」改为 `coverage ≥ 0.28` 或强标识符命中 ≥ 50%
- 打分改为可解释加权：`coverage 0.5 + 标题覆盖 0.2 + 强标识符 0.2 + RRF 0.05 + BM25 0.05`
- `usage` 事件补 `total` 字段（前端水位此前显示 0）
- 测试 26 → **38 条**

### Fixed

- `patchFact()` 版本化时若直接展开旧记录，新记录会继承 `supersededById`，改一次就查不到——改为逐字段重建
- 提供了预加载索引时，`ensureRag()` 不再扫盘覆盖（否则测试语料被 docs 冲掉）

## [1.3.0] - 2026-11-29

记忆分层重做，对齐面经高频口径（短期上下文 / 任务状态 / 长期记忆三层）。

### Added

- `TaskState`：任务状态独立成层（phase / progress / blockedBy / pendingApprovals），不再与摘要混写
- `DecisionRecord` + 决策层 `decisions.json`：过闸门时固化「方案 + 前提约束 + 结论」
- `qualifiesAsKnowledge()`：写入门槛——驳回的方案只留事件层，不进知识层
- `retrieveFacts()`：先 tags 硬过滤，再按「置信度 × 时间衰减 × 使用频率」打分，`top_k=3`（硬上限 5）
- `recordFactUsage()`：命中回写使用频次，供下一轮打分
- `scoreMemoryUsage()`：`memoryHitRate` / `memoryWasteRate` 两个指标，随 `done` 事件回传
- `pinned` 硬约束：任何水位都不许裁（`drop-facts` 只裁非 pinned）
- 新增 SSE 事件：`task-state`、`decision`
- 前端记忆面板分四块：任务状态 / 会话摘要 / 长期偏好（含版本号、硬约束标记）/ 决策记录 + 指标
- `docs/memory-v3.md`：记忆 v3 方案（三层、水位、冲突消解、指标）
- `tests/memory-v3.test.ts`：7 条（硬过滤 / top_k / 版本化 / TTL / pinned / 写入门槛 / 指标）

### Changed

- `Fact` 扩展 `version` / `ttlDays` / `supersededById` / `pinned` / `tags`
- `upsertFacts` 改为**版本化**：同 key 新值不原地覆盖，旧记录标 `supersededById`，新记录 `version+1`
- 记忆预算 `safety` 由 0.8 调整为 **0.7**：0.8 只算输入没留输出，真实模型 `max_tokens` 会被挤掉
- 长期偏好注入由「Top5 全给」改为「pinned 全留 + top 3」，先过滤再排序
- 测试从 19 条增至 26 条，`npm test` 改为 `tests/*.test.ts` 通配

### Docs

- `README`：新增 v1.3 章节（三层表 + 四条硬规则 + 为什么不用向量库）
- `docs/architecture-v2.md`：记忆章节改为三层口径，补检索/指标两节

## [1.0.0] - 2026-11-28

### Added

- 四层架构：`domain`（状态与类型）/ `infra`（扫描、落盘、存档工厂）/ `graph`（节点、边、装配）/ `cli`（演示与验收）
- 五个节点：`scan`、`architect`、`gate`、`apply`、`revise`
- `gate` 节点基于 `interrupt` 实现人工闸门，配合 `Command({ resume })` 从断点恢复
- `revise → architect` 闭环：驳回计入轮次，意见回注下一轮方案
- `docs/plan.md` 作为评审结论的唯一事实源（SSOT）
- 7 条断言验收（`npm run verify`）与 5 个单元测试（`npm test`）
- GitHub Actions：Node 20 / 22 双版本 typecheck + test + smoke
- `docs/architecture.md`：分层理由、五个设计取舍、已知边界
