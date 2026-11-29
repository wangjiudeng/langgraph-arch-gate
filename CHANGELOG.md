# Changelog

遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 规范。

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
