import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FastifyInstance } from "fastify";
import { buildServer } from "../server/app";
import { MockProvider } from "../src/llm/mock";
import { RagIndex } from "../src/rag/index";

const KEY = "sk-live-abcd1234efgh";

async function start(): Promise<{ app: FastifyInstance; base: string }> {
  const root = await mkdtemp(join(tmpdir(), "arch-gate-settings-"));
  const rag = new RagIndex();
  rag.loadTexts([
    {
      doc: "arch.md",
      raw: "## 已知边界\nMemorySaver 是内存存档，进程退出就没了。",
    },
  ]);
  const app = buildServer({
    provider: new MockProvider({ chunkDelayMs: 0 }),
    memoryRoot: root,
    settingsPath: join(root, "settings.json"),
    rag,
  });
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address();
  const port = typeof addr === "object" && addr ? addr.port : 3001;
  return { app, base: `http://127.0.0.1:${port}` };
}

async function json<T>(res: Response): Promise<T> {
  return (await res.json()) as T;
}

test("设置接口永远不回明文 key", async () => {
  const { app, base } = await start();
  try {
    const before = await json<{ llm: { hasKey: boolean } }>(await fetch(`${base}/api/settings`));
    assert.equal(before.llm.hasKey, false);

    const put = await fetch(`${base}/api/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openai-compat", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat", apiKey: KEY }),
    });
    const raw = await put.text();
    assert.equal(raw.includes(KEY), false, "响应里不许出现明文 key");

    const after = JSON.parse(raw) as { llm: { hasKey: boolean; keyMasked: string; model: string } };
    assert.equal(after.llm.hasKey, true);
    assert.equal(after.llm.model, "deepseek-chat");
    assert.ok(after.llm.keyMasked.includes("****"), "要做打码");
  } finally {
    await app.close();
  }
});

test("重复保存不写 key 时，原有 key 不被清空", async () => {
  const { app, base } = await start();
  try {
    await fetch(`${base}/api/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ apiKey: KEY }),
    });
    const res = await fetch(`${base}/api/settings`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-mini" }),
    });
    const body = await json<{ llm: { hasKey: boolean; model: string } }>(res);
    assert.equal(body.llm.hasKey, true, "空 apiKey 表示保持不变");
    assert.equal(body.llm.model, "gpt-4o-mini");
  } finally {
    await app.close();
  }
});

test("Mock 模式下「测试连接」要说清楚没真调模型", async () => {
  const { app, base } = await start();
  try {
    const body = await json<{ ok: boolean; message?: string }>(
      await fetch(`${base}/api/settings/test`, { method: "POST" }),
    );
    assert.equal(body.ok, false);
    assert.ok((body.message ?? "").includes("Mock"));
  } finally {
    await app.close();
  }
});

test("长期记忆可人工新增、修改、设硬约束、删除", async () => {
  const { app, base } = await start();
  try {
    const created = await json<{ written: { key: string; version: number } | null }>(
      await fetch(`${base}/api/memory/facts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key: "pref.editor", value: "用 VS Code", tags: ["work"] }),
      }),
    );
    assert.equal(created.written?.key, "pref.editor");
    assert.equal(created.written?.version, 1);

    const list1 = await json<{ count: number }>(await fetch(`${base}/api/memory/facts`));
    assert.equal(list1.count, 1);

    const edited = await json<{ fact: { value: string; version: number; previousValue?: string } }>(
      await fetch(`${base}/api/memory/facts/pref.editor`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ value: "用 Cursor" }),
      }),
    );
    assert.equal(edited.fact.version, 2, "改内容必须版本化");
    assert.equal(edited.fact.previousValue, "用 VS Code");

    const pinned = await json<{ fact: { version: number; pinned?: boolean } }>(
      await fetch(`${base}/api/memory/facts/pref.editor`, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pinned: true }),
      }),
    );
    assert.equal(pinned.fact.version, 2, "只改硬约束标记不产生新版本");
    assert.equal(pinned.fact.pinned, true);

    const del = await fetch(`${base}/api/memory/facts/pref.editor`, { method: "DELETE" });
    assert.equal(del.status, 200);
    const list2 = await json<{ count: number }>(await fetch(`${base}/api/memory/facts`));
    assert.equal(list2.count, 0);
  } finally {
    await app.close();
  }
});

test("检索接口能查到文档片段并带上命中信号", async () => {
  const { app, base } = await start();
  try {
    const res = await fetch(`${base}/api/rag/search?q=${encodeURIComponent("MemorySaver 跨进程")}&topK=2`);
    const body = await json<{ count: number; hits: Array<{ heading: string; signals: { strongRate: number } }> }>(res);
    assert.equal(body.count > 0, true);
    assert.equal(body.hits[0]?.heading, "已知边界");
    assert.equal(body.hits[0]?.signals.strongRate, 1);
  } finally {
    await app.close();
  }
});
