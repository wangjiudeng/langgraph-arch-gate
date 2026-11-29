/**
 * 决策层：把「过闸门」这一刻固化成一条可复用的记录。
 *
 * 为什么单独一层：历史方案进 context 的角色是「参考假设」，不是「结论」。
 * 复用之前必须核对前提，所以 assumptions 必须跟着结论一起存。
 * 本项目里 plan 是方案、risks 就是它的前提约束，approve/reject 就是 outcome。
 */
import type { Approval } from "../domain/types";
import type { DecisionRecord } from "./types";

/** 从方案里取一句话结论：首个非空行，去掉 markdown 记号 */
export function summarizePlan(plan: string, max = 80): string {
  const line = plan
    .split("\n")
    .map((l) => l.replace(/^[#>*\-\s]+/, "").trim())
    .find((l) => l.length > 0);
  return (line ?? "").slice(0, max);
}

export interface DecisionInput {
  sessionId: string;
  requirement: string;
  plan: string;
  risks: string[];
  approval: Approval;
  revision: number;
}

export function buildDecision(input: DecisionInput, now = new Date().toISOString()): DecisionRecord {
  return {
    id: `${input.sessionId}-${input.revision}-${Date.parse(now)}`,
    sessionId: input.sessionId,
    requirement: input.requirement.trim().slice(0, 120),
    solution: summarizePlan(input.plan),
    // 风险清单同时是前提清单：复用结论前要先核对它们还成不成立
    assumptions: input.risks.slice(0, 5),
    risks: input.risks.slice(0, 5),
    outcome: input.approval.approved ? "approved" : "rejected",
    revision: input.revision,
    decidedAt: now,
  };
}

/**
 * 写入门槛：只有「通过」的决策才够格进知识层。
 * 被驳回的方案只留在事件层当审计——失败经验直接进检索源，是污染。
 */
export function qualifiesAsKnowledge(record: DecisionRecord): boolean {
  return record.outcome === "approved" && record.solution.length > 0;
}
