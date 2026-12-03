import { interrupt } from "@langchain/langgraph";
import type { State } from "../../domain/state";
import type { GatePayload } from "../../domain/types";

/** 节点 3：人工确认闸门 —— 走到这里就停住，等人点头 */
export async function gateNode(state: State) {
  const high = state.violations.filter((v) => v.severity === "high");

  const payload: GatePayload = {
    step: "架构评审",
    ask:
      high.length > 0
        ? `有 ${high.length} 条 high 违规。放行必须填写理由，否则按驳回处理。`
        : "是否通过该架构方案？（true=进入编码，false=退回重写）",
    plan: state.plan,
    risks: state.risks,
    violations: state.violations,
    requiresOverride: high.length > 0,
  };

  const answer = interrupt(payload) as { approved: boolean; comment?: string; overrideReason?: string };

  // 闸门的底线：有 high 违规，签字不能是空的
  if (high.length > 0 && answer.approved && !answer.overrideReason?.trim()) {
    return {
      decision: { approved: false, comment: "有 high 违规但未填写放行理由，按驳回处理" },
      overrideReason: "",
    };
  }

  return { decision: answer, overrideReason: answer.overrideReason?.trim() ?? "" };
}

export const GATE_ROUTE = { apply: "apply", revise: "revise" } as const;
