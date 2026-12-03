import { writeReviewPlan } from "../../infra/plan-writer";
import { writeAuditLog } from "../../infra/review-log";
import { renderReviewReport } from "../../domain/report";
import type { State } from "../../domain/state";

/** 节点 4：通过 —— 结论落盘，成为唯一事实源 */
export function applyNode(state: State) {
  const decidedAt = new Date().toISOString();
  const record = {
    requirement: state.requirement,
    approval: state.decision ?? { approved: true },
    plan: state.plan,
    revision: state.revision,
    decidedAt,
    violations: state.violations,
    overrideReason: state.overrideReason || undefined,
  };

  const path = writeReviewPlan(process.cwd(), record);
  const audit = writeAuditLog(process.cwd(), record, renderReviewReport(record));

  const note =
    state.violations.length > 0
      ? `有 ${state.violations.length} 条违规，放行理由已记入 ${audit}`
      : `规则检查干净，审计记录 ${audit}`;

  return { plan: `${state.plan}\n→ 评审通过，已写入 ${path}；${note}，可进入编码` };
}
