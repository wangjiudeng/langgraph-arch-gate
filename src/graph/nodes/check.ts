/**
 * 节点 2.5：规则校验 —— 方案里要动的文件，过一遍确定性规则。
 *
 * 这一节点的立场：违规不是「风险提示」，而是「放行必须留下理由的事实」。
 * 所以它只产出证据，不做判断；判断在 gate（人），留痕在 apply。
 */
import { buildArchModel } from "../../arch/model";
import { checkArchitecture } from "../../rules";
import type { State } from "../../domain/state";

/** 从方案文本里抠出「打算改哪些文件」——方案是人话，这里只做保守抽取 */
export function extractChangedPaths(plan: string): string[] {
  const re = /(?:^|[\s（(，,：:])((?:src|tests|scripts|server|docs|web)\/[\w./-]+\.(?:ts|tsx|mts|json|md|yml|yaml))|(package\.json|pnpm-lock\.yaml|package-lock\.json|tsconfig[^\s，,。]*\.json)/g;
  const out = new Set<string>();
  for (const m of plan.matchAll(re)) {
    const hit = (m[1] ?? m[2] ?? "").trim();
    if (hit) out.add(hit.replace(/[，,。；;、)）]+$/, ""));
  }
  return Array.from(out);
}

export function checkNode(state: State) {
  const model = buildArchModel(process.cwd());
  const changedFiles = extractChangedPaths(state.plan);
  const violations = checkArchitecture({ model, changedFiles });
  return { violations };
}
