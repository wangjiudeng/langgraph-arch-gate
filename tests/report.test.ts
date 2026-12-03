import { test } from "node:test";
import assert from "node:assert/strict";
import { renderReviewReport } from "../src/domain/report";
import type { ReviewRecord } from "../src/domain/types";

const base: ReviewRecord = {
  requirement: "把控制台首页改成暗色主题",
  approval: { approved: true, comment: "同意" },
  plan: "目标：暗色主题\n方案：\n  1) 改 CSS 变量",
  revision: 0,
  decidedAt: "2026-12-03T06:00:00.000Z",
  violations: [],
};

test("干净通过：报告写「未发现越界」", () => {
  const md = renderReviewReport(base);
  assert.match(md, /结论：\*\*通过\*\*/);
  assert.match(md, /规则检查未发现越界/);
  assert.doesNotMatch(md, /例外放行/);
});

test("有 high 违规 + 例外理由：结论要写明，理由要引用", () => {
  const md = renderReviewReport({
    ...base,
    violations: [
      { ruleId: "R3-protected-path", severity: "high", file: "package.json", evidence: "命中受限路径", hint: "只允许人改" },
    ],
    overrideReason: "客户安全基线要求统一版本",
  });
  assert.match(md, /通过（含 1 条 high 违规例外放行）/);
  assert.match(md, /\| high \| R3-protected-path \| package\.json \|/);
  assert.match(md, /> 客户安全基线要求统一版本/);
});

test("驳回：结论明确，不出现通过字样", () => {
  const md = renderReviewReport({
    ...base,
    approval: { approved: false, comment: "改动面太大" },
  });
  assert.match(md, /结论：\*\*驳回（退回重写）\*\*/);
  assert.doesNotMatch(md, /结论：\*\*通过/);
});

test("报告声明与审计记录同源（客户关心的可追溯）", () => {
  const md = renderReviewReport(base);
  assert.match(md, /与 `docs\/reviews\/` 下的审计记录同源/);
});
