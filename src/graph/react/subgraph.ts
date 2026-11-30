/**
 * ReAct 子图：decide → act → decide … 到收敛。
 *
 * 三个刹车，缺一个这循环就会失控（面试也一定会问这个）：
 * 1. 步数上限（默认 6）：到顶强制收敛，不许"再查一下"无限轮回；
 * 2. 重复动作检测：同 tool + 同入参出现第二次 → 立即收敛（模型最常见的死循环就是重读同一文件）；
 * 3. 决策失败兜底：模型给了不存在的工具 / JSON 解析失败 / 超时 → 收敛，不抛错。
 *
 * 图是通用的：decider 换掉（规则 → 真模型）行为就变，循环结构不变。
 *
 * 写操作分两档：safe-write（草稿页）自动落；gated-write（改现有页）只收集申请单到
 * `pendingWrites`，由 server 发给人放行——子图自己绝不落盘。
 */
import { END, START, StateGraph } from "@langchain/langgraph";
import { ArchState, type State } from "../../domain/state";
import type { Tool, ToolResult } from "../../tools";
import type { Decider, ReactStep } from "./decider";

export type StopReason = "max_steps" | "repeat" | "invalid_tool";

export interface StopInfo {
  reason: StopReason;
  step: number;
  detail: string;
}

export interface InvestigateOptions {
  tools: Tool[];
  decider: Decider;
  maxSteps?: number;
  /** 刹车触发时回调：给指标层记 step_loop，不改图的返回值 */
  onStop?: (info: StopInfo) => void;
}

const OUT_CAP = 700;

function clip(text: string, limit = OUT_CAP): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

/** 从工具输出里抽《页名》和关键行，作为"观察"给下一步决策看 */
function findingsFrom(tool: string, output: string): string[] {
  const out: string[] = [];
  if (tool === "search_docs") {
    // 检索结论要留"哪一页哪一节 + 分数"，这是后面写方案时的依据
    const first = output.split("\n")[0] ?? "";
    out.push(`检索:${clip(first.replace(/\s+/g, " "), 160)}`);
  }
  for (const m of output.matchAll(/《([^》]+)》/g)) out.push(`page:${m[1]}`);
  if (out.length === 0) out.push(`${tool}:${clip(output.replace(/\s+/g, " "), 120)}`);
  return [...new Set(out)];
}

export function buildInvestigate(options: InvestigateOptions) {
  const maxSteps = options.maxSteps ?? 6;
  const byName = new Map(options.tools.map((t) => [t.name, t]));

  const decide = async (state: State) => {
    const ctx = {
      requirement: state.requirement,
      steps: state.investigation,
      findings: state.findings,
      maxSteps,
      tools: options.tools.map((t) => t.name),
    };

    // 已提交写申请：调研阶段的目的达到了，不许再"巡视"下去
    if (state.pendingWrites.length > 0) {
      const said = `已提 ${state.pendingWrites.length} 张写申请，等人工放行`;
      return { pending: { kind: "done" as const, summary: said }, reactDone: true, reactSummary: said };
    }

    // 刹车 1：步数上限
    if (state.investigation.length >= maxSteps) {
      options.onStop?.({ reason: "max_steps", step: state.investigation.length, detail: `到 ${maxSteps} 步上限` });
      return {
        pending: { kind: "done" as const, summary: `到 ${maxSteps} 步上限，按已有观察收口` },
        reactDone: true,
        reactSummary: `到 ${maxSteps} 步上限，按已有观察收口`,
      };
    }

    const d = await options.decider.decide(ctx);

    if (d.kind === "done") {
      return { pending: d, reactDone: true, reactSummary: d.summary };
    }

    // 刹车 2：重复动作 —— 同一工具同一入参第二次出现，说明它在原地打转
    const repeated = state.investigation.some((s) => s.tool === d.tool && s.input === d.input);
    if (repeated || !byName.has(d.tool)) {
      const why = repeated ? `重复调用 ${d.tool}(${d.input})，判定打转` : `工具 ${d.tool} 不存在`;
      options.onStop?.({
        reason: repeated ? "repeat" : "invalid_tool",
        step: state.investigation.length + 1,
        detail: why,
      });
      return {
        pending: { kind: "done" as const, summary: `${why}，收敛` },
        reactDone: true,
        reactSummary: `${why}，收敛`,
      };
    }
    return { pending: d };
  };

  const act = async (state: State) => {
    const plan = state.pending;
    if (!plan || plan.kind !== "tool") return {};
    const tool = byName.get(plan.tool)!;
    const res: ToolResult = await tool.run(plan.input).catch((err: unknown) => ({
      ok: false,
      output: `工具异常：${err instanceof Error ? err.message : String(err)}`,
    }));

    const step: ReactStep = {
      step: state.investigation.length + 1,
      tool: plan.tool,
      input: plan.input,
      thought: plan.thought,
      ok: res.ok || Boolean(res.request),
      output: clip(res.output),
    };

    // gated-write：只收集申请，不落盘
    if (res.request) {
      return {
        investigation: [step],
        findings: [`写申请:${res.request.doc}·${res.request.section}`],
        pendingWrites: [res.request],
        pending: null,
      };
    }

    return {
      investigation: [step],
      findings: findingsFrom(plan.tool, res.output),
      pending: null,
    };
  };

  const route = (state: State): "act" | "done" => (state.reactDone ? "done" : "act");

  return new StateGraph(ArchState)
    .addNode("decide", decide)
    .addNode("act", act)
    .addEdge(START, "decide")
    .addConditionalEdges("decide", route, { act: "act", done: END })
    .addEdge("act", "decide")
    .compile();
}
