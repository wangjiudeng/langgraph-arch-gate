/**
 * 后端入口：只做协议转换与编排，业务在 core。
 * 端点：/api/chat、/api/gate/:threadId、/api/memory/*、/api/settings、/api/rag/*
 *
 * v1.3：记忆按三层取用——检索走 retrieveFacts（硬过滤 + top_k），
 * 闸门结论落决策层，成功才进知识层；done 事件带记忆命中率指标。
 *
 * v1.4：新增设置页（模型配置热切换 + 长期记忆人工编辑）；
 * 新增混合检索（精确命中 + BM25 → RRF → 启发式重排），检索到材料才注入。
 */
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";
import { join } from "node:path";
import { buildGraph, Command } from "../src/index";
import { MockProvider, resolveProvider, withResilience, classifyFailure, type LlmProvider } from "../src/llm/index";
import { routeMessage, type RouteDecision } from "../src/routing/router";
import { FileMemoryStore, type MemoryStore, type FactPatch } from "../src/memory/store";
import { assembleMemory } from "../src/memory/assemble";
import { extractFacts, inferTags, toTaskState, updateSummary } from "../src/memory/extract";
import { estimateTokens } from "../src/memory/tokens";
import { scoreMemoryUsage } from "../src/memory/score";
import { buildDecision, qualifiesAsKnowledge } from "../src/memory/decision";
import { isFactActive, newTurn, type MemorySnapshot } from "../src/memory/types";
import { SettingsStore, toPublic } from "../src/config/settings";
import { RagIndex, RELEVANT_COVERAGE } from "../src/rag/index";
import { classifyRagMode, type RagMode } from "../src/rag/route";
import { MANIFEST_NAME, readManifest, resealDoc } from "../src/rag/wiki";
import { applyWrite, type WriteRequest } from "../src/tools/write";
import { metrics } from "../src/obs/metrics";
import { currentTraceId, newTraceId, runWithTrace } from "../src/obs/context";

/** Agent 写申请（等人放行的队列）：内存即可，重启丢是已知边界 */
const PENDING_WRITES = new Map<string, WriteRequest[]>();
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
  settingsStore?: SettingsStore;
  settingsPath?: string;
  rag?: RagIndex;
  ragDir?: string;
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
  const store = deps.store ?? new FileMemoryStore(deps.memoryRoot);
  const settingsStore = deps.settingsStore ?? new SettingsStore(deps.settingsPath);
  // ReAct 段接上真知识库；索引还没建好时 search_docs 返回空，不阻断主流程
  const graph = buildGraph({
    // 传 getter：设置页热切换模型后，architect 立刻用新的那个
    provider: () => provider,
    // 刹车就是"Agent 自己打转"这一类失败：到步数上限、重复动作、给不存在的工具
    onReactStop: (info) =>
      metrics.record({
        kind: "agent_stop",
        ok: false,
        failure: "step_loop",
        latencyMs: 0,
        traceId: currentTraceId(),
        provider: info.reason,
      }),
    searchDocs: (q, topK) =>
      rag.size === 0 ? [] : rag.search(q, { topK }).map((h) => ({ doc: h.doc, heading: h.heading, text: h.text, score: h.score })),
  });
  const rag = deps.rag ?? new RagIndex();
  const ragDir = deps.ragDir ?? join(process.cwd(), "docs");

  // 测试注入了 provider 就锁定它；否则每次配置变更后重建
  // 一律套上韧性包装：超时 → 退避重试 → 备模降级 → 记账。名字沿用底层，健康检查不变
  let provider: LlmProvider = withResilience(deps.provider ?? new MockProvider({ chunkDelayMs: 0 }), {
    traceId: currentTraceId,
  });
  let providerReady = Boolean(deps.provider);

  async function getProvider(): Promise<LlmProvider> {
    if (providerReady) return provider;
    const settings = await settingsStore.read();
    provider = withResilience(resolveProvider(settings.llm), { traceId: currentTraceId });
    providerReady = true;
    return provider;
  }

  // 注入的索引已经预加载过就不再扫盘，避免把测试语料覆盖掉
  let ragReady: Promise<void> | null = deps.rag && deps.rag.size > 0 ? Promise.resolve() : null;
  function ensureRag(): Promise<void> {
    if (!ragReady) {
      // 页面封存清单：封过且内容变了 → 该页标 stale，检索时轻降权并提示过期
      ragReady = readManifest(join(ragDir, MANIFEST_NAME))
        .then((manifest) => rag.loadDir(ragDir, { manifest }))
        .catch(() => undefined);
    }
    return ragReady;
  }

  app.addHook("onSend", async (_req, reply) => {
    reply.header("access-control-allow-origin", "*");
    reply.header("access-control-allow-headers", "content-type");
    reply.header("access-control-allow-methods", "GET,POST,PUT,DELETE,OPTIONS");
  });

  app.options("/*", async (_req, reply) => reply.code(204).send());

  app.get("/api/health", async () => {
    const p = await getProvider();
    const snap = metrics.snapshot();
    return { ok: true, provider: p.name, model: p.model, version: "1.9.0", successRate: snap.successRate };
  });

  app.get("/api/metrics", async () => metrics.snapshot());

  app.post("/api/metrics/reset", async () => {
    metrics.reset();
    return { ok: true };
  });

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
    const traceId = newTraceId("chat");
    sink.send("session", { sessionId, userId, threadId: sessionId, traceId });

    try {
      await runWithTrace({ traceId, sessionId }, async () => {
        const p = await getProvider();
        const snapshot = await store.read(userId, sessionId);
        const decision = await routeMessage(message, p);

        await handleRoute({
          decision,
          message,
          snapshot,
          sink,
          store,
          provider: p,
          graph,
          rag,
          ensureRag,
          startedAt,
          traceId,
        });
      });
      // 用户视角：这条请求最终有没有答案（降级成功也算成功）
      metrics.recordRequest(true);
    } catch (err) {
      metrics.recordRequest(false);
      // 失败要能定位：带上链路号和归因分类，否则线上只能靠猜
      const info = classifyFailure(err);
      sink.send("error", {
        code: info.code,
        failureClass: info.class,
        retryable: info.retryable,
        traceId,
        message: info.message.slice(0, 200),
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

  /* ---------- v1.4 设置页：模型配置热切换 ---------- */

  app.get("/api/settings", async () => {
    const settings = await settingsStore.read();
    const p = await getProvider();
    return { ...toPublic(settings), active: { provider: p.name, model: p.model } };
  });

  app.put("/api/settings", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const patch: Record<string, unknown> = {};
    if (typeof body.provider === "string") patch.provider = body.provider;
    if (typeof body.baseUrl === "string") patch.baseUrl = body.baseUrl;
    if (typeof body.model === "string") patch.model = body.model;
    if (typeof body.apiKey === "string") patch.apiKey = body.apiKey;
    if (typeof body.timeoutMs === "number") patch.timeoutMs = body.timeoutMs;
    if (body.clearKey === true) patch.clearKey = true;

    const next = await settingsStore.patch(patch);
    // 改了配置立刻生效：没有测试注入的 provider 时重建
    if (!deps.provider) {
      provider = resolveProvider(next.llm);
      providerReady = true;
    }
    return reply.send({ ...toPublic(next), active: { provider: provider.name, model: provider.model } });
  });

  app.post("/api/settings/test", async (_req: FastifyRequest, reply: FastifyReply) => {
    const p = await getProvider();
    if (p.name === "mock") {
      return reply.send({
        ok: false,
        provider: p.name,
        message: "当前是 Mock 模式，没有真实 key —— 填好地址和 key 再测。",
      });
    }
    const startedAt = Date.now();
    try {
      const res = await p.chat([{ role: "user", content: "只回复两个字：连通" }], { maxTokens: 32 });
      return reply.send({
        ok: true,
        provider: p.name,
        model: p.model,
        ms: Date.now() - startedAt,
        sample: res.text.slice(0, 60),
      });
    } catch (err) {
      return reply.send({
        ok: false,
        provider: p.name,
        ms: Date.now() - startedAt,
        message: err instanceof Error ? err.message : "调用失败",
      });
    }
  });

  /* ---------- v1.4 设置页：长期记忆人工增删改（全量 active，不走检索打分） ---------- */

  app.get("/api/memory/facts", async () => {
    const facts = await store.listActiveFacts("local-user");
    return { facts, count: facts.length };
  });

  app.post("/api/memory/facts", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const key = String(body.key ?? "").trim();
    const value = String(body.value ?? "").trim();
    if (!key || !value) return reply.code(400).send({ error: "key 与 value 必填" });

    const now = new Date().toISOString();
    const written = await store.upsertFacts("local-user", [
      {
        key,
        value,
        confidence: typeof body.confidence === "number" ? body.confidence : 1,
        source: "explicit",
        updatedAt: now,
        hitCount: 0,
        pinned: body.pinned === true,
        tags: Array.isArray(body.tags) ? (body.tags as string[]) : inferTags(value),
      },
    ]);
    return reply.send({ written: written[0] ?? null });
  });

  app.put("/api/memory/facts/:key", async (req: FastifyRequest, reply: FastifyReply) => {
    const { key } = req.params as FactParams;
    const body = (req.body ?? {}) as FactPatch;
    const patch: FactPatch = {};
    if (typeof body.value === "string") patch.value = body.value;
    if (typeof body.confidence === "number") patch.confidence = body.confidence;
    if (typeof body.pinned === "boolean") patch.pinned = body.pinned;
    if (Array.isArray(body.tags)) patch.tags = body.tags;
    if (typeof body.ttlDays === "number") patch.ttlDays = body.ttlDays;

    const updated = await store.patchFact("local-user", decodeURIComponent(key), patch);
    if (!updated) return reply.code(404).send({ error: "没有这条记忆" });
    return reply.send({ fact: updated });
  });

  app.delete("/api/memory/facts/:key", async (req: FastifyRequest, reply: FastifyReply) => {
    const { key } = req.params as FactParams;
    const ok = await store.deleteFact("local-user", decodeURIComponent(key));
    return reply.code(ok ? 200 : 404).send({ deleted: ok, key });
  });

  /* ---------- v1.4 RAG：混合检索（精确 + BM25 → RRF → 启发式重排） ---------- */

  // 结构先行：先给目录，再让调用方挑页，别一上来就整库检索
  // —— Agent 写申请：只收集，等人放行；放行后落盘并重封该页 ——
  app.get("/api/agent/write", async (req: FastifyRequest) => {
    const { sessionId = "" } = req.query as { sessionId?: string };
    return { pending: PENDING_WRITES.get(sessionId) ?? [] };
  });

  app.post("/api/agent/write", async (req: FastifyRequest, reply: FastifyReply) => {
    const body = (req.body ?? {}) as { sessionId?: string; id?: string; approve?: boolean; comment?: string };
    const sessionId = String(body.sessionId ?? "").trim();
    const id = String(body.id ?? "").trim();
    const list = PENDING_WRITES.get(sessionId) ?? [];
    const item = list.find((x) => x.id === id);
    if (!item) return reply.code(404).send({ error: "没有这条写申请（可能已处理或服务重启过）" });

    const rest = list.filter((x) => x.id !== id);
    if (rest.length > 0) PENDING_WRITES.set(sessionId, rest);
    else PENDING_WRITES.delete(sessionId);

    if (body.approve !== true) {
      return reply.send({ ok: true, rejected: true, id, comment: String(body.comment ?? "") });
    }

    const result = await applyWrite({ root: process.cwd() }, item);
    if (result.ok) {
      // 人放行过的改动才算"已确认"：重封这一页，别让它立刻变成 stale
      await resealDoc(join(process.cwd(), "docs"), join(process.cwd(), "docs", MANIFEST_NAME), item.doc).catch(() => undefined);
      ragReady = null; // 索引重建，下次检索读到的就是新内容
    }
    return reply.send(result);
  });

  app.get("/api/rag/structure", async () => {
    await ensureRag();
    const st = rag.structure();
    return {
      docs: st.docs,
      nav: st.nav.slice(0, 2000),
      pages: st.pages,
      stale: st.pages.filter((p) => p.stale).map((p) => p.doc),
      chunks: rag.size,
    };
  });

  app.get("/api/rag/stats", async () => {
    await ensureRag();
    return { docs: rag.docs, chunks: rag.size, dir: ragDir };
  });

  app.get("/api/rag/search", async (req: FastifyRequest, reply: FastifyReply) => {
    const { q = "", topK = "3", mode = "auto" } = req.query as {
      q?: string;
      topK?: string;
      /** auto = 按意图分流；page/chunk/both = 手动指定，便于对比 */
      mode?: string;
    };
    if (!q.trim()) return reply.code(400).send({ error: "q 必填" });
    await ensureRag();
    const route = classifyRagMode(q);
    const m: RagMode = mode === "page" || mode === "chunk" || mode === "both" ? mode : route.mode;
    const hits = rag.search(q, { topK: Number(topK) || 3 });
    const pages = m === "page" ? rag.searchPages(q, Number(topK) || 1) : [];
    return reply.send({
      q,
      mode: m,
      reason: route.reason,
      count: hits.length,
      pages: pages.map((p) => ({
        doc: p.doc,
        pageScore: p.pageScore,
        stale: p.stale,
        sealedAt: p.sealedAt,
        outline: p.outline,
        text: p.text.slice(0, 400),
      })),
      hits: hits.map((h) => ({
        id: h.id,
        doc: h.doc,
        heading: h.heading,
        text: h.text.slice(0, 240),
        score: h.score,
        pageRank: h.pageRank,
        pageScore: h.pageScore,
        stale: h.stale,
        signals: h.signals,
      })),
    });
  });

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
  rag: RagIndex;
  ensureRag: () => Promise<void>;
  startedAt: number;
  traceId: string;
}

/* 检索注入门槛改在 rag 层判定：coverage >= RELEVANT_COVERAGE 或强标识符命中一半 */

async function handleRoute(args: HandleArgs): Promise<void> {
  const { decision, message, snapshot, sink, store, provider, graph, rag, ensureRag, startedAt, traceId } = args;
  sink.send("route", {
    label: decision.label,
    confidence: Number(decision.confidence.toFixed(2)),
    source: decision.source,
    low: decision.low,
    reason: decision.reason,
  });

  if (decision.label === "task") {
    // ReAct 段的 search_docs 依赖知识库索引：先把索引建好，否则 Agent 只能空手摸代码
    await ensureRag().catch(() => undefined);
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
    // 写申请：Agent 只提申请，不落盘；人放行后走 /api/agent/write
    if (result.pendingWrites.length > 0) {
      PENDING_WRITES.set(snapshot.sessionId, result.pendingWrites);
      sink.send("write-request", {
        items: result.pendingWrites.map((w) => ({
          id: w.id,
          doc: w.doc,
          section: w.section,
          reason: w.reason,
          diff: w.diff,
        })),
      });
    }

    // Agent 自查过程：每一步用了什么工具、为什么、看到什么，都回给前端
    if (result.investigation.length > 0) {
      sink.send("react", {
        steps: result.investigation.map((x) => ({
          step: x.step,
          tool: x.tool,
          input: x.input.slice(0, 80),
          thought: x.thought,
          ok: x.ok,
        })),
        summary: result.reactSummary,
      });
    }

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
    sink.send("done", {
      revision: result.revision,
      plan: result.plan,
      ms: Date.now() - startedAt,
      traceId,
      react: { steps: result.investigation.length, summary: result.reactSummary },
      // 本次链路的成败账：面试演示时直接读这块，不用另外跑脚本
      callStats: metrics.snapshot().byClass,
      successRate: metrics.snapshot().successRate,
    });
    sink.close();
    return;
  }

  await runChat({ message, snapshot, sink, store, provider, rag, ensureRag, startedAt, traceId });
}

interface ChatArgs {
  message: string;
  snapshot: MemorySnapshot;
  sink: ReturnType<typeof startSse>;
  store: MemoryStore;
  provider: LlmProvider;
  rag: RagIndex;
  ensureRag: () => Promise<void>;
  startedAt: number;
  traceId: string;
}

async function runChat(args: ChatArgs): Promise<void> {
  const { message, snapshot, sink, store, provider, rag, ensureRag, startedAt } = args;
  const userId = snapshot.userId;
  const sessionId = snapshot.sessionId;

  const userTurn = newTurn("user", message, estimateTokens(message));
  const summary = updateSummary(snapshot.summary, message, userTurn);

  // 检索：先按这句话推断 tags 做硬过滤，再打分取 top 3；一条 tags 都不中就不硬过滤
  const tags = inferTags(message);

  // RAG：先查再说 —— 分数过线才注入，没过线当没查到（避免把"词面沾边"当依据）
  // 意图分流：口径类读整页，标识符类走块，混合类两者都给
  const ragRoute = classifyRagMode(message);
  let ragHits: Array<{ doc: string; heading: string; text: string; stale?: boolean; kind?: "page" | "section" }> = [];
  let ragTop: { doc: string; heading: string; score: number; mode?: RagMode; stale?: boolean } | null = null;
  try {
    await ensureRag();
    if (ragRoute.mode === "page") {
      const pages = rag.searchPages(message, 1);
      const page = pages[0];
      if (page && page.section && page.section.relevant) {
        ragHits = [
          {
            doc: page.doc,
            heading: `全页 ${page.outline.length} 节：${page.outline.slice(0, 4).join(" / ")}`,
            text: page.text,
            stale: page.stale,
            kind: "page",
          },
        ];
        ragTop = { doc: page.doc, heading: page.outline[0] ?? "整页", score: page.pageScore, mode: "page", stale: page.stale };
      }
    } else {
      const hits = rag.search(message, { topK: 3, candidateK: 8 });
      if (hits[0] && hits[0].relevant) {
        ragHits = hits
          .filter((h) => h.relevant || h.score > 0)
          .slice(0, 2)
          .map((h) => ({ doc: h.doc, heading: h.heading, text: h.text, stale: h.stale, kind: "section" as const }));
        ragTop = { doc: hits[0].doc, heading: hits[0].heading, score: hits[0].score, mode: ragRoute.mode, stale: hits[0].stale };
      }
    }
  } catch {
    // 索引没建起来不影响主流程
  }

  const recalled = await store.retrieveFacts(userId, {
    tags: tags.length > 0 ? tags : undefined,
    limit: 3,
  });

  const assembled = assembleMemory({
    system: SYSTEM_PROMPT,
    turns: [...snapshot.turns, userTurn],
    summary,
    facts: recalled,
    ragHits,
    taskState: toTaskState(sessionId, summary, "planning"),
  });

  let answer = "";
  let degraded = false;

  if (ragTop) {
    sink.send("rag", {
      doc: ragTop.doc,
      heading: ragTop.heading,
      score: ragTop.score,
      injected: assembled.rag.length,
      mode: ragTop.mode,
      stale: ragTop.stale ?? false,
    });
  }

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
    traceId: args.traceId,
    callStats: metrics.snapshot().byClass,
    successRate: metrics.snapshot().successRate,
    usage: {
      total: assembled.usage.total,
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
    rag: {
      injected: assembled.rag.length,
      threshold: RELEVANT_COVERAGE,
      mode: ragTop?.mode,
      stale: ragTop?.stale ?? false,
      top: ragTop,
    },
    degraded,
    ms: Date.now() - startedAt,
  });
  sink.close();
}
