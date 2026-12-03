import { test } from "node:test";
import assert from "node:assert/strict";
import { buildGraph, Command } from "../src/index";
import { extractChangedPaths } from "../src/graph/nodes/check";

const cfg = (id: string) => ({ configurable: { thread_id: id } });

test("从方案里能抠出要改的文件（含受限文件）", () => {
  const plan = `目标：给控制台加暗色主题
方案：
  1) 改 src/web/theme.ts 里的变量；
  2) 顺手升级 package.json 里的依赖；
  3) 不改 tsconfig.json。`;
  const got = extractChangedPaths(plan);
  assert.deepEqual(got.sort(), ["package.json", "src/web/theme.ts", "tsconfig.json"]);
});

test("方案动了 package.json：规则先报违规，再停在闸门", async () => {
  const app = buildGraph();
  const interrupted = await app.invoke(
    { requirement: "升级依赖，改 package.json 里的 fastify 版本" },
    cfg("t-violation-gate"),
  );
  assert.equal(interrupted.decision, null, "必须卡在闸门，不能自动往下");
  assert.ok(
    interrupted.violations.some((v) => v.ruleId === "R3-protected-path"),
    "动了依赖清单，规则要报 R3",
  );
  assert.doesNotMatch(interrupted.plan, /评审通过/, "未签字前不得落盘");
});

test("有违规但签字不写理由：按驳回处理，不进 apply", async () => {
  const app = buildGraph();
  const cfgOne = cfg("t-violation-no-reason");
  await app.invoke({ requirement: "改 package.json 加一个日志库" }, cfgOne);

  const after = await app.invoke(new Command({ resume: { approved: true } }), cfgOne);
  assert.equal(after.decision?.approved, false);
  assert.match(after.decision?.comment ?? "", /未填写放行理由/);
  assert.equal(after.revision, 1);
  assert.doesNotMatch(after.plan, /评审通过/);
});

test("填了理由才放行，理由进审计记录", async () => {
  const app = buildGraph();
  const cfgOne = cfg("t-violation-with-reason");
  await app.invoke({ requirement: "改 package.json 加一个日志库" }, cfgOne);

  const done = await app.invoke(
    new Command({ resume: { approved: true, overrideReason: "客户要求统一日志格式，法务已批" } }),
    cfgOne,
  );
  assert.equal(done.decision?.approved, true);
  assert.match(done.plan, /放行理由已记入/);
});
