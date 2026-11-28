# langgraph-arch-gate

[![Node](https://img.shields.io/badge/node-%3E%3D20-brightgreen)](https://nodejs.org)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![TypeScript](https://img.shields.io/badge/TypeScript-strict-3178c6)](tsconfig.json)

把 AI 交付流水线里最贵的一步——**架构评审**——做成一个可暂停、可恢复、可追溯的 LangGraph 工作流。

> AI 写代码很快，但「写完不敢信」。真正卡住落地的不是生成能力，而是 **谁来确认、依据是什么、出问题能不能追回来**。这个项目把这三件事工程化。

完整设计说明见 [`docs/architecture.md`](docs/architecture.md)。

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

## 快速开始

```bash
npm ci
npm run demo      # 两个场景：评审通过 / 驳回后重写再通过
npm run verify    # 7 条断言验收
npm test          # 5 个单元测试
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
├── graph/     # nodes/*.ts, edges.ts, builder.ts
├── cli/       # demo.ts / verify.ts
└── index.ts
server/        # Fastify + SSE 端点
web/           # Vite + Vue3 前端
eval/          # 路由评估集（20 条）
tests/         # 四组测试：graph / routing / memory / server
docs/          # architecture.md（设计说明）
```

## 设计边界（已知，不藏）

- `MemorySaver` 仅进程内有效，进程退出即丢；跨进程需换 `SqliteSaver` / `PostgresSaver`
- `architect` 未接 LLM，方案为规则模板（这是为了让流程可被任何人复现）
- 无并发控制：同一 thread 并发 resume 会互相覆盖，生产需按 thread 加锁或队列串行化

## Roadmap

- [ ] 接入 `SqliteSaver`，提供跨进程续跑示例
- [ ] `architect` 接 LLM + 仓库上下文检索
- [ ] 闸门 payload 输出为前端审批卡（AG-UI 事件）
- [ ] 增加 eval 节点：评审结论 vs 最终 diff，量化返工率

## License

[MIT](LICENSE)
