# 记忆系统 v3 方案（对齐 2026-11 面经口径）

> 起因：一份 135 篇 Agent 面经的统计里，39 篇问「记忆怎么设计」，是第五高频题。
> 本方案把原来的「工作 / 情景 / 语义」三层，升级成面试口径的
> 「短期上下文 / 任务状态 / 长期记忆（事件·知识·决策）」，
> 并补上三道工程闸：写入门槛、检索硬过滤、冲突消解。

## 1. 三层不是三个存储，是三个生命周期

| 层 | 回答什么问题 | 生命周期 | 本项目落地 |
|---|---|---|---|
| 短期上下文 | 这一轮模型要看什么 | 一次调用 | `assembleMemory` 每次现拼，不持久化 |
| 任务状态 | 当前任务走到哪、卡在哪 | 整个任务 | `TaskState`，结构化，不进摘要揉着 |
| 长期记忆 | 未来任务还能用什么 | 跨任务 | `Fact` / `Knowledge` / `DecisionRecord` |

**判定口诀**：短期是模型看得见的，长期是模型要去拿的。
存进文件不等于模型看得见——不装配进 `messages`，等于没存。

## 2. 长期记忆再分三层（写入门槛递减，价值递增）

| 子层 | 存什么 | 写入条件 | 本项目 |
|---|---|---|---|
| 事件层 Event | 原始交互日志，成功失败都记 | 无条件 | `turns` + 会话摘要 |
| 知识层 Knowledge | 可复用的经验 | **只收成功的任务** | `.data/memory/<user>/knowledge.json` |
| 决策层 Decision | 关键决策 + 前提约束 + 结论 | 过闸门时写 | `.data/memory/<user>/decisions.json` |

**铁律**：写入门槛必须高于读取门槛。失败任务的碎片只配当审计，不能进知识层污染检索源。

## 3. Token 预算与水位（修正）

- 原来 `safety = 0.8` → 改为 **0.7**。原因：0.8 只算了输入，没给输出留空间；
  真实模型 `max_tokens` 通常占窗口 20%–30%，输入吃满 80% 会直接截断输出。
- 段配额不变：system 15% / facts 15% / summary 20% / tools 20% / turns 25% / reserve 5%。
- 水位 60 / 75 / 85 不变，判定两处：写入后（异步排摘要）、装配前（同步压）。
- 压缩阶梯五级不变，新增一条：**`pinned` 事实任何水位都不许裁**。

## 4. 检索：先硬过滤，再打分（本项目没有向量库的替代方案）

向量检索在线上是「相似但无关」的重灾区。本项目用不引向量库的版本：

1. **硬过滤**：按 `tags`（frontend / backend / location / work / constraint）先框范围；
2. **阈值**：`confidence >= 0.7` 才参与；
3. **打分**：`score = confidence × 时间衰减 × 使用频率`；
4. **限量**：`top_k` 默认 3，硬上限 5，宁可少给不给错。

## 5. 冲突消解：版本化，不原地覆盖

- 每个 `Fact` 带 `version` / `updatedAt` / `ttlDays` / `supersededById`。
- 同 key 再次写入：旧记录标 `supersededById`，新记录 `version + 1`，历史留痕。
- TTL 到期：不再进 prompt，但文件里保留，可审计、可回滚。
- 装配时只取 `supersededById` 为空的 active 记录。

## 6. 决策复用：历史是假设，不是结论

`DecisionRecord` 存 `solution + assumptions + risks + outcome`。

复用前必须先核对前提：**当前工具事实 > 历史记忆**。
前提吻合才复用，不吻合就推翻，验证无效则给该条记忆降权。

本项目对应点：闸门 `plan + risks` 就是「方案 + 前提约束」，
`approve / reject` 就是 outcome，天然是决策层的写入时机。

## 7. 指标：没有指标的「记忆」= 背概念

- `memoryHitRate`：注入的偏好里，被回答真正用上的比例
- `memoryWasteRate`：注入了但完全没提的比例
- 两个数在 `done` 事件里回传前端，面板直接显示。

## 8. 本次改动清单

| 文件 | 改什么 |
|---|---|
| `src/memory/types.ts` | `Fact` 加 version/ttl/pinned/tags；新增 `TaskState`、`DecisionRecord` |
| `src/memory/store.ts` | 新增 `retrieveFacts`（硬过滤 + 打分）、`appendDecision`、`recordFactUsage`；`upsertFacts` 改版本化 |
| `src/memory/assemble.ts` | safety 0.7；pinned 优先；top_k=3；`usage.memory` 指标 |
| `src/memory/decision.ts` | 新增：从闸门结论生成 `DecisionRecord`、按 outcome 决定是否进知识层 |
| `src/memory/extract.ts` | `extractFacts` 补 tags；新增 `toTaskState` |
| `server/app.ts` | 用 `retrieveFacts` 取偏好；闸门结论落决策层；memory 端点返回三层 + 指标 |
| `web/store/session.ts` + `MemoryPanel.vue` | 面板展示三层 + 命中率 / 无关率 |
| `tests/memory-v3.test.ts` | 6 条：硬过滤、top_k、版本化、TTL、pinned、写入门槛 |

## 9. 明确不做（写进 README 的已知边界）

- 不引 Redis / Chroma / 向量库；不引外部 embedding。
- 不做跨进程 Checkpointer（`MemorySaver` 进程退出即丢）。
- 不做事件级断线回放（路线图 M3）。
