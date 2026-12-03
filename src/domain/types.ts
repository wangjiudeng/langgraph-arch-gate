/**
 * 领域类型：只表达业务语义，不依赖 LangGraph。
 * 放在最底层，任何一层都可以引它，它不引任何人。
 */
import type { ArchViolation } from "./contracts";

/** 人工审批的结论 */
export interface Approval {
  approved: boolean;
  comment?: string;
  /** 有违规还要放行时，必须写清楚为什么——审计记录的一等公民 */
  overrideReason?: string;
}

/** 闸门抛给「人」的载荷，前端拿到它就渲染一张审批卡 */
export interface GatePayload {
  step: string;
  ask: string;
  plan: string;
  risks: string[];
  /** 规则跑出来的违规，原文给人看，不摘要 */
  violations?: ArchViolation[];
  /** true = 有 high 违规，放行必须填理由 */
  requiresOverride?: boolean;
}

/** 评审结论的落盘形态 */
export interface ReviewRecord {
  requirement: string;
  approval: Approval;
  plan: string;
  revision: number;
  decidedAt: string;
  /** 审批时看到的违规清单（空数组表示干净） */
  violations?: ArchViolation[];
  /** 放行理由（有违规才有） */
  overrideReason?: string;
}
