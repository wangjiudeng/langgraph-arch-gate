import test from "node:test";
import assert from "node:assert/strict";
import { evaluate } from "../src/cli/eval-router";

test("路由评估集 20 条，准确率必须 ≥ 85%", async () => {
  const r = await evaluate();
  assert.equal(r.total, 20);
  assert.ok(
    r.accuracy >= 0.85,
    `准确率 ${(r.accuracy * 100).toFixed(1)}%，错判 ${JSON.stringify(r.misses)}`,
  );
});
