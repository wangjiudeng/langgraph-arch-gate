# langgraph-arch-gate

[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](tsconfig.json)
[![Version](https://img.shields.io/badge/version-1.13.0-4f8cff)](CHANGELOG.md)

> **方向调整（2026.12）**
> 这个项目停在「规则闸门」这一层，不再加功能。
> 原因很直接：它解决的那一半（查依赖是否越界）已经有成熟工具覆盖，比如 dependency-cruiser，而且做得比我全。
> 真正缺的是后一半——**谁签字、签完怎么留证、出问题能不能追回来**。这部分的思路我搬到了 [inspection-agent](https://github.com/wangjiudeng/inspection-agent) 继续做，那边是从识别到签字到台账的完整一圈。
> 仓库保留，代码可以跑，当作这条路走过的一步。

把 AI 交付流水线里最贵的一步——**架构评审**——做成一个可暂停、可恢复、可追溯的 LangGraph 工作流。

> AI 写代码很快，但「写完不敢信」。真正卡住落地的不是生成能力，而是 **谁来确认、依据是什么、出问题能不能追回来**。这个项目把这三件事工程化。

完整设计说明见 [`docs/architecture.md`](docs/architecture.md)；
v2 架构（记忆分层、路由、SSE 协议）见 [`docs/architecture-v2.md`](docs/architecture-v2.md)；
记忆 v3 方案（三层 + 水位 + 冲突消解 + 指标）见 [`docs/memory-v3.md`](docs/memory-v3.md)；
RAG 与知识图谱的取舍见 [`docs/rag-and-kg.md`](docs/rag-and-kg.md)。

## 它解决什么问题

| 问题 | 这个项目怎么解 |
|---|---|
| AI 直接落代码，架构错了返工极贵 | 评审节点前置，**架构不通过不落代码** |
| 无法回答「这行代码按什么依据改的」 | 结论落盘 `docs/plan.md`，作为唯一事实源 |
| 不可逆操作不敢交给 AI 自主执行 | `interrupt` 在闸门挂起，**人工确认后才继续** |
| 长流程断了要重头跑 | `Checkpointer` 每节点存档，同 `thread_id` 断点续跑 |
| 驳回意见丢失、反复犯同一个错 | `revise` 计轮次，意见回注下一轮方案 |

## 图结构

```mermaid
graph LR
    S((START)) --> A[scan<br/>扫描存量代码与技术栈]
    A --> B[architect<br/>产出架构方案]
    B --> C{gate<br/>⏸ interrupt}
    C -- approved --> D[apply<br/>落盘 docs/plan.md]
    C -- rejected --> E[revise<br/>计轮次 + 记录意见]
    E --> B
    D --> F((END))
```

- 节点是纯函数：读 state，返回局部更新
- 条件边只读 `decision`，**模型无法自己批准自己**
- `revise → architect` 形成评审闭环

## 四层架构

```
cli/    入口：demo（给人看）、verify（给机器验）
  ↑
graph/  编排：nodes / edges / builder
  ↑
infra/  脏活：repo-scanner、plan-writer、checkpointer 工厂
  ↑
domain/ 状态与类型：不依赖任何层
```

依赖严格单向：上层引下层，下层不回头。换框架只动 `graph/`，换存储只动 `infra/checkpointer.ts`。

## v1.1：从「状态机」升级成可用的 Agent 后端

v1 只有图和闸门，v1.1 补上了真实应用需要的四块：路由、分层记忆、模型接入、HTTP/SSE 服务。

| 能力 | 代码位置 | 关键设计 |
|---|---|---|
| 三层路由 | `src/routing/` | 规则 → 模型分类 → 阈值兜底；标签只有 chat / knowledge / task / memory |
| 分层记忆 | `src/memory/` | 工作记忆 + 结构化摘要（目标/已确认/未解决/涉及文件）+ 长期偏好；**按 token 水位压缩，不按轮次** |
| 模型接入 | `src/llm/` | `Mock` 与 `OpenAI 兼容`双实现，无 Key 自动降级，永不启动失败 |
| 服务端 | `server/` | Fastify + SSE，端点 `/api/chat`、`/api/gate/:threadId`、`/api/memory/:sessionId` |

### 启动并实测

```bash
npm run dev:server        # 默认 3001

curl -s http://127.0.0.1:3001/api/health
curl -N -X POST http://127.0.0.1:3001/api/chat \
  -H 'content-type: application/json' \
  -d '{"sessionId":"demo","message":"记住我用 Vue3 写前端"}'
```

返回的事件流（真实输出）：

```
event: session    {"sessionId":"demo","threadId":"demo","traceId":"..."}
event: route      {"label":"memory","confidence":0.95,"source":"rule"}
event: text-delta {"delta":"好的，记下了：我用 "}
event: memory     {"written":[{"key":"pref.framework.vue","value":"..."}]}
event: done       {"usage":{"level":"green","ratio":0.069}}
```

需求类消息会自动切到 `task` 路由并停在闸门：

```
event: route  {"label":"task","confidence":0.92}
event: gate   {"threadId":"...","plan":"...","items":[通过/驳回]}
# 审批通过：POST /api/gate/:threadId  {"approved":true,"comment":"同意"}
event: done   {"approved":true,"revision":0}
```

### 接真实大模型

代码已接好，填环境变量即生效，支持任何 OpenAI 兼容端点（DeepSeek / 豆包 / 智谱 / Moonshot / OpenAI）：

```bash
LLM_API_KEY=sk-xxx \
LLM_BASE_URL=https://api.deepseek.com/v1 \
LLM_MODEL=deepseek-chat \
npm run dev:server
```

不填 Key 走 Mock，全链路照样跑通；真模型失败会自动降级 Mock 并标记 `degraded: true`，不会 500。

## v1.2：前端闭环（Vite + Vue3 + TS）

![闸门卡片](docs/screenshots/gate-card.png)

浏览器里能真的点一次「通过 / 驳回」，这套东西才算闭环。三个关键实现：

- **事件渲染注册表** `web/src/events/registry.ts`：`event → renderer` 映射，加一个新事件只加一行，主流程不动。
- **手写 SSE 解析** `web/src/api/sse.ts`：`EventSource` 只支持 GET，我们要 POST 带 body，所以用 `fetch + ReadableStream`，按空行切帧、按 `event:` / `data:` 提取、客户端序号去重。
- **审批卡状态机** `pending → submitting → approved/rejected`：提交时按钮置灰防重复，驳回不写理由直接拦。

| 前端文件 | 职责 |
|---|---|
| `web/src/store/session.ts` | 全部事件处理器 + 动作（发送、审批、刷记忆、删偏好） |
| `web/src/components/GateCard.vue` | 方案正文 + 意见输入 + 通过/驳回 |
| `web/src/components/MemoryPanel.vue` | 会话摘要 + 长期偏好，可逐条删除 |
| `web/src/components/ToolStatus.vue` | 路由标签、置信度、上下文水位、压缩步骤 |

启动（两个终端）：

```bash
npm run dev:server   # 3001
npm run dev:web      # 5173，/api 自动代理到 3001
```

打开 `http://localhost:5173`，输入「把登录页改成暗色主题」，就会看到闸门卡片；点「通过并落盘」，`docs/plan.md` 才会写。

![记忆面板](docs/screenshots/memory-panel.png)

## v1.3：记忆分层重做（对齐面经常见口径）

![记忆三层与指标](docs/screenshots/memory-v3.png)

面试里问「记忆怎么设计」，答「短期存 Redis、长期存 Chroma」基本就废了——那说的是存储介质，
不是模型视角。这一版按三个**生命周期**重做：

| 层 | 回答什么 | 落点 |
|---|---|---|
| 短期上下文 | 这一轮模型要看什么 | `assembleMemory` 每次现拼，不持久化 |
| 任务状态 | 当前任务走到哪、卡在哪 | `TaskState`，结构化，不与摘要混写 |
| 长期记忆 | 未来任务还能用什么 | 事件层 `turns/summary`、知识层、决策层 `decisions.json` |

四条硬规则：

- **写入门槛高于读取门槛**：只有通过闸门的方案进知识层，驳回的只留事件层当审计。
- **冲突不原地覆盖**：同 key 新值版本化（`version+1`，旧记录 `supersededById`），可回溯可回滚。
- **先硬过滤再打分**：`tags` 框范围 → 置信度阈值 → 时间衰减 + 使用频率 → `top_k=3`。不引向量库。
- **关键约束不裁**：标 `pinned` 的硬约束（「禁止重启核心数据库」）任何水位都不动。

另外把 `safety` 从 0.8 调到 0.7：0.8 只算了输入，没给输出留位置，真实模型输出会被挤掉。

给两条指标，避免「记忆」只是背概念：`memoryHitRate`（注入了但没用上的比例反过来看召回准不准）
和 `memoryWasteRate`（白白占预算的比例），随 `done` 事件回传前端，面板直接显示。

> 为什么不用向量库：静态规约写 Markdown 按路径读，比切碎片塞向量库再语义检索准；
> 动态记忆才需要检索层。本项目把检索层做成接口 + 文件实现，换 Chroma/PG 只替换实现，不改上层。

## v1.4：设置页 + 混合检索（可换模型、可改记忆、答得出 RAG）

![设置：模型接入](docs/screenshots/settings-model-v1.4.png)

这一版补的是「能被别人接手用」和「面试追问答得上」两块。

**设置页（顶栏「设置」）**

| 分页 | 做什么 |
|---|---|
| 模型接入 | 填 baseURL / model / apiKey / 超时，**保存即热切换**，不用重启；带「测试连接」和四个厂商预设（DeepSeek、智谱、Moonshot、OpenAI） |
| 长期记忆 | 表格直接增删改：改内容 → 版本化 `v2` 并留旧值，勾「硬约束」→ `pinned`，删 → 物理删除 |

三个约束写死在实现里：

- key 只落本机 `.data/settings.json`，接口永远只回 `sk-****1234` 这种打码值；
- 重复保存不传 key 时**不清空**原 key（避免误操作把配置抹了）；
- 没 key 一律落回 Mock，`/api/settings/test` 会明说「当前是 Mock，没真调模型」，不假装连通。

**长期记忆为什么搬进设置、短期为什么不展示**

短期上下文是这一次对话的原文 + 结构化摘要，按 token 水位每轮重算，人工维护没有意义——
所以界面上只给「水位 + 压缩步骤」这个结果（绿/黄/橙/红 + 本级压了什么），不给改内容。
长期偏好是跨会话、稳定、需要人工纠偏的，才做成可编辑表格。这个划分本身就是对「短期 vs 长期」的回答。

**混合检索（RAG）**

![主面板：水位 / 检索 / 指标](docs/screenshots/panel-v1.4.png)

```
query → 精确通道（强标识符） ┐
                            ├→ RRF 融合 → 启发式重排 → 门槛判定 → 按 token 预算注入
query → BM25（中文 2-gram）  ┘
```

- 精确通道只认**强标识符**（含数字、连字符、长度 ≥ 6），`React` 这种常见词不算——否则「帮我写个 React 组件」会把架构文档捞出来；
- 融合用 RRF，不对分数加权求和（BM25 分值域 0~20，余弦 0~1，直接加等于让一个通道单方面决定排序）；
- 注入门槛 `coverage ≥ 0.28` 或强标识符命中过半，**没够格就当没查到**，不许拿"词面沾边"当依据；
- 检索片段进 system 的【检索到的项目资料】，和工具结果共用 `tools` 配额，水位红了第一刀先砍它（`trim-rag`，最便宜）；
- 前端只在真命中时显示「哪篇文档 · 哪一节 · 综合分 · 注入几段」，没查到就写「凭上下文回答」。

实测：4 篇文档 46 块，`MemorySaver 跨进程` 命中《architecture.md · 七、已知边界》0.99 分；
`今天天气不错` 空召回；`记忆的 token 水位怎么触发压缩` 命中 6.3 节。

**没做的（面试照实说）**：没有向量通道（没 key 就没 embedding，假向量是自欺，接口留了 `VectorChannel` 位）、
没有 cross-encoder 真重排（现在是覆盖率 + 标题 + 强标识符的启发式打分）、没有增量重建。

## v1.5：把知识层从「块 RAG」改成「页面优先」

这一版是概念纠偏：知识层不是"一堆 chunk"，而是**一页一页的 wiki**。
检索单元从块改成页面，`docs/index.md` 当目录页，先拿结构再取证据。

```
docs/index.md（目录页，不参与打分）
      │  structure() → { docs, nav }
      ▼
按页面聚合分数 → 按页面定序 → 跨页轮流取一节 → pageRank / pageScore
```

三条硬约束：

- **导航页不许当证据**：`index.md` 的文本不切块、不打分，只通过 `GET /api/rag/structure` 以目录形式返回。
  否则「怎么设计记忆」这种问题会被目录页已命中一次，把真正的页面顶掉；
- **跨页轮流取，不做同页堆叠**：先保证每页出一节，名额还有剩再补各页第二块。
  一条 query 命中同一页三节，信息是重复的；三页各一节才是真覆盖；
- **页面分可解释**：`pageScore` = 该页所有块里的最高块分，`pageRank` = 页面在本次查询的名次，
  前端和日志都能直接说「这段证据来自第 2 篇页面」。

实测（5 篇 61 块）：

| query | 结果 |
|---|---|
| `MemorySaver 跨进程` | 三篇各一节：architecture.md 0.6678 / memory-v3.md 0.6677 / rag-and-kg.md 0.6603 |
| `wiki 和 RAG 区别` | rag-and-kg.md §5.1、architecture-v2.md §6.1、rag-and-kg.md §5（第 1 页补第二块） |
| `今天天气不错` | 空召回，不注入 |

**为什么不是"上向量库就完事"**：wiki 的价值在**入库时把理解做完**——一页讲一个主题、页面互链、人能 review。
块 RAG 把理解推到查询时，靠相似度碰运气；页面优先是把「结构」这一层显式化，代价是入库要花人工。
面试时这条要能说成一句：*正确性优先的知识用页面，覆盖率优先的档案用检索，多数团队最后是两者混着用*。

## v1.6：wiki 与检索怎么混用（一层真值、两种粒度、一条过期线）

v1.5 把检索单元从块改成页面，但所有 query 还是走同一条路。这一版补上"不同问法该走哪层"，
以及混用最大的隐患——页面悄悄过期。

**一条真值，两种粒度**

`docs/*.md` 既是人读的页面，也是切块的来源，所以"页面和原文打架"这种事故从结构上就不存在。
页面模式返回**整页原文 + 页内大纲 + 最相关一节**（截 1400 字），块模式只返回 400 字级别的证据。

**意图分流（`src/rag/route.ts`，三档、可解释）**

| query 特征 | 走哪 | 理由 |
|---|---|---|
| 数字 / 版本 / 文件名 / 报错词 / CamelCase 类名，无设计词 | `chunk` | 这些只可能在原文里 |
| "为什么 / 怎么设计 / 口径 / 区别 / 取舍 / 边界"，无真标识符 | `page` | 问的是结论与理由，切块会切掉上下文 |
| 两者都有 / 判断不出 | `both` | 页面给结论，块给证据 |

纯大写缩写（RAG / SSE / KG）不算标识符——`RAG 的优缺点` 该读整页，不是去 grep 字符串。
`GET /api/rag/search?mode=page|chunk|both` 可手动覆盖，方便对比同一 query 的两种结果。

**过期线（`src/rag/wiki.ts`）**

`docs/.wiki-manifest.json` 记每页封存 hash + 时间，`npm run wiki:seal` 重封。
页面改过但没重封 → `stale=true`，分数 ×0.9（**只让位、不排除**，过期不等于错），
注入文本前加「⚠该页封存后被改动，可能过期，与原文冲突时以原文为准」。

实测（5 篇 64 块，47 条测试）：

| query | 分流 | 结果 |
|---|---|---|
| `记忆为什么分三层，取舍是什么` | page | memory-v3.md 整页 9 节，pageScore 0.3252 |
| `端口 3001 报错 ECONNREFUSED 日志在哪` | chunk | architecture-v2.md §6.1，0.2037 |
| `MemorySaver 跨进程为什么会丢` | both | rag-and-kg.md §6 0.5346 + architecture.md 七、已知边界 0.4803 |
| 改过 memory-v3 未重封 | page | 该页 `stale=true`，分数被乘 0.9（0.4646 vs 0.4467 的另一页，仍排第一） |

**照实说**：页面是手写的，没有"从工单/日志编译成页"的编译层，所以 stale 现在只会被"人手改页没重封"触发。
接上编译层后它才是真正保护页面过期的机制。

## v1.7：ReAct 子图 —— 骨架确定，调研自主

v1.6 之前整张图是线性的（scan→architect→gate），"Agent 自主判断"只体现在路由那一下。这版补上真正的循环。

```
START → scan → investigate（decide ⇄ act，≤6 步）→ architect → gate → apply / revise → END
```

- **decide**：给 decider 看「需求 + 已做步骤 + 观察」，它决定下一步调哪个工具，或收口；
- **act**：执行只读工具，把结果写回观察，再回到 decide——**每次决策都基于上一次的观察**，不是预先排好的流水线；
- **三条刹车**：步数上限 6、同工具同入参第二次出现即判打转、决策失败/工具不存在则收敛（不抛 500）；
- **五个只读工具**：`list_files` / `read_file` / `search_code` / `search_docs` / `read_page`。路径沙箱只允许仓库内、且禁 `.git`/`.data`，`../` 与绝对路径直接拒；
- **两个 decider**：`RuleDecider` 零 Key 可跑（clone 下来就能演示循环），`LlmDecider` 有 Key 时走真模型，工具名不在白名单即收敛。

实测（本地无 Key，规则决策器）：

```
[react] 1. search_docs(给无人机控制台加批量航线导入) — 先看知识库有没有现成口径
        2. read_page(rag-and-kg.md) — 知识库命中了页面，整页读比切片准
        收口：观察够了，收口写方案
```

方案里会多出两行：`调研：Agent 自查 2 步（search_docs / read_page）` 和 `依据：检索:《rag-and-kg.md》…`——
**能说清"这条结论是哪一步查出来的"**，这是自主循环和黑盒循环的区别。

**为什么骨架不交给模型**：闸门（不可逆动作要过人）、落盘、驳回返工这三步，模型判断错一次代价就是改坏代码。
所以分工是——不可逆处确定性，探索处自主性。

## v1.8：Agent 能写，但改不动的要你点头

v1.7 只给了读权限，Agent 只会出方案。这版补上"写"，并用**权限分级**而不是"全给或全不给"。

| 工具 | 权限档 | 行为 |
|---|---|---|
| `list_files` / `read_file` / `search_code` / `search_docs` / `read_page` | read | 直接执行 |
| `append_note` | safe-write | 只新建 `docs/notes/*.md` 草稿页，**永不覆盖已有文件**，自动执行并留痕 |
| `write_doc` | **gated-write** | 改现有 wiki 页某小节：**不落盘**，只产出"写申请"（含 diff + 理由），等人放行 |

闭环是这样走的：

```
Agent 发现问题 → write_doc 生成申请（diff: 旧 300 字 / 新 300 字）
      → SSE write-request 推到前端 → 人点「放行，写入」
      → POST /api/agent/write 落盘 → 只重封这一页（不惊动其它页）→ 索引重建
```

三个细节，都是"能讲得出"的点：

- **放行才算已确认**：写成功后调 `resealDoc()` 只更新这一页的封存 hash，所以它不会立刻变成 `stale`；
  驳回则只记理由，文件一个字不动；
- **申请不落盘**：`prepareWriteDoc()` 只读文件、算 diff，写操作集中在 `applyWrite()`，由端点触发——
  子图自己永远没有写权限，这是"Agent 想改"和"Agent 改了"的边界；
- **草稿页可以自动写**：新结论先落 `docs/notes/`，重名自动换文件名，不覆盖任何现有文件；
  等它被验证过，再走 `write_doc` 的放行流程改进正文。

实测（本地无 Key，规则决策器）："给控制台加批量导入功能，并修正 memory-v3.md 里过时的预算口径"
→ `write-request` 带 diff → 点放行 → `docs/rag-and-kg.md` 新增小节、`stale` 列表不含它。

**为什么改现有页必须放行**：wiki 是"人和 Agent 共用的事实源"，Agent 自作主张改结论，比查不到更糟——
下一轮它和其它 Agent 都会读到错的。所以规则是：**能自己记笔记，不能自己改结论。**

## v1.9：失败率不是数字题，是闭环题

v1.8 之前，被问「你项目里大模型调用失败率多少」只能答"没统计过"——等于承认没上线过。
这版把**分类 → 重试 → 降级 → 追踪 → 记账**做成一条真的链，每个环节都有代码和测试。

| 层 | 做什么 | 代码 |
|---|---|---|
| 归因 | 失败压成四类：超时与限流 / 格式与工具错 / 超步死循环 / 协议异常 | `src/llm/failure.ts` |
| 韧性 | 单次超时兜底 → 指数退避重试（±30% 抖动）→ 切备模 → Mock 兜底 | `src/llm/resilient.ts` |
| 追踪 | 一个请求一个 `trace_id`，AsyncLocalStorage 贯穿，不用全局变量 | `src/obs/context.ts` |
| 记账 | 调用级失败率 / 请求级成功率 / 分类占比 / P50–P95 / 首字延迟 / 额度 | `src/obs/metrics.ts` |
| 出口 | `GET /api/metrics` 拉全量账本；SSE `error` 事件带 `failureClass` | `server/app.ts` |
| 验证 | 本地故障注入压测 + 7 条兜底断言 | `scripts/pressure.mts`、`tests/obs.test.ts` |

三个取舍，面试会被追问的那三句：

- **两个成功率，别只报一个**：调用级（分母=尝试次数）衡量上游稳不稳；请求级（分母=用户请求数）衡量用户有没有被坑。
  降级成功算请求成功，但会记 `degraded`——**降级不能美化成功率**；
- **流式首字后不重试**：已经吐给用户的字收不回，重试会把回答吐两遍。所以是「首字前重试，首字后熔断」；
- **不是所有接口都值得全量追踪**：闲聊按比例采样，核心链路才全量落库 + 多级止损。

本地故障注入实测（300 轮，注入 13% 上游抖动）：上游尝试 342 次，调用级成功率 **87.7%**，
请求级 **100%**，降级仅 1 次（0.3%），失败构成 超时限流 83.3% / 格式错 14.3% / 协议 2.4%，
整体 P50 152ms / P95 383ms，首字 P50 178ms / P95 454ms，额度 prompt 12.3 万 / completion 2.4 万 token。

**这不是厂商 SLA**：上游是按概率抛错的模拟器，只能证明降级链有效。真上线第一步是拿真实 Key 跑一周看真实错误码分布。

## 拿到别人的仓库里跑（不需要 clone 本项目）

`dist/arch-gate.mjs` 是打包好的单文件（16 KB，只用 Node 内置模块）。
拷到客户机器上直接跑，不联网、不装依赖、不动他的工程：

```bash
node arch-gate.mjs --root /path/to/repo --config arch-gate.json
```

`arch-gate.json` 写你自己仓库的分层，键是顶层目录名，值是「这一层允许 import 哪些层」：

```json
{
  "layers": {
    "web":      ["service", "domain"],
    "api":      ["service", "domain"],
    "service":  ["domain"],
    "domain":   []
  },
  "protectedPaths": ["^package\\.json$", "^\\.github/"]
}
```

- 配置里没出现的目录**不参与分层判定**，所以第一次跑不会满屏误报。
- 有 high 违规时退出码为 `1`，可直接当 CI 门禁：`node arch-gate.mjs --root . || exit 1`
- `--json` 输出机器可读结果，给流水线或报告用。
- 自己构建：`npm run build:cli`（esbuild，产物仍在 `dist/`）。

实测（模拟一个三层小仓库，只改一处 import）：

| | 违规 | 退出码 |
|---|---|---|
| service 反向 import web、web 越过 api 直连 | 3 条（high 3） | 1 |
| 把 service 那处 import 改成走 domain | 0 条 | 0 |

## 报告是自动出的，不是一条要人记着跑的命令

评审一结束（apply 落盘那一刻），同目录就会写两份文件：`docs/reviews/<时间>.json` 和 `<时间>.md`。
人只做两件事——**看报告、在闸门上签字**；没有「记得跑一下生成报告」这种环节。

`npm run report` 只是兜底：历史记录要按新模板重出一份、或只想单独导出某次评审时用。

## 快速开始

```bash
npm ci
npm run demo      # 两个场景：评审通过 / 驳回后重写再通过
npm run verify    # 7 条断言验收
npm test          # 66 个单元测试
npm run pressure  # 故障注入压测（300 轮，输出分类看板）
npm run typecheck # strict 类型检查
```

不需要任何模型 API Key。`architect` 节点用规则生成方案，保证 clone 下来就能跑；换成 LLM 调用即是产线形态（见 `src/graph/nodes/architect.ts`）。

## 运行示例

```
[1] 启动流水线 → 停在 gate 节点
    已暂停，等待人工确认（decision 仍为空）: true
    待审方案:
      目标：给无人机控制台加一个批量航线导入功能
      方案：
        1) 新增 arch-gate 模块承载评审逻辑，不改动既有调用方
        2) 评审结论写入 docs/plan.md，作为后续编码的唯一依据
        3) 编码前必须通过人工确认，未通过不落代码

[2] 人工确认通过 → 用同一 thread_id 恢复
    → 评审通过，已写入 docs/plan.md，可进入编码
```

## 目录

```
src/
├── domain/    # types.ts / state.ts
├── infra/     # repo-scanner.ts / plan-writer.ts / checkpointer.ts
├── graph/     # nodes/*.ts, edges.ts, builder.ts；react/：ReAct 子图（decide→act 循环）
├── llm/       # Mock / OpenAI 兼容双 Provider（运行期可从设置页热切换）
├── config/    # settings.ts：模型配置落 .data/settings.json，接口只回打码值
├── rag/       # chunk（切块）/ bm25 / index（精确+BM25→RRF→页面聚合→跨页取节）/ route（意图分流）/ wiki（封存与 stale）
├── routing/   # 三层路由：规则短路 → 小模型分类 → 阈值兜底
├── tools/     # 五个只读工具 + 两个写工具（append_note 草稿 / write_doc 需放行）+ 路径沙箱
├── obs/       # metrics（四类看板 + P50/P95 + 额度）/ context（trace_id）
├── memory/    # types / store / assemble / extract / decision / score / tokens
└── llm/       # provider 工厂 / mock / openai 兼容 / failure（四类归因）/ resilient（超时·退避·降级）
    cli/       # demo.ts / verify.ts / eval-router.ts
server/        # Fastify + SSE 端点
web/           # Vite + Vue3 前端
eval/          # 路由评估集（20 条）
tests/         # 十一组测试：graph / routing / memory / memory-v3 / server / rag / settings / wiki / react / write / obs（66 条）
docs/          # index.md（wiki 目录页）/ architecture.md / architecture-v2.md / memory-v3.md / rag-and-kg.md
```

## 设计边界（已知，不藏）

- `MemorySaver` 仅进程内有效，进程退出即丢；跨进程需换 `SqliteSaver` / `PostgresSaver`
- `architect` 有 Key 时用真模型出方案，无 Key 回落规则模板（保证 clone 下来能跑）
- 知识层是手写页面 + 人工封存，没有页面编译（自动把新文档整理成一页 wiki）
- 写权限分三档：读直接跑、草稿页自动写、改现有页必须人放行；仍没有执行命令类工具
- 写申请队列在内存里，服务重启即丢（要持久化就落 `.data/agent/pending/`，没做）
- 规则决策器提的写申请内容质量有限（只拼检索依据），真模型（`LlmDecider`）才有像样的改写建议
- 无并发控制：同一 thread 并发 resume 会互相覆盖，生产需按 thread 加锁或队列串行化
- 不引向量库 / Redis / 外部 embedding：检索走 tags 硬过滤 + 打分，接口留好，换实现不改上层
- 记忆命中率是「英文/数字标识匹配」的粗口径，纯中文偏好暂不自动判定（不虚报命中）
- SSE 断线只有心跳保活 + 手动重发，**事件级回放（`Last-Event-ID`）与快照接口未实现**
- RAG 只有 BM25 + 精确通道，**没有向量通道**；重排是启发式打分，不是 cross-encoder
- 指标账本在进程内存：重启清零、单实例有效；多实例需推 Prometheus，没做
- 失败率数字来自本地故障注入（`scripts/pressure.mts`），**不是真实厂商压测**；真实错误码分布需上线后采一周
- 重试是同步退避，最坏情况把单请求拖长（2 次尝试 × 超时），没有做熔断后的快速失败窗口

## Roadmap

- [ ] 接入 `SqliteSaver`，提供跨进程续跑示例
- [x] `architect` 接真模型（v1.8，有 Key 即生效）
- [ ] 向量通道 `VectorChannel`：接一个 OpenAI 兼容 embedding 端点，RRF 融合逻辑已留位
- [ ] RAG 评估集：20~50 条「问题 → 应命中片段」，先量命中率再加组件
- [ ] 事件级断线续传：`GET /api/runs/:runId` 快照 + `GET /api/runs/:runId/events?after=seq` 回放
- [ ] 记忆命中率升级为 LLM 打标（覆盖纯中文偏好）
- [ ] 指标推 Prometheus + 多实例聚合（现在是进程内账本）
- [ ] 真实 Key 的一周长稳压测，采真实错误码分布
- [ ] 增加 eval 节点：评审结论 vs 最终 diff，量化返工率

## License

[MIT](LICENSE)
