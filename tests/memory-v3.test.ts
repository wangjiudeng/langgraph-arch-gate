/**
 * 记忆 v3 用例：硬过滤、top_k、版本化、TTL、pinned 保底、写入门槛、命中率。
 * 这些是面试里真正会被追问的点，所以每条都要有可复跑的断言。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileMemoryStore } from "../src/memory/store";
import { assembleMemory } from "../src/memory/assemble";
import { buildDecision, qualifiesAsKnowledge } from "../src/memory/decision";
import { scoreMemoryUsage } from "../src/memory/score";
import { emptySummary, newTurn, type Fact } from "../src/memory/types";

async function newStore(): Promise<FileMemoryStore> {
  const root = await mkdtemp(join(tmpdir(), "memory-v3-"));
  return new FileMemoryStore(root);
}

function fact(over: Partial<Fact> & { key: string; value: string }): Fact {
  return {
    confidence: 0.9,
    source: "explicit",
    updatedAt: new Date().toISOString(),
    hitCount: 1,
    tags: ["general"],
    version: 1,
    ...over,
  };
}

test("检索先硬过滤：只要 backend，就不要 frontend 的记录", async () => {
  const store = await newStore();
  await store.upsertFacts("u1", [
    fact({ key: "pref.framework.vue", value: "用 Vue3", tags: ["frontend"] }),
    fact({ key: "pref.backend", value: "后端用 Fastify", tags: ["backend"] }),
  ]);
  const hit = await store.retrieveFacts("u1", { tags: ["backend"] });
  assert.equal(hit.length, 1);
  assert.equal(hit[0]?.key, "pref.backend");
});

test("top_k 限流：宁可少给，不给错", async () => {
  const store = await newStore();
  await store.upsertFacts(
    "u2",
    Array.from({ length: 6 }, (_, i) =>
      fact({ key: `pref.k${i}`, value: `偏好 ${i}`, tags: ["backend"], confidence: 0.9 }),
    ),
  );
  const hit = await store.retrieveFacts("u2", { tags: ["backend"], limit: 3 });
  assert.equal(hit.length, 3);
  const capped = await store.retrieveFacts("u2", { tags: ["backend"], limit: 99 });
  assert.ok(capped.length <= 5, "limit 必须硬上限 5");
});

test("冲突不原地覆盖：同 key 改值走版本化，旧记录留痕", async () => {
  const store = await newStore();
  await store.upsertFacts("u3", [fact({ key: "pref.city", value: "在合肥" })]);
  await store.upsertFacts("u3", [fact({ key: "pref.city", value: "在南京" })]);

  const all = await store.readFacts("u3");
  assert.equal(all.length, 2, "旧版本不许删");
  const active = all.filter((f) => !f.supersededById);
  assert.equal(active.length, 1);
  assert.equal(active[0]?.value, "在南京");
  assert.equal(active[0]?.version, 2);
  assert.ok(active[0]?.previousValue?.includes("合肥"));
});

test("TTL 到期：不再进 prompt，但文件里还在", async () => {
  const store = await newStore();
  const twoDaysAgo = new Date(Date.now() - 2 * 86_400_000).toISOString();
  await store.upsertFacts("u4", [fact({ key: "pref.old", value: "过期偏好", ttlDays: 1, updatedAt: twoDaysAgo })]);

  const hit = await store.retrieveFacts("u4", { minConfidence: 0.5 });
  assert.equal(hit.length, 0, "过期记录不许参与检索");
  assert.equal((await store.readFacts("u4")).length, 1, "过期不等于删除，审计要留");
});

test("pinned 保底：水位红了，硬约束也不许裁", () => {
  const facts: Fact[] = [
    fact({ key: "constraint.db", value: "禁止重启核心数据库", pinned: true, tags: ["constraint"] }),
    fact({ key: "pref.a", value: "普通偏好 A" }),
    fact({ key: "pref.b", value: "普通偏好 B" }),
    fact({ key: "pref.c", value: "普通偏好 C" }),
  ];
  const turns = Array.from({ length: 20 }, (_, i) =>
    newTurn("user", `第${i}轮：${"填".repeat(400)}`, 400),
  );
  const a = assembleMemory({
    system: "SYSTEM-KEEP",
    turns,
    summary: emptySummary(),
    facts,
    budget: { contextWindow: 4096 },
  });
  const sys = a.messages[0]?.content ?? "";
  assert.ok(sys.includes("禁止重启核心数据库"), "pinned 必须留在 system 里");
  assert.ok(a.facts.some((f) => f.pinned), "装配结果里 pinned 不许被裁掉");
});

test("写入门槛：驳回的方案进事件层，不进知识层", () => {
  const approved = buildDecision({
    sessionId: "s1",
    requirement: "把登录页改成暗色主题",
    plan: "# 方案\n1. 抽 theme token",
    risks: ["影响全局样式变量"],
    approval: { approved: true },
    revision: 0,
  });
  const rejected = buildDecision({
    sessionId: "s1",
    requirement: "把登录页改成暗色主题",
    plan: "# 方案\n1. 直接改 css",
    risks: ["会影响其他页面"],
    approval: { approved: false, comment: "过于粗暴" },
    revision: 1,
  });
  assert.equal(approved.solution, "方案");
  assert.deepEqual(approved.assumptions, ["影响全局样式变量"], "风险即前提，要跟着结论一起存");
  assert.equal(qualifiesAsKnowledge(approved), true);
  assert.equal(qualifiesAsKnowledge(rejected), false);
});

test("记忆指标：注入 3 条用上 1 条，无关率要能算出来", () => {
  const injected: Fact[] = [
    fact({ key: "pref.framework.vue", value: "用 Vue3 写前端" }),
    fact({ key: "pref.city", value: "在南京" }),
    fact({ key: "pref.work", value: "在大疆外包" }),
  ];
  const stat = scoreMemoryUsage(injected, "按你说的，继续用 Vue3 写。");
  assert.equal(stat.injected, 3);
  assert.equal(stat.hit, 1);
  assert.equal(stat.wasted, 2);
  assert.equal(stat.hitRate, 0.33);
  assert.deepEqual(stat.hitKeys, ["pref.framework.vue"]);
});
