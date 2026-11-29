import type { State } from "../../domain/state";
import type { LlmProvider } from "../../llm/types";

export const RISK_DEFAULTS = [
  "方案涉及新增依赖，需确认与既有技术栈兼容",
  "若评审结论不落盘，后续无法回答「这行代码按什么依据改的」",
];

/**
 * 节点 2：产出架构方案。
 *
 * 两种实现走同一个出口：
 * - 有 Key：把「需求 + 调研结论」交给模型，产出真方案；解析失败或超时回落模板；
 * - 无 Key：规则模板（保证 clone 下来整条链路可跑，这是可复现性的底线）。
 */
const PLAN_PROMPT = [
  "你是架构评审 Agent，产出一份可直接给评审人看的变更方案。",
  "要求：中文；不超过 8 行；必须包含 目标 / 现状 / 方案（3 条编号）/ 风险（至少 1 条）；",
  "只能基于下面的事实，不许编造文件、接口或数据。",
].join("\n");

function templatePlan(state: State): { plan: string; risks: string[] } {
  const lines = [
    `目标：${state.requirement}`,
    `现状：${state.files.length} 个源码/配置文件，主要技术栈 ${state.stack.join(", ") || "未识别"}`,
    "方案：",
    "  1) 新增 arch-gate 模块承载评审逻辑，不改动既有调用方；",
    "  2) 评审结论写入 docs/plan.md，作为后续编码的唯一依据；",
    "  3) 编码前必须通过人工确认，未通过不落代码。",
  ];

  if (state.investigation.length > 0) {
    const used = [...new Set(state.investigation.map((s) => s.tool))].join(" / ");
    lines.push(`调研：Agent 自查 ${state.investigation.length} 步（${used}），${state.reactSummary || "按观察收口"}`);
    const evidence = state.findings.filter((f) => /^(检索|search_docs|search_code):/.test(f)).slice(0, 2);
    if (evidence.length > 0) lines.push(`依据：${evidence.join("；")}`);
  }

  if (state.revision > 0) {
    lines.push(`修订说明：第 ${state.revision} 次修订，已吸收上一轮意见「${state.decision?.comment ?? "无"}」`);
  }

  return { plan: lines.join("\n"), risks: RISK_DEFAULTS };
}

/** 允许传实例，也允许传 getter：设置页热切换模型时，getter 能拿到最新那个 */
export type ProviderSource = LlmProvider | (() => LlmProvider);

export function createArchitectNode(provider?: ProviderSource) {
  return async function architectNode(state: State) {
    const fallback = templatePlan(state);
    const p = typeof provider === "function" ? provider() : provider;
    if (!p || p.name === "mock") return fallback;

    const facts = [
      `需求：${state.requirement}`,
      `现状：${state.files.length} 个源码/配置文件；技术栈 ${state.stack.join(", ") || "未识别"}`,
      `调研：${state.investigation.map((x) => `${x.tool}(${x.input}) → ${x.output.slice(0, 120)}`).join("\n") || "无"}`,
      `观察：${state.findings.slice(0, 6).join(" | ") || "无"}`,
      state.revision > 0 ? `这是第 ${state.revision} 次修订，上一轮意见：${state.decision?.comment ?? "无"}` : "",
    ]
      .filter(Boolean)
      .join("\n");

    try {
      const { text } = await p.chat(
        [
          { role: "system", content: PLAN_PROMPT },
          { role: "user", content: facts },
        ],
        { temperature: 0.3, maxTokens: 600 },
      );
      const plan = text.trim();
      if (plan.length < 40) return fallback;
      const risks = plan
        .split("\n")
        .filter((l) => l.includes("风险"))
        .map((l) => l.replace(/^.*风险[：:]?\s*/, "").trim())
        .filter((l) => l.length > 4);
      return { plan, risks: risks.length > 0 ? risks : RISK_DEFAULTS };
    } catch {
      return fallback;
    }
  };
}

/** 无 Key 的默认实现：保持旧签名，测试与 demo 都还能直接调 */
export const architectNode = createArchitectNode();
