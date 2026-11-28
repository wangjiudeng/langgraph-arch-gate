/**
 * 后端入口：只做协议转换与编排，业务在 core。
 * 端点：/api/chat、/api/gate/:threadId、/api/memory/:sessionId、/api/health
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { buildGraph, Command } from "../src/index";
import { createProvider, MockProvider, type LlmProvider } from "../src/llm/index";
import { routeMessage, type RouteDecision } from "../src/routing/router";
import { FileMemoryStore, type MemoryStore } from "../src/memory/store";
import { assembleMemory } from "../src/memory/assemble";
import { extractFacts, updateSummary } from "../src/memory/extract";
import { estimateTokens } from "../src/memory/tokens";
import { newTurn, type MemorySnapshot } from "../src/memory/types";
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
    version: "1.1.0",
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

    try {
      const result = await graph.invoke(
        new Command({ resume: { approved: Boolean(body.approved), comment: body.comment } }),
        { configurable: { thread_id: threadId } },
      );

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
    return reply.send({
      sessionId,
      summary: snapshot.summary,
      facts: snapshot.facts,
      turns: snapshot.turns.length,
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
  const assembled = assembleMemory({
    system: SYSTEM_PROMPT,
    turns: [...snapshot.turns, userTurn],
    summary,
    facts: snapshot.facts,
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
    sink.send("memory", { written: written.map((f) => ({ key: f.key, value: f.value })) });
  }

  sink.send("done", {
    usage: {
      promptTokens: assembled.usage.total,
      budget: assembled.usage.budget,
      ratio: assembled.usage.ratio,
      level: assembled.level,
      steps: assembled.steps,
      sections: assembled.usage.sections,
    },
    degraded,
    ms: Date.now() - startedAt,
  });
  sink.close();
}
