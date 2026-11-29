/**
 * ReAct 的"思考"部分：决定下一步干什么。
 *
 * 两个实现共用一套契约，这是关键设计——
 * - RuleDecider：零 Key 也能跑，确定性、可单测（clone 下来就能演示循环）；
 * - LlmDecider：有 Key 时走真模型，输出不合规就收敛（不信任模型给的工具名）。
 *
 * 面试点：Agent 的自主性体现在"选哪个工具、要不要继续"，不在"能不能乱调"。
 */
import type { LlmProvider } from "../../llm/types";

export interface ReactStep {
  step: number;
  tool: string;
  input: string;
  /** 这一步的理由，日志和前端都展示它——不然循环是个黑盒 */
  thought: string;
  ok: boolean;
  output: string;
}

export interface ReactContext {
  requirement: string;
  steps: ReactStep[];
  findings: string[];
  maxSteps: number;
  /** 可用工具名，给 LLM 决策时列清单 */
  tools: string[];
}

export type ReactDecision =
  | { kind: "tool"; tool: string; input: string; thought: string }
  | { kind: "done"; summary: string };

export interface Decider {
  readonly name: string;
  decide(ctx: ReactContext): Promise<ReactDecision>;
}

/** 从需求里抽"值得去代码里搜"的标识符：英文词、数字、config 这类 */
function keywords(requirement: string): string[] {
  const out: string[] = [];
  const re = /[A-Za-z][A-Za-z0-9._-]{2,}|\d{2,}/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(requirement)) !== null) out.push(m[0]);
  return [...new Set(out)].slice(0, 3);
}

/**
 * 规则策略（固定四步，够用且好讲）：
 * 先查知识库口径 → 再查代码里有没有类似实现 → 命中页就整页读 → 收口。
 * 每一步都基于上一步的观察，这就是"看结果再决定"，不是预先排好的流水线。
 */
export class RuleDecider implements Decider {
  readonly name = "rule-react";

  async decide(ctx: ReactContext): Promise<ReactDecision> {
    const n = ctx.steps.length;
    const done = (summary: string): ReactDecision => ({ kind: "done", summary });

    if (n >= ctx.maxSteps) return done("到步数上限，按已有观察收口");

    const docMiss = ctx.steps.some((s) => s.tool === "search_docs" && s.output.includes("没查到"));
    const docHitPage = ctx.findings.find((f) => f.startsWith("page:"));

    if (n === 0) {
      return { kind: "tool", tool: "search_docs", input: ctx.requirement, thought: "先看知识库里有没有现成口径，别重复造轮子" };
    }
    if (n === 1) {
      if (docHitPage) {
        return { kind: "tool", tool: "read_page", input: docHitPage.slice(5), thought: "知识库命中了页面，整页读比切片准" };
      }
      const kw = keywords(ctx.requirement);
      if (kw.length > 0) {
        return { kind: "tool", tool: "search_code", input: kw[0]!, thought: `知识库没兜住，去代码里搜 ${kw[0]}` };
      }
      return { kind: "tool", tool: "list_files", input: "src", thought: "没有可搜的标识符，先看代码结构" };
    }
    // 修正类需求：已经读到页、观察里有可依据的内容 → 提一张改页申请，等人放行
    const wantsFix = /修正|更正|更新文档|改文档|改掉|过时|不对|错了/.test(ctx.requirement);
    if (wantsFix && docHitPage && n >= 2) {
      const page = docHitPage.slice(5);
      const evidence = ctx.findings.filter((f) => f.startsWith("检索:")).join("；") || ctx.findings.join("；");
      return {
        kind: "tool",
        tool: "write_doc",
        input: JSON.stringify({
          doc: page,
          section: "待补充：本轮核实结论",
          content: `（Agent 自查建议补充，待人工确认口径）依据：${evidence.slice(0, 400)}`,
          reason: `规则决策器发现文档可能过时：${ctx.requirement.slice(0, 60)}`,
        }),
        thought: "文档与当前事实不一致，提一张改页申请，交人判断",
      };
    }

    if (n === 2 && !docMiss && !docHitPage) {
      const kw = keywords(ctx.requirement);
      if (kw.length > 1) {
        return { kind: "tool", tool: "search_code", input: kw[1]!, thought: `再换一个关键词 ${kw[1]}，确认不是漏搜` };
      }
    }
    return done("观察够了，收口写方案");
  }
}

/**
 * 真模型决策：只给它「工具清单 + 已做的步骤 + 观察」，让它自己选下一步。
 * 三道保险：工具名不在清单 → 收敛；JSON 解析失败 → 收敛；步数上限 → 收敛。
 */
export class LlmDecider implements Decider {
  readonly name = "llm-react";

  constructor(
    private readonly provider: LlmProvider,
    private readonly allowed: string[],
  ) {}

  async decide(ctx: ReactContext): Promise<ReactDecision> {
    if (ctx.steps.length >= ctx.maxSteps) return { kind: "done", summary: "到步数上限，收口" };

    const prompt = [
      "你在一个架构评审 Agent 的调研阶段。只能调用下面这些只读工具，不允许别的。",
      `工具：${ctx.tools.join(", ")}`,
      `需求：${ctx.requirement}`,
      `已做步骤：${ctx.steps.map((s) => `${s.tool}(${s.input})`).join(" → ") || "无"}`,
      `观察：${ctx.findings.slice(-5).join(" | ") || "无"}`,
      '输出 JSON：{"kind":"tool","tool":"名字","input":"参数","thought":"为什么"} 或 {"kind":"done","summary":"收口"}',
    ].join("\n");

    try {
      const d = await this.provider.json<ReactDecision>([{ role: "user", content: prompt }]);
      if (d.kind === "done") return { kind: "done", summary: String(d.summary ?? "收口").slice(0, 200) };
      if (d.kind === "tool" && this.allowed.includes(d.tool)) {
        return { kind: "tool", tool: d.tool, input: String(d.input ?? "").slice(0, 400), thought: String(d.thought ?? "").slice(0, 200) };
      }
      return { kind: "done", summary: `模型给了不可用的工具 ${String(d.tool)}，收敛` };
    } catch {
      return { kind: "done", summary: "模型决策失败，收敛到规则结论" };
    }
  }
}
