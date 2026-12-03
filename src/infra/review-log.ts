/**
 * 审计记录：每次通过闸门的评审都落一份 JSON。
 * 客户会问的那句话——「这行代码凭什么这么改、谁批的」，答案在这里。
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import type { ReviewRecord } from "../domain/types";

export function writeAuditLog(root: string, record: ReviewRecord): string {
  const dir = join(root, "docs", "reviews");
  mkdirSync(dir, { recursive: true });
  const name = `${record.decidedAt.replace(/[:.]/g, "-")}.json`;
  const full = join(dir, name);
  writeFileSync(full, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  return relative(root, full).split("\\").join("/");
}
