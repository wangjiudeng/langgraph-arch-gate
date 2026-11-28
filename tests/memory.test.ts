import test from "node:test";
import assert from "node:assert/strict";
import { assembleMemory } from "../src/memory/assemble";
import { foldTurn, updateSummary } from "../src/memory/extract";
import { estimateTokens } from "../src/memory/tokens";
import { emptySummary, newTurn, type Fact, type Turn } from "../src/memory/types";

const SYSTEM = "SYSTEM-KEEP 你是架构闸门助手，回答要短。";

function turnsOf(count: number, chars: number): Turn[] {
  const out: Turn[] = [];
  for (let i = 0; i < count; i += 1) {
    const content = `第${i}轮：${"填".repeat(Math.max(1, chars))}`;
    out.push(newTurn(i % 2 === 0 ? "user" : "assistant", content, estimateTokens(content)));
  }
  return out;
}

test("短会话不压缩，水位为绿", () => {
  const a = assembleMemory({
    system: SYSTEM,
    turns: turnsOf(3, 30),
    summary: emptySummary(),
    facts: [],
  });
  assert.equal(a.level, "green");
  assert.deepEqual(a.steps, []);
});

test("单条超长消息在第二个回合就触发压缩，不等满 8 轮", () => {
  const long = `需求：${"改".repeat(3000)}`;
  // 场景：第一轮短、第二轮回复短，第三轮用户一次性灌 3000 字
  const turns: Turn[] = [
    newTurn("user", "帮我改个页面", 20),
    newTurn("assistant", "好的，说说改成什么样", 20),
    newTurn("user", long, estimateTokens(long)),
  ];
  const a = assembleMemory({
    system: SYSTEM,
    turns,
    summary: emptySummary(),
    facts: [],
    budget: { contextWindow: 4096 },
  });
  assert.ok(["orange", "red"].includes(a.level), `水位应被抬高，实际 ${a.level}`);
  assert.ok(a.steps.length > 0, "必须执行压缩阶梯");
  // 单条输入自身就撑爆窗口时，只能截断当前输入，且必须明确标记，不许静默丢
  assert.ok(a.steps.includes("truncate-current"), `应走到截断这一级，实际 ${a.steps.join(",")}`);
  const last = a.messages[a.messages.length - 1];
  assert.ok(last?.content.includes("已截断"));
});

test("折叠幂等：同一轮重复折叠不产生重复要点", () => {
  const t = newTurn("user", "确定用 Vue3 做前端", 20);
  const once = foldTurn(emptySummary(), t);
  const twice = foldTurn(once, t);
  assert.deepEqual(twice.notes, once.notes);
  assert.deepEqual(twice.foldedTurnIds, once.foldedTurnIds);
});

test("压缩后仍不丢 system，且 system 段完整", () => {
  const a = assembleMemory({
    system: SYSTEM,
    turns: turnsOf(30, 300),
    summary: emptySummary(),
    facts: [],
  });
  const systemMessage = a.messages[0];
  assert.equal(systemMessage?.role, "system");
  assert.ok(systemMessage.content.includes("SYSTEM-KEEP"));
});

test("装配总量受预算约束", () => {
  const a = assembleMemory({
    system: SYSTEM,
    turns: turnsOf(30, 300),
    summary: emptySummary(),
    facts: [],
  });
  assert.ok(
    a.usage.total <= a.usage.budget,
    `装配 ${a.usage.total} 超过预算 ${a.usage.budget}`,
  );
});

test("压缩阶梯顺序：先摘工具结果，再折叠旧轮", () => {
  const toolResults = [`接口返回：${"数据".repeat(2000)}`, `日志：${"错".repeat(2000)}`];
  const a = assembleMemory({
    system: SYSTEM,
    turns: turnsOf(10, 200),
    summary: emptySummary(),
    facts: [],
    toolResults,
    budget: { contextWindow: 4096 },
  });
  assert.ok(a.steps.length > 0);
  assert.ok(a.steps[0]?.startsWith("tool-summarize"), `首步应为工具结果摘要，实际 ${a.steps[0]}`);
});

test("低置信偏好不进 prompt，高置信进", () => {
  const facts: Fact[] = [
    { key: "pref.a", value: "低置信内容", confidence: 0.3, source: "implicit", updatedAt: "", hitCount: 0 },
    { key: "pref.b", value: "高置信内容", confidence: 0.9, source: "explicit", updatedAt: "", hitCount: 0 },
  ];
  const a = assembleMemory({ system: SYSTEM, turns: [], summary: emptySummary(), facts });
  const sys = a.messages[0]?.content ?? "";
  assert.ok(sys.includes("高置信内容"));
  assert.ok(!sys.includes("低置信内容"));
});

test("会话摘要四字段：目标 / 已确认 / 未解决 / 涉及文件", () => {
  const turn = newTurn("user", "确定用 Fastify，还要改 src/memory/assemble.ts，待下周补测试", 30);
  const s = updateSummary(emptySummary(), turn.content, turn);
  assert.ok(s.goal.length > 0);
  assert.ok(s.decisions.length > 0);
  assert.ok(s.open.length > 0);
  assert.deepEqual(s.files, ["src/memory/assemble.ts"]);
});
