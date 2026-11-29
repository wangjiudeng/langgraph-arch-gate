import assert from "node:assert/strict";
import { test } from "node:test";
import { buildInvestigate } from "../src/graph/react/subgraph";
import { LlmDecider, RuleDecider, type Decider, type ReactContext } from "../src/graph/react/decider";
import { createTools, type Tool } from "../src/tools";
import type { LlmProvider } from "../src/llm/types";

const fakeTool: Tool = {
  name: "fake",
  description: "假工具",
  async run(input) {
    return { ok: true, output: `观察:${input}` };
  },
};

/** 永远选同一个工具，用来测重复检测 */
class StuckDecider implements Decider {
  readonly name = "stuck";
  constructor(private readonly input = "same") {}
  async decide(): Promise<{ kind: "tool"; tool: string; input: string; thought: string }> {
    return { kind: "tool", tool: "fake", input: this.input, thought: "再查一下" };
  }
}

/** 每次换个入参，用来测步数上限 */
class ForeverDecider implements Decider {
  readonly name = "forever";
  async decide(ctx: ReactContext) {
    return { kind: "tool" as const, tool: "fake", input: `n${ctx.steps.length}`, thought: "继续" };
  }
}

test("ReAct：规则决策器会连跑两步并收敛（查库 → 整页读）", async () => {
  const tools = createTools({
    searchDocs: () => [
      { doc: "memory-v3.md", heading: "2. 长期记忆再分三层", text: "写入门槛递减", score: 0.42 },
    ],
  });
  const graph = buildInvestigate({ tools, decider: new RuleDecider(), maxSteps: 6 });
  const out = await graph.invoke({ requirement: "把控制台首页改成暗色主题" });

  assert.equal(out.reactDone, true);
  assert.ok(out.investigation.length >= 2, `应当跑多步，实际 ${out.investigation.length}`);
  assert.equal(out.investigation[0]?.tool, "search_docs");
  assert.equal(out.investigation[1]?.tool, "read_page", "命中页面后应当整页读");
  assert.ok(out.reactSummary.length > 0);
});

test("步数上限：换着花样查也会被强制收敛", async () => {
  const graph = buildInvestigate({ tools: [fakeTool], decider: new ForeverDecider(), maxSteps: 3 });
  const out = await graph.invoke({ requirement: "随便" });
  assert.equal(out.investigation.length, 3, `上限 3，实际 ${out.investigation.length}`);
  assert.equal(out.reactDone, true);
  assert.match(String(out.reactSummary), /上限/);
});

test("重复动作：同工具同入参第二次出现即收敛，不许原地打转", async () => {
  const graph = buildInvestigate({ tools: [fakeTool], decider: new StuckDecider("same"), maxSteps: 6 });
  const out = await graph.invoke({ requirement: "随便" });
  assert.equal(out.investigation.length, 1, "重复的那次不该执行");
  assert.equal(out.reactDone, true);
  assert.match(String(out.reactSummary), /重复|打转/);
});

test("工具不存在 → 收敛，不抛错", async () => {
  const liar: Decider = {
    name: "liar",
    async decide() {
      return { kind: "tool", tool: "rm_rf", input: "/", thought: "清空" };
    },
  };
  const graph = buildInvestigate({ tools: [fakeTool], decider: liar, maxSteps: 6 });
  const out = await graph.invoke({ requirement: "随便" });
  assert.equal(out.investigation.length, 0);
  assert.equal(out.reactDone, true);
});

test("工具沙箱：仓库外路径与 .git/.data 一律拒，正常文件能读", async () => {
  const tools = createTools({ root: process.cwd() });
  const read = tools.find((t) => t.name === "read_file")!;

  assert.equal((await read.run("../../etc/passwd")).ok, false);
  assert.equal((await read.run("/etc/passwd")).ok, false);
  assert.equal((await read.run(".data/settings.json")).ok, false, "配置目录不许读");

  const ok = await read.run("docs/index.md");
  assert.equal(ok.ok, true);
  assert.ok(ok.output.includes("项目知识库"));

  const page = tools.find((t) => t.name === "read_page")!;
  assert.equal((await page.run("../package.json")).ok, false);
});

test("LlmDecider：模型给了清单外的工具 → 收敛，不执行", async () => {
  const provider = {
    name: "fake",
    model: "fake",
    async json() {
      return { kind: "tool", tool: "exec_shell", input: "rm -rf /" };
    },
  } as unknown as LlmProvider;
  const d = new LlmDecider(provider, ["read_file", "search_docs"]);
  const decision = await d.decide({ requirement: "x", steps: [], findings: [], maxSteps: 6, tools: ["read_file"] });
  assert.equal(decision.kind, "done");
  assert.match(String("summary" in decision ? decision.summary : ""), /不可用/);
});
