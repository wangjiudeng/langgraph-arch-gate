/**
 * 后端入口：只做协议转换与编排，业务在 core。
 * 端点：/api/chat、/api/gate/:threadId、/api/memory/:sessionId、/api/health
 *
 * v1.3：记忆按三层取用——检索走 retrieveFacts（硬过滤 + top_k），
 * 闸门结论落决策层，成功才进知识层；done 事件带记忆命中率指标。
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { buildGraph, Command } from "../src/index";
import { createProvider, MockProvider, type LlmProvider } from "../src/llm/index";
import { routeMessage, type RouteDecision } from "../src/routing/router";
import { FileMemoryStore, type MemoryStore } from "../src/memory/store";
import { assembleMemory } from "../src/memory/assemble";
import { extractFacts, inferTags, toTaskState, updateSummary } from "../src/memory/extract";
import { estimateTokens } from "../src/memory/tokens";
import { scoreMemoryUsage } from "../src/memory/score";
import { buildDecision, qualifiesAsKnowledge } from "../src/memory/decision";
import { isFactActive, newTurn, type MemorySnapshot } from "../src/memory/types";
import { startSse } from "./sse";

const SYSTEM_PROMPT = [
  "你是「架构闸门」助手，帮用户把开发需求走成一条可评审、可追溯的流程。",
  "回答要短、要有结论；不确定就说不确定。",
  "涉及不可逆动作时，先说清代价，等人工确认。",
].join("\n");

export interface ServerDeps {
  provider?: LlmProvider;
  store?: MemoryStore;
  memoryRoot?: string;
}

interface ChatBody {
  sessionId?: string;
  userId?: string;
  message?: string;
}

interface GateBody {
  approved?: boolean;
  comment?: string;
}

interface GateParams {
  threadId: string;
}

interface MemoryParams {
  sessionId: string;
}

interface FactParams {
  sessionId: string;
  key: string;
}

export function buildServer(deps: ServerDeps = {}): FastifyInstance {
  const app = Fastify({ logger: false });
  const provider = deps.provider ?? createProvider();
  const store = deps.store ?? new FileMemoryStore(deps.memoryRoot);
  const graph = buildGraph();

  app.addHook("onSend", async (_req, reply) => {
    reply.header("access-control-allow-origin", "*");
    reply.header("access-control-allow-headers", "content-type");
    reply.header("access-control-allow-methods", "GET,POST,DELETE,OPTIONS");
  });

  app.options("/*", async (_req, reply) => reply.code(204).send());

  app.get("/api/health", async () => ({
    ok: true,
    provider: provider.name,
    model: provider.model,
    version: "1.3.0",
  }));

  app.post("/api/chat", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as ChatBody;
    const sessionId = (body.sessionId ?? "").trim();
    const userId = (body.userId ?? "local-user").trim();
    const message = (body.message ?? "").trim();

    if (!sessionId) return reply.code(400).send({ error: "sessionId 必填" });
    if (!message) return reply.code(400).send({ error: "message 必填" });
    if (message.length > 4000) return reply.code(413).send({ error: "message 过长（上限 4000 字）" });

    const sink = startSse(reply);
    const startedAt = Date.now();
    const traceId = `${sessionId}-${Date.now().toString(36)}`;
    sink.send("session", { sessionId, userId, threadId: sessionId, traceId });

    try {
      const snapshot = await store.read(userId, sessionId);
      const decision = await routeMessage(message, provider);

      await handleRoute({
        decision,
        message,
        snapshot,
        sink,
        store,
        provider,
        graph,
        startedAt,
      });
    } catch (err) {
      sink.send("error", {
        code: "INTERNAL",
        message: err instanceof Error ? err.message : "未知错误",
      });
      sink.close();
    }
  });

  app.post("/api/gate/:threadId", async (req: FastifyRequest, reply: FastifyReply) => {
    const { threadId } = req.params as GateParams;
    const body = (req.body ?? {}) as GateBody;
    if (!threadId) return reply.code(400).send({ error: "threadId 必填" });
    if (!body.approved && !body.comment?.trim()) {
      return reply.code(400).send({ error: "驳回必须填写意见" });
    }

    const sink = startSse(reply);
    const startedAt = Date.now();
    sink.send("session", { sessionId: threadId, threadId, resume: true });

    const approval = { approved: Boolean(body.approved), comment: body.comment };
    const userId = "local-user";

    try {
      const result = await graph.invoke(new Command({ resume: approval }), {
        configurable: { thread_id: threadId },
      });

      // 决策层：不管通过还是驳回，这一次「怎么定的、前提是什么」都要留痕
      const record = buildDecision({
        sessionId: threadId,
        requirement: result.requirement,
        plan: result.plan,
        risks: result.risks,
        approval,
        revision: result.revision,
      });
      await store.appendDecision(userId, record);
      sink.send("decision", {
        id: record.id,
        outcome: record.outcome,
        solution: record.solution,
        assumptions: record.assumptions,
        // 写入门槛：驳回的方案只当审计，不进知识层
        knowledge: qualifiesAsKnowledge(record),
      });

      if (result.decision === null) {
        sink.send("gate", {
          threadId,
          revision: result.revision,
          plan: result.plan,
          items: [
            { id: "approve", label: "通过方案，落盘执行" },
            { id: "reject", label: "驳回并给出修改意见" },
          ],
        });
      } else {
        sink.send("done", {
          threadId,
          approved: result.decision.approved,
          revision: result.revision,
          plan: result.plan,
          ms: Date.now() - startedAt,
        });
      }
    } catch (err) {
      sink.send("error", { code: "GATE_FAILED", message: err instanceof Error ? err.message : "恢复失败" });
    } finally {
      sink.close();
    }
  });

  app.get("/api/memory/:sessionId", async (req: FastifyRequest, reply: FastifyReply) => {
    const { sessionId } = req.params as MemoryParams;
    const userId = "local-user";
    const snapshot = await store.read(userId, sessionId);
    const activeFacts = snapshot.facts.filter((f) => isFactActive(f));
    const allDecisions = await store.readDecisions(userId, 20);
    // 决策层按任务看：面板只展示本会话的决策，别的会话的留在知识层复用
    const decisions = allDecisions.filter((d) => d.sessionId === sessionId).slice(0, 5);
    const knowledge = await store.readKnowledge(userId, 5);
    const last = decisions[0];
    return reply.send({
      sessionId,
      // 任务状态：当前任务走到哪（task 路由不进摘要，所以目标用最近一条决策兜底）
      taskState: toTaskState(
        sessionId,
        { ...snapshot.summary, goal: snapshot.summary.goal || last?.requirement || "" },
        last ? "done" : "idle",
        {
          progress: last ? ["扫描仓库", "产出方案", "过闸门"] : [],
          pendingApprovals: 0,
        },
      ),
      // 事件层：原始日志与摘要
      summary: snapshot.summary,
      turns: snapshot.turns.length,
      // 长期记忆：active 事实（含被取代的历史，供审计）
      facts: activeFacts,
      factHistory: snapshot.facts.length,
      // 决策层 / 知识层
      decisions,
      knowledge,
    });
  });

  app.delete(
    "/api/memory/:sessionId/facts/:key",
    async (req: FastifyRequest, reply: FastifyReply) => {
      const { key } = req.params as FactParams;
      const ok = await store.deleteFact("local-user", decodeURIComponent(key));
      return reply.code(ok ? 200 : 404).send({ deleted: ok, key });
    },
  );

  return app;
}

interface HandleArgs {
  decision: RouteDecision;
  message: string;
  snapshot: MemorySnapshot;
  sink: ReturnType<typeof startSse>;
  store: MemoryStore;
  provider: LlmProvider;
  graph: ReturnType<typeof buildGraph>;
  startedAt: number;
}

async function handleRoute(args: HandleArgs): Promise<void> {
  const { decision, message, snapshot, sink, store, provider, graph, startedAt } = args;
  sink.send("route", {
    label: decision.label,
    confidence: Number(decision.confidence.toFixed(2)),
    source: decision.source,
    low: decision.low,
    reason: decision.reason,
  });

  if (decision.label === "task") {
    // 任务状态：结构化地告诉前端「现在走到哪一步」，而不是塞进摘要
    sink.send("task-state", {
      phase: "gating",
      goal: message.slice(0, 80),
      progress: ["扫描仓库", "产出方案", "等人工确认"],
      pendingApprovals: 1,
    });

    const result = await graph.invoke(
      { requirement: message },
      { configurable: { thread_id: snapshot.sessionId } },
    );
    if (result.decision === null) {
      sink.send("gate", {
        threadId: snapshot.sessionId,
        revision: result.revision,
        plan: result.plan,
        items: [
          { id: "approve", label: "通过方案，落盘执行" },
          { id: "reject", label: "驳回并给出修改意见" },
        ],
      });
      sink.close();
      return;
    }
    sink.send("done", { revision: result.revision, plan: result.plan, ms: Date.now() - startedAt });
    sink.close();
    return;
  }

  await runChat({ message, snapshot, sink, store, provider, startedAt });
}

interface ChatArgs {
  message: string;
  snapshot: MemorySnapshot;
  sink: ReturnType<typeof startSse>;
  store: MemoryStore;
  provider: LlmProvider;
  startedAt: number;
}

async function runChat(args: ChatArgs): Promise<void> {
  const { message, snapshot, sink, store, provider, startedAt } = args;
  const userId = snapshot.userId;
  const sessionId = snapshot.sessionId;

  const userTurn = newTurn("user", message, estimateTokens(message));
  const summary = updateSummary(snapshot.summary, message, userTurn);

  // 检索：先按这句话推断 tags 做硬过滤，再打分取 top 3；一条 tags 都不中就不硬过滤
  const tags = inferTags(message);
  const recalled = await store.retrieveFacts(userId, {
    tags: tags.length > 0 ? tags : undefined,
    limit: 3,
  });

  const assembled = assembleMemory({
    system: SYSTEM_PROMPT,
    turns: [...snapshot.turns, userTurn],
    summary,
    facts: recalled,
    taskState: toTaskState(sessionId, summary, "planning"),
  });

  let answer = "";
  let degraded = false;

  try {
    for await (const delta of provider.stream(assembled.messages)) {
      answer += delta;
      sink.send("text-delta", { delta });
    }
  } catch (err) {
    // 真模型挂了不许 500，降级 Mock 把话说完
    degraded = true;
    sink.send("error", {
      code: "LLM_DOWN",
      message: err instanceof Error ? err.message : "模型调用失败",
      degraded: true,
    });
    const fallback = new MockProvider({ chunkDelayMs: 0 });
    answer = "";
    for await (const delta of fallback.stream(assembled.messages)) {
      answer += delta;
      sink.send("text-delta", { delta });
    }
  }

  const assistantTurn = newTurn("assistant", answer, estimateTokens(answer));
  await store.appendTurn(userId, sessionId, userTurn);
  await store.appendTurn(userId, sessionId, assistantTurn);
  await store.writeSummary(userId, sessionId, assembled.summary);

  const facts = extractFacts(message);
  const written = await store.upsertFacts(userId, facts);
  if (written.length > 0) {
    sink.send("memory", {
      written: written.map((f) => ({ key: f.key, value: f.value, version: f.version ?? 1, pinned: Boolean(f.pinned) })),
    });
  }

  // 指标：注入了哪几条、真正被用上几条；用上的回写使用频次，给下一轮打分用
  const stat = scoreMemoryUsage(assembled.facts, answer);
  if (stat.hitKeys.length > 0) await store.recordFactUsage(userId, stat.hitKeys);

  sink.send("done", {
    usage: {
      promptTokens: assembled.usage.total,
      budget: assembled.usage.budget,
      ratio: assembled.usage.ratio,
      level: assembled.level,
      steps: assembled.steps,
      sections: assembled.usage.sections,
    },
    memory: {
      injected: stat.injected,
      pinned: stat.pinned,
      hit: stat.hit,
      wasted: stat.wasted,
      hitRate: stat.hitRate,
      wasteRate: stat.wasteRate,
      tags,
    },
    degraded,
    ms: Date.now() - startedAt,
  });
  sink.close();
}
