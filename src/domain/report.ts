/**
 * 审查报告：把人要看的东西渲染成 Markdown。
 *
 * JSON 是给机器和审计用的，报告是给客户和评审人签字的。
 * 两者内容同源，避免"日志一套、报告一套"。
 */
import type { ReviewRecord } from "./types";

function fmtTime(iso: string): string {
  try {
    return new Date(iso).toISOString().replace("T", " ").slice(0, 19) + " UTC";
  } catch {
    return iso;
  }
}

function conclusion(record: ReviewRecord): string {
  const high = (record.violations ?? []).filter((v) => v.severity === "high").length;
  if (!record.approval.approved) return "驳回（退回重写）";
  if (high > 0) return `通过（含 ${high} 条 high 违规例外放行）`;
  return "通过";
}

export function renderReviewReport(record: ReviewRecord): string {
  const violations = record.violations ?? [];
  const high = violations.filter((v) => v.severity === "high");
  const medium = violations.filter((v) => v.severity === "medium");

  const lines: string[] = [];
  lines.push("# 架构闸门审查报告");
  lines.push("");
  lines.push(`- 需求：${record.requirement}`);
  lines.push(`- 结论：**${conclusion(record)}**`);
  lines.push(`- 审批意见：${record.approval.comment?.trim() || "（无）"}`);
  lines.push(`- 修订轮次：${record.revision}`);
  lines.push(`- 时间：${fmtTime(record.decidedAt)}`);
  lines.push("");
  lines.push("## 规则检查");
  lines.push("");
  if (violations.length === 0) {
    lines.push("规则检查未发现越界，方案可以直接进入编码。");
  } else {
    lines.push(`共 ${violations.length} 条违规：high ${high.length} 条，medium ${medium.length} 条。`);
    lines.push("");
    lines.push("| 等级 | 规则 | 文件 | 证据 | 建议 |");
    lines.push("|---|---|---|---|---|");
    for (const v of violations) {
      lines.push(
        `| ${v.severity} | ${v.ruleId} | ${v.file} | ${v.evidence.replace(/\|/g, "｜")} | ${v.hint.replace(/\|/g, "｜")} |`,
      );
    }
  }
  lines.push("");
  if (record.overrideReason?.trim()) {
    lines.push("## 例外放行");
    lines.push("");
    lines.push(`存在 high 违规，审批人给出的放行理由：`);
    lines.push("");
    lines.push(`> ${record.overrideReason.trim()}`);
    lines.push("");
  }
  lines.push("## 方案");
  lines.push("");
  lines.push("```");
  lines.push(record.plan);
  lines.push("```");
  lines.push("");
  lines.push("---");
  lines.push("");
  lines.push("本报告由架构闸门自动生成，内容与 `docs/reviews/` 下的审计记录同源；");
  lines.push("`docs/plan.md` 是编码阶段唯一依据，二者不一致时以审计记录为准。");
  lines.push("");

  return lines.join("\n");
}
