import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server/app";
import { MockProvider } from "../src/llm/mock";

async function startServer(): Promise<{ app: FastifyInstance; base: string }> {
  const root = await mkdtemp(join(tmpdir(), "arch-gate-test-"));
  const app = buildServer({ provider: new MockProvider({ chunkDelayMs: 0 }), memoryRoot: root });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 3001;
  return { app, base: `http://127.0.0.1:${port}` };
}

interface SseEvent {
  event: string;
  data: Record<string, unknown>;
}

function parseSse(raw: string): SseEvent[] {
  return raw
    .split("\n\n")
    .map((frame) => frame.trim())
    .filter((frame) => frame.startsWith("event:"))
    .map((frame) => {
      const lines = frame.split("\n");
      const event = lines[0]?.slice(6).trim() ?? "";
      const dataLine = lines.find((l) => l.startsWith("data:"));
      const json = dataLine ? dataLine.slice(5).trim() : "{}";
      return { event, data: JSON.parse(json) as Record<string, unknown> };
    });
}

test("健康检查：无 key 时 provider=mock", async () => {
  const { app, base } = await startServer();
  try {
    const res = await fetch(`${base}/api/health`);
    const body = (await res.json()) as { ok: boolean; provider: string };
    assert.equal(res.status, 200);
    assert.equal(body.ok, true);
    assert.equal(body.provider, "mock");
  } finally {
    await app.close();
  }
});

test("chat 全链路：session → route → text-delta → done", async () => {
  const { app, base } = await startServer();
  try {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-chat", message: "你好" }),
    });
    assert.equal(res.status, 200);
    const events = parseSse(await res.text());
    const names = events.map((e) => e.event);

    assert.ok(names.includes("session"), "要有建连事件");
    assert.ok(names.includes("route"), "要有路由结果");
    assert.ok(names.includes("text-delta"), "要有文本流");
    assert.ok(names.includes("done"), "要有收尾事件");

    const done = events.find((e) => e.event === "done");
    const usage = done?.data.usage as { level?: string; total?: number; budget?: number } | undefined;
    assert.ok(usage?.level, "done 里要带上下文水位");
    assert.ok((usage?.total ?? 0) <= (usage?.budget ?? 0), "装配不得超预算");

    const route = events.find((e) => e.event === "route");
    assert.equal(route?.data.label, "chat");
  } finally {
    await app.close();
  }
});

test("记忆写入与读取：说「记住」后偏好能查出来", async () => {
  const { app, base } = await startServer();
  try {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-mem", message: "记住我用 Vue3 写前端" }),
    });
    const events = parseSse(await res.text());
    assert.ok(events.some((e) => e.event === "memory"), "要发出记忆写入事件");

    const mem = await fetch(`${base}/api/memory/s-mem`);
    const body = (await mem.json()) as {
      facts: Array<{ key: string; value: string }>;
      summary: { goal: string };
    };
    assert.ok(body.facts.length > 0, "长期偏好应落库");
    assert.ok(body.facts[0]?.value.includes("Vue3"));
    assert.ok(body.summary.goal.length > 0, "会话摘要目标应写入");
  } finally {
    await app.close();
  }
});

test("task 路由停在闸门，审批通过后才落盘", async () => {
  const { app, base } = await startServer();
  try {
    const res = await fetch(`${base}/api/chat`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: "s-task", message: "把登录页改成暗色主题" }),
    });
    const events = parseSse(await res.text());
    const gate = events.find((e) => e.event === "gate");
    assert.ok(gate, "task 路由必须停在闸门，发出 gate 事件");
    assert.ok(!events.some((e) => e.event === "done"), "停闸门时不能发 done");

    const resume = await fetch(`${base}/api/gate/s-task`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ approved: true, comment: "同意" }),
    });
    const after = parseSse(await resume.text());
    const done = after.find((e) => e.event === "done");
    assert.ok(done, "审批通过后要走完");
    assert.equal(done?.data.approved, true);
  } finally {
    await app.close();
  }
});

test("驳回必须填写意见，否则 400", async () => {
  const { app, base } = await startServer();
  try {
    const res = await fetch(`${base}/api/gate/s-none`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ approved: false }),
    });
    assert.equal(res.status, 400);
  } finally {
    await app.close();
  }
});
