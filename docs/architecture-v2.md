# v2 架构设计（评审稿）

> 状态：**M1 已实现（2026-11-28）**，M2（前端）→ M4 待做。
> 承接 v1 的 `docs/architecture.md`（架构评审闸门），v2 把它扩成「带分层记忆的全栈 Agent 交付闭环」。

---

## 1. 目标与非目标

**要做成什么**：一个能真跑起来的 Agent 应用 —— 前端能聊、能看到审批卡、能点通过；后端有路由、有记忆、有工具循环、有闸门；大模型可接可不接（不接也能跑）。

**明确不做**（写清边界，避免越做越大）：

- 不做鉴权、不做多租户（本地/演示用途，不公网裸奔）
- 不引入真实向量数据库（RAG 走可插拔接口，本期用内存/文件版）
- 不做计费、不做管理后台
- 不做微服务拆分，单进程足够

---

## 2. 分层

```
┌────────────────────────────────────────────┐
│ web（Vite + Vue3 + TS）                     │
│  会话区 / 审批卡 / 事件渲染器 / 记忆面板      │
└───────────────┬────────────────────────────┘
                │ HTTP + SSE
┌───────────────▼────────────────────────────┐
│ server（Fastify + TS）                      │
│  路由注册 / SSE 写入器 / 会话管理 / 参数校验   │
└───────────────┬────────────────────────────┘
                │ 直接调函数，不跨进程
┌───────────────▼────────────────────────────┐
│ core（沿用现有 src/，四层不变）               │
│  domain  ←  infra  ←  graph  ←  entry       │
│  新增：routing / memory / llm / rag / tools │
│  graph/react：ReAct 子图（decide→act 循环）  │
└────────────────────────────────────────────┘
```

依赖仍严格单向。`web` 只认 server 的 HTTP 契约，不 import core 的任何类型（契约用 JSON schema 描述，前后端各留一份 TS 类型，避免循环依赖）。

**为什么保留单仓 + npm workspaces**：改一个字段能同时改前后端，验证一条命令跑完；拆多仓会让「clone 就能跑」这个最值钱的性质丢掉。

---

## 3. 模块清单

| 模块 | 位置 | 职责 | 关键约束 |
|---|---|---|---|
| routing | `src/routing/` | 三层路由：规则 → 小模型分类 → 阈值兜底 | 输出 `{route, confidence, reason}`，标签封闭 |
| memory | `src/memory/` | 三层记忆的读写、预算装配、抽取、遗忘 | 只经 `MemoryStore` 接口落盘，禁止直写文件 |
| llm | `src/llm/` | Provider 抽象：`Mock` / `OpenAICompat` | 无 key 自动降级 Mock，永不因缺 key 启动失败 |
| tools | `src/tools/` | 工具注册表、schema 校验、超时与错误回灌 | 每个工具必须有 `name/desc/params/exec` 四段 |
| rag | `src/rag/` | 切分、双路召回、重排、阈值拒答 | 本期用内存版实现，接口留好 |
| graph | `src/graph/` | 节点、边、装配（v1 的 scan/architect/gate/apply/revise + 新增） | 节点纯函数，副作用只在 infra |
| server | `server/` | Fastify 应用、SSE、端点、错误映射 | 不写业务逻辑，只做协议转换 |
| web | `web/` | 会话 UI、审批卡、事件渲染、记忆面板 | 按事件类型分发，不感知图结构 |

---

## 4. Query 生命周期（九段，这是你之前漏掉的部分）

一条用户消息进入后端后，按顺序经过九段。**每一段都有失败降级**，不是流水线走到底。

| # | 段 | 做什么 | 失败怎么办 |
|---|---|---|---|
| 1 | 接入 | 生成/透传 `sessionId`、`threadId`、`traceId`；长度裁剪；PII 脱敏 | 超长直接 413，不浪费 token |
| 2 | 记忆装配 | 读长期偏好（命中 ≤5 条）→ 会话摘要 → 近 N 轮原文，按 token 预算拼 | 读失败降级为「无记忆」继续跑，不阻断 |
| 3 | 路由 | 规则命中即走；否则小模型分类，得 label + 置信度 | LLM 超时 → 回落规则；都不中 → `chat` 兜底 |
| 4 | 上下文构建 | 拼 system、工具清单（按路由只给 3–5 个）、检索片段 | 检索空 → 走「无资料」分支并提示 |
| 5 | 规划与执行 | **固定骨架 + 自主子图**：`scan → investigate（ReAct：decide→act 循环）→ architect` | 步数上限 / 重复动作 / 决策失败，三条刹车任一命中即收敛 |
| 6 | 闸门 | 命中不可逆动作 → `interrupt` 挂起，等人工确认 | 超时未确认 → 保持挂起，不自动放行 |
| 7 | 输出 | 事件流回传：`text-delta` / `tool` / `gate` / `done` / `error` | 断线 → `Last-Event-ID` 续传 |
| 8 | 后处理 | 记忆抽取、摘要更新、trace 与 token 计量落库 | 抽取失败只记日志，不影响用户可见结果 |
| 9 | 观测 | TTFT、轮次数、路由命中、工具失败率 | 只记指标，不做告警 |

**你只需要记住骨架**：`接入 → 装记忆 → 路由 → 建上下文 → 规划执行 → 闸门 → 流式输出 → 写记忆 → 记指标`，九段。

---

## 4.5 图编排：固定骨架 + 自主子图（别把 Agent 讲成"全自动"）

```
START → scan ──→ investigate ──→ architect ──→ gate ──┬─ approved → apply → END
                    ▲  │                                └─ rejected → revise → architect
                    │  └─ act（执行只读工具）
                    └──── decide（基于上一次观察决定下一步）
```

两层分工是刻意的：

- **骨架是确定的**：扫描 → 调研 → 出方案 → 闸门 → 落盘。哪一步不可逆、哪一步必须过人，写死在边里，不交给模型；
- **子图是自主的**：`investigate` 内部 `decide → act → decide` 循环，查什么、查几次、什么时候够，由 decider 决定。

三条刹车（缺一条这循环就会失控，面试必问）：

| 刹车 | 触发 | 行为 |
|---|---|---|
| 步数上限（默认 6） | 达到上限 | 强制收敛，`reactSummary` 写明"按已有观察收口" |
| 重复动作 | 同 tool + 同入参第二次出现 | 立即收敛，标"判定打转"（模型最爱重读同一文件） |
| 决策失败 | 工具不在白名单 / JSON 解析失败 / 抛错 | 收敛到规则结论，不抛 500 |

工具按**风险分三档**，权限写死在工具声明里，不靠模型自觉：

| 档 | 工具 | 行为 |
|---|---|---|
| read | `list_files` / `read_file` / `search_code` / `search_docs` / `read_page` | 直接执行 |
| safe-write | `append_note` | 只新建 `docs/notes/*.md`，重名换名，永不覆盖 |
| gated-write | `write_doc` | 只产出 `WriteRequest`（doc/section/content/reason/diff），**不落盘** |

读路径必须落在仓库内且不在 `.git`、`.data`，`../` 与绝对路径直接拒。

**写闭环**：`write_doc` → SSE `write-request` → 人点放行 → `POST /api/agent/write` →
`applyWrite()` 落盘 → `resealDoc()` 只重封这一页（所以不会立刻 stale）→ `ragReady = null` 重建索引。
驳回只记理由，文件一字不动。**子图没有任何写权限，写只发生在端点里**——这是"想改"与"改了"的边界。

decider 是两个实现，共用一套契约：`RuleDecider`（零 Key、确定性、可单测，clone 下来就能演示循环）
与 `LlmDecider`（有 Key 走真模型，输出不合规即收敛）。

## 5. 路由设计

**标签封闭，4 个**（多了准确率必崩）：

| 标签 | 触发特征 | 下游 |
|---|---|---|
| `chat` | 闲聊、寒暄、与项目无关 | 直接回答，不检索不调工具 |
| `knowledge` | 「怎么、为什么、是什么」+ 项目相关 | 走 RAG |
| `task` | 「改、加、实现、修」+ 有明确产出物 | 走 scan→architect→gate |
| `memory` | 「记住、以后都、别再」 | 走记忆写入，不走图 |

**三层判定**：

1. 规则层：正则/关键词表（`routing/rules.ts`），命中直接返回，零成本、零延迟。
2. 模型层：`llm.classify()`，给封闭标签 + few-shot 3 条，强制 JSON，`temperature: 0`。
3. 阈值层：`confidence >= 0.8` 认；`0.5–0.8` 记 `reason` 但仍走该路由并标记「低置信」；`< 0.5` 回退规则，再不行落 `chat`。

**必须带评估集**：`eval/routing.cases.json` 20 条标注样本，`npm run eval:router` 输出准确率与混淆矩阵。规则层要求 ≥ 85%，模型层在 mock 下走同一套断言。

**LangGraph 落点**：路由节点输出 `route`，`addConditionalEdges` 四叉分；不允许在节点内写 `if` 分叉。

---

## 6. 记忆分层（你要的「不是压成一句话」）

### 6.1 三层记忆（v1.3 口径修正）

原来的「工作 / 情景 / 语义 / 实体」是学术叫法，面试现场更常听到的是
**短期上下文 / 任务状态 / 长期记忆**。两者不是真假之争，是口径之争——换算关系如下：

| 回答什么问题 | 生命周期 | 本项目实现 | 对应旧叫法 |
|---|---|---|---|
| 这一轮模型要看什么 | 一次调用 | `assembleMemory` 每次现拼，不持久化 | 工作记忆 |
| 当前任务走到哪、卡在哪 | 整个任务 | `TaskState`（phase / progress / blockedBy / pendingApprovals） | 情景记忆的一半 |
| 未来任务还能用什么 | 跨任务 | `Fact` + `DecisionRecord` | 语义记忆 + 情景记忆的一半 |

长期记忆再分三层，**写入门槛依次收紧**：

| 子层 | 存什么 | 写入条件 | 落点 |
|---|---|---|---|
| 事件层 Event | 原始交互日志，成功失败都记 | 无条件 | `turns` + `EpisodicSummary` |
| 知识层 Knowledge | 可复用的经验 | **只收通过闸门的方案** | 决策层 `outcome=approved` 的派生，不单独存 |
| 决策层 Decision | 方案 + 前提约束 + 结论 | 过闸门时写 | `.data/memory/{userId}/decisions.json` |

**关键点：摘要不是一句话。** 一句话会把「已确认决策」和「未解决问题」揉丢，下一轮 agent 又会重复犯错。
所以摘要固定四个字段，最长各 80 字，就是结构化变量。

**关键点二：写入门槛必须高于读取门槛。** 驳回的方案只留在事件层当审计；
把它塞进知识层，就是拿失败经验污染检索源。这是最容易在面试里讲反的一条。

### 6.2 写入流程（每轮结束）

```
候选抽取（llm 或规则）→ 归一化（key 命名规范）→ 去重（同 key 版本化 / 相似度>0.8 跳过）
→ 置信度门槛（≥0.7 才入库）→ 落盘 → 记来源 traceId
```

- 显式触发（用户说「记住」）→ 置信度直接置 0.9；命中「不要/禁止/必须」时标 `pinned`（硬约束）。
- 隐式触发（「我习惯/我喜欢 …」）→ 0.75，只进偏好，不进知识层。
- **冲突处理：版本化，不原地覆盖。** 同 key 新值 → 旧记录标 `supersededById`、新记录 `version+1`，
  历史留痕可回滚；读取时只取 active 记录。
- **决策层写入**：过闸门时固化 `solution + assumptions(=risks) + outcome`，
  通过才算知识，驳回只算审计。

### 6.3 读取与预算（按 token 水位触发，不按轮次）

**核心修正**：压缩的触发条件是 **token 水位**，不是「满 8 轮」。8 轮只是思维上限，防止无限膨胀；真正决定「压不压」的是每一轮实时算出来的 token 数。

拼 prompt 的顺序与配额（总预算 = 模型上下文窗口 × 安全系数 **0.7**）：

> 0.7 而不是 0.8：0.8 只算了输入，没给输出留位置。真实模型 `max_tokens` 通常占窗口 20%~30%，
> 输入吃满 80% 会直接把输出挤掉。这是 v1.3 的修正。

| 段 | 配额 | 说明 |
|---|---|---|
| system + 角色约束 | 15% | 固定，不裁剪 |
| 长期偏好（top 3 + pinned 全留） | 15% | 先 tags 硬过滤，再按打分排序 |
| 摘要 | 20% | 四字段，超配额先截「未解决问题」 |
| 工具结果 / 检索片段 | 20% | **单独占额，不许无限灌** |
| 最近若干轮原文 | 25% | 从最近往前装，装不下即停 |
| 预留 | 5% | 不许侵吞 |

#### 6.3.1 三重水位（每轮实时判定）

| 水位 | 阈值（占上下文窗口） | 动作 |
|---|---|---|
| 绿 | < 60% | 不压缩，正常装配 |
| 黄（警戒） | 60%–75% | 启动**后台**异步增量摘要，本轮不动上下文，只排队 |
| 橙 | 75%–85% | 同步执行**轻量压缩**：折叠最旧 1–2 轮进摘要、截断工具结果 |
| 红（强制） | > 85% | 同步执行**强制压缩**：旧轮全部折叠，只保近 2 轮 + 摘要；仍超则对当前用户输入做分段处理 |

判定点在**两处**，缺一不可：

1. **写入后**（每轮追加完消息立即算，决定要不要排后台摘要）
2. **装配前**（真正拼 prompt 之前再算一次，因为本轮可能又加了工具结果和检索片段）

#### 6.3.2 压缩阶梯（从便宜到贵，红了才逐级下探）

```
① 丢弃工具原始返回，换成结构化摘要（大 JSON 最吃 token，先砍它）
② 折叠最旧一轮 → 增量并入摘要（只改变化字段，不重写全文）
③ 截断摘要细节（先保「已确认决策」「未解决问题」，后砍「涉及文件」长列表）
④ 降级低置信偏好（只裁非 pinned；pinned 任何水位都不动）
⑤ 当前输入分段：先摘要式回显再展开处理，截断必须显式标记「已截断」
```

**增量摘要**是关键：每次只把最旧的一两轮「并入」现有摘要，不重写。重写会导致摘要漂移（每次措辞不同，几轮后失真），所以摘要要幂等：同一批轮次重复折叠，结果必须一致。

#### 6.3.3 token 怎么算

- 有真模型时：用返回的 `usage` 校准，得到本模型的经验系数（中文 1 字 ≈ 1 token，英文 4 字符 ≈ 1 token，实际按 usage 修正）。
- 无 key / Mock 时：本地估算器，中文按字数、英文按 4 字符折算，系数保守取 1.2 倍（宁可早压，不可超窗）。
- 预留 20% 误差余量，写死不允许 100% 填满。

#### 6.3.4 别再靠「轮次满 8」这种硬门槛

轮次数只能当护栏（超过 8 轮无条件折叠一轮），**不能当触发器**。因为一条用户消息可能就 3000 token，第二轮就爆；反过来 8 轮闲聊也可能只占 2%。所以：**轮次管上限，token 管触发。**

### 6.4 遗忘

- 长期偏好：`ttlDays` 到期 → 不再进 prompt，但**不删**，留在文件里可审计。
- 被取代的版本：标 `supersededById`，不删，供回溯「上次为什么那么定」。
- 工作记忆：被折叠进摘要且已过挤压阈值后移出，**移出前必须先确认已被摘要吸收**，否则不许丢。

### 6.5 检索：先硬过滤，再打分（不引向量库的替代方案）

```
① 硬过滤：按 tags（frontend / backend / location / work / constraint）框范围
② 阈值：confidence ≥ 0.7 才参与
③ 打分：score = confidence × 时间衰减(30 天半衰) × 使用频率加成
④ 限量：top_k = 3，硬上限 5
```

一句话：**相似不等于相关。** 先按元数据把范围框死，再谈相似度，比纯 embedding 检索稳得多。
本项目不引向量库，用 tags + 关键词实现同一套「先过滤后排序」的逻辑，接口留好，换实现不改上层。

### 6.6 指标：没有这两个数，记忆只是背概念

| 指标 | 定义 | 用途 |
|---|---|---|
| memoryHitRate | 注入的偏好里被回答真正用上的比例 | 判断召回准不准 |
| memoryWasteRate | 注入了但完全没被提的比例 | 判断是否在浪费预算 |

实现口径：取记忆里的英文/数字标识（Vue3、Fastify…）在回答里匹配；纯中文暂不自动判定，
宁可算「未命中」也不虚报。两个数在 `done` 事件回传，面板直接显示。

### 6.7 存储接口

```ts
interface MemoryStore {
  read(userId, sessionId): Promise<MemorySnapshot>
  appendTurn(userId, sessionId, turn): Promise<void>
  writeSummary(userId, sessionId, s): Promise<void>
  readFacts(userId): Promise<Fact[]>
  upsertFacts(userId, facts): Promise<Fact[]>          // 版本化，不原地覆盖
  retrieveFacts(userId, opts): Promise<Fact[]>          // tags 硬过滤 + 打分 + top_k
  recordFactUsage(userId, keys): Promise<void>
  appendDecision(userId, d): Promise<void>
  readDecisions(userId, limit): Promise<DecisionRecord[]>
  readKnowledge(userId, limit): Promise<DecisionRecord[]>  // approved 派生
}
```

本期实现 `FileMemoryStore`（JSON + 每 session 一把写锁，串行队列防并发覆盖）。日后换 Redis/PG 只替换实现。

---

## 7. 大模型接入

```ts
interface LlmProvider {
  name: string
  chat(messages, opts): Promise<{ text: string; usage?: Usage }>
  classify(input, labels): Promise<{ label: string; confidence: number; reason?: string }>
  json<T>(messages, schema): Promise<T>
}
```

- `MockProvider`：规则生成，默认启用，保证 `git clone` 后无 key 可跑全链路。
- `OpenAICompatProvider`：`LLM_BASE_URL` / `LLM_API_KEY` / `LLM_MODEL`，走 `/v1/chat/completions`，兼容 DeepSeek、豆包、智谱等。
- 选择逻辑：**界面设置 > 环境变量 > Mock**。设置页保存即热切换（`PUT /api/settings` 后用新配置重建 provider），不用重启进程。
- 调用失败不再"一次就降级 Mock"，而是走韧性链（v1.9，见 §7.2）：**超时兜底 → 指数退避重试 → 切备模 → Mock 兜底**，每一跳都记账，事件里标 `degraded`。
- key 只落本机 `.data/settings.json`，`GET /api/settings` 只回 `sk-****1234` 打码值；前端不回传明文，传空字符串表示"保持不变"。
- 没有 key 时 `/api/settings/test` 明确返回「当前是 Mock，没真调模型」，不假装连通。

### 7.1 检索（RAG，v1.4）

```
query → 精确通道（强标识符：含数字/连字符/长度≥6）┐
                                                  ├→ RRF 融合 → 启发式重排 → 门槛(cov≥0.28) → 按预算注入
query → BM25（中文 2-gram + 英文词）              ┘
```

- 不引向量库/embedding：没 key 就没有 embedding，假向量是自欺。融合逻辑里留 `VectorChannel` 位，接入后不改上层。
- 融合用 RRF 而非分数加权：BM25 分值域 0~20、余弦 0~1，直接加会被一个通道单方面带偏。
- 门槛判定在检索层（`relevant` 标记），不在装配层：**没够格就当没查到**，不许拿"词面沾边"当依据。
- 注入片段与工具结果共用 `tools` 段配额，水位红了第一刀砍它（`trim-rag`，最便宜的一级）。
- 完整取舍见 [`rag-and-kg.md`](rag-and-kg.md)（存几份、七段链路、优缺点、什么时候上 KG/GraphRAG）。

**这是 v2 最重要的工程约束：没有 API Key 也能演示，有 Key 才是产线形态。**

---

### 7.2 可观测与韧性（v1.9）

**为什么单列一节**：面试里「你项目里大模型调用失败率多少」是分水岭——答得出说明真跑过，答不出等于自认 demo。

```
业务调用
   └─ ResilientProvider（src/llm/resilient.ts）
        ├─ 单次超时 attemptTimeoutMs（默认 60s，压测时压到 800ms）
        ├─ 失败归因 classifyFailure → 四类之一
        ├─ 可重试 → 指数退避 base*2^n ± 30% 抖动，最多 maxAttempts 次
        ├─ 仍失败 → 切 fallbacks（备模 → Mock，末级保证有输出）
        └─ 每次尝试都 metrics.record()（含 trace_id）
```

**四类归因（`src/llm/failure.ts`）与处置**

| 类 | 判定 | 可重试 | 处置 |
|---|---|---|---|
| `timeout_rate_limit` | AbortError/TimeoutError、429、529 | 是 | 退避重试，再切备模 |
| `format_tool` | 非法 JSON、工具名/入参白名单外 | 是（一次） | 重采样，仍错换模型 |
| `step_loop` | 步数上限、同工具同参重复、工具不存在 | 否 | 收敛交人，由 `onReactStop` 记账 |
| `protocol` | 5xx、连接被断、响应体为空 | 5xx 是，4xx 否 | 切备模 |

**两个成功率，必须分开报**

- 调用级 `successRate`：分母是**上游尝试次数**，衡量上游稳不稳；
- 请求级 `request.rate`：分母是**用户请求数**，衡量用户有没有被坑；降级成功算成功，但 `degraded` 单独计数。
- 只报一个都会被追问穿帮：只报调用级显得体验差，只报请求级像在美化。

**流式约束**：首字前允许重试与换模；**首字后只熔断不重试**——已吐给用户的字收不回，重试会重复输出。
前端保留已收到的部分并提示"回答可能不完整"。

**trace_id**：`src/obs/context.ts` 用 `AsyncLocalStorage`，`/api/chat` 入口生成，贯穿路由/调研/方案/闸门/落盘；
`SSE error` 带 `failureClass`、`retryable`、`traceId`，`done` 带 `traceId` 与 `callStats`。

**实测（本地故障注入，`npm run pressure`，300 轮，注入 13%）**：上游尝试 342 次、调用级成功率 87.7%、
请求级 100%、降级 0.3%、失败构成 超时限流 83.3%/格式 14.3%/协议 2.4%、整体 P50 152ms / P95 383ms、
首字 P50 178ms / P95 454ms。**边界：注入器是模拟上游，不是厂商 SLA；真实分布要上线采一周。**

**刻意没做**：指标不落 Prometheus（进程内存账本，重启清零）；没有熔断后的快速失败窗口（重试会把长尾拖长）；
不做并发限制（同一 thread 并发 resume 会互相覆盖，需上层加锁）。

---

## 8. API 契约

| 方法 | 路径 | 用途 | 备注 |
|---|---|---|---|
| POST | `/api/chat` | 发消息，返回 SSE 流 | body: `{sessionId, userId, message}` |
| POST | `/api/gate/:threadId` | 审批结果，恢复图 | body: `{approved, comment}`，返回 SSE |
| GET | `/api/memory/:sessionId` | 查看任务状态 / 偏好 / 决策 | 供右侧运行状态面板 |
| GET | `/api/memory/facts` | 全量 active 长期偏好 | 设置页表格用，不走检索打分 |
| POST | `/api/memory/facts` | 新增一条偏好 | `{key, value, tags?, pinned?}` |
| PUT | `/api/memory/facts/:key` | 改内容 / tags / 硬约束 | 改内容走版本化，改标记原地动 |
| DELETE | `/api/memory/facts/:key` | 删除某条长期记忆 | 用户可控记忆，加分点 |
| GET | `/api/settings` | 读模型配置（打码） | 含 `active` 当前生效 provider |
| PUT | `/api/settings` | 保存并热切换 | 空 `apiKey` 表示不改 |
| POST | `/api/settings/test` | 真调一次模型 | Mock 时明确返回未连通 |
| GET | `/api/rag/search` | 混合检索 | `q`、`topK`、`mode`（auto/page/chunk/both），返回 mode / reason / hits(pageRank,pageScore,stale) / pages |
| GET | `/api/rag/stats` | 索引规模 | 文档数 / 块数 / 目录 |
| GET | `/api/agent/write` | 待批写申请 | `sessionId` |
| POST | `/api/agent/write` | 放行/驳回 | `sessionId`、`id`、`approve`、`comment`；放行后落盘并重封该页 |
| GET | `/api/rag/structure` | 结构先行 | `{ docs, nav, pages, stale }`：页面清单 + 大纲 + 封存状态（导航页不参与打分） |
| GET | `/api/metrics` | 调用账本 | 调用级/请求级成功率、四类占比、P50·P95、首字延迟、额度、最近 50 条 |
| POST | `/api/metrics/reset` | 清零账本 | 压测与演示前重置 |
| GET | `/api/health` | 健康检查 | 返回 provider、版本、当前成功率 |

### SSE 事件协议

| event | data | 前端行为 |
|---|---|---|
| `session` | `{sessionId, threadId, traceId}` | 建连确认 |
| `text-delta` | `{delta}` | 追加到气泡 |
| `tool` | `{name, status: running\|ok\|error, args?}` | 工具状态条 |
| `gate` | `{threadId, plan, items[]}` | 渲染审批卡，等用户点 |
| `memory` | `{written: Fact[]}` | 记忆面板闪一下新增 |
| `rag` | `{doc, heading, score, injected}` | 只在真命中时出现，面板显示出处 |
| `done` | `{usage, memory, rag, ms, traceId, callStats, successRate}` | 收尾、解锁输入；带水位、本轮调用分类账与成功率 |
| `error` | `{code, failureClass, retryable, traceId, message}` | 按归因给提示：可重试的说"稍后重试"，不可重试的说"已切换备用" |

心跳：每 20s 一条注释行 `: ping`。响应头必须 `Cache-Control: no-cache`、`X-Accel-Buffering: no`。

---

## 9. 前端设计（你的主场，写细一点）

**技术栈**：Vite + Vue3 + TS，不引 UI 库（省 3MB，也省得被问「你就只会套组件」）。

```
web/src/
├── api/        sse.ts（fetch + ReadableStream 手写解析，支持 POST）
├── events/     registry.ts（event → renderer 映射表）
├── components/ MessageBubble / ToolStatus / GateCard / MemoryPanel
├── views/      ChatView
└── store/      session.ts（含断线重连与去重）
```

**核心设计：事件渲染注册表**

```ts
const renderers: Record<string, (e: SseEvent) => void> = {
  'text-delta': appendText,
  'tool': updateToolStatus,
  'gate': openGateCard,
  'memory': flashMemory,
  'done': finish,
}
```

新事件类型只加一行，不改主流程 —— 这就是 AG-UI 那套「事件类型驱动渲染」的最小实现，面试时这一个文件就能讲十分钟。

**GateCard 状态机**：`pending → submitting → approved/rejected → closed`；按钮点击后置灰防重复提交；驳回必须填意见（至少 2 字），因为意见要回注下一轮方案。

**SSE 细节**（要能答）：
- `EventSource` 只支持 GET，所以用 `fetch + ReadableStream` 自己解析
- 按 `\n\n` 切帧，按 `event:` 与 `data:` 提取，多行 data 用 `\n` 拼
- 断线用 `Last-Event-ID` 续传，前端按事件序号去重

---

## 10. 验收清单（一条命令全绿）

`npm run verify` 要跑完下面全部：

| 编号 | 断言 |
|---|---|
| V1 | 无 API Key 时启动成功，`/api/health` 报 `provider=mock` |
| V2 | `chat` 走完，SSE 至少收到 `session / text-delta / done` 三类事件 |
| V3 | `task` 路由在 gate 处停住，`done` 未发出，`docs/plan.md` 未写 |
| V4 | `POST /api/gate` 通过后继续跑完，`plan.md` 落盘 |
| V5 | 驳回后 revision+1，下一轮方案含驳回意见 |
| V6 | 记忆：第一轮「记住我用 Vue」→ 第二轮偏好里出现，且第三轮 prompt 装配包含它 |
| V7 | 记忆预算：塞 20 轮后装配结果不超配额，system 段完整；**且第二轮就塞一条 3000 token 的超长消息，必须立刻触发橙色压缩，不等 8 轮** |
| V7b | 摘要幂等：同一批轮次重复折叠，摘要内容完全一致（不漂移） |
| V7c | 水位判定：写入后与装配前各算一次，工具结果进入后不会撑破配额 |
| V8 | 路由 eval 20 条准确率 ≥ 85% |
| V9 | SSE 心跳存在，`Last-Event-ID` 续传不重复不丢事件 |
| V10 | 断网降级：provider 抛错时返回 `degraded=true`，不 500 |
| V11 | 压缩阶梯：红水位下按「工具摘要 → 折叠旧轮 → 截摘要 → 降偏好」顺序执行，越级不许 |

单测（`node:test`）覆盖 routing / memory / graph 三块，目标 ≥ 18 个用例（新增：水位判定、增量摘要幂等、压缩阶梯顺序）。

---

## 11. 分期

| 期 | 内容 | 产出 | 预计 |
|---|---|---|---|
| M1 | core 扩 routing / memory / llm，server 起 Fastify + SSE，Mock 跑通 | 后端可 curl 全链路 | 先做 |
| M2 | web：会话 + 审批卡 + 事件渲染 + 断线重连 | 浏览器能点完一次完整评审 | 第二 |
| M3 | 真 LLM provider + 路由 eval 集 | 有 key 走真模型，eval 出准确率 | 第三 |
| M4 | 记忆面板（查看/删除偏好）+ 指标面板 | 用户可控记忆 | 收尾 |

每期结束都要 `npm run verify` 全绿才进下一期，**不绿不推进**。

---

## 12. 取舍与风险（不藏）

| 风险 | 影响 | 处理 |
|---|---|---|
| 文件存储并发写 | 同 session 并发会互相覆盖 | 每 session 一把串行写队列，写入排队 |
| 真模型不稳定 | 演示翻车 | 默认 Mock，真模型失败自动降级并标记 |
| 记忆抽取靠 LLM 会抽错 | 脏记忆污染 prompt | 置信度门槛 + 可删除 + 保留 previousValue |
| SSE 经 Nginx 被缓冲 | 流式变「憋一大坨」 | 响应头 `X-Accel-Buffering: no` + 文档写明 proxy_buffering off |
| 不鉴权 | 不能公网部署 | README 顶部写明「本地演示，勿公网裸奔」 |
| workspaces 增加安装复杂度 | 「clone 就能跑」变脆 | 根目录一次 `npm i`，所有脚本收敛到根 |

---

## 13. 评审要点（请你确认这五条）

1. 前端用 **Vite + Vue3 + TS**（贴合你的简历与既有经验），不引 UI 库 —— 认不认？
2. 后端用 **Fastify** 而不是 NestJS（轻、SSE 直给；面试可讲选型理由）—— 认不认？
3. 不接真实向量库，RAG 走接口 + 内存实现 —— 够不够？
4. 记忆本期落**文件**，不引 Redis（避免你本地没环境跑不起来）—— 同不同意？
5. 分期按 M1→M4，每期验证不绿不推进 —— 按这个节奏？
</content>
