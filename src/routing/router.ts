/**
 * 三层路由：规则 → 模型分类 → 阈值兜底。
 * 输出只有四个标签，绝不自由发挥。
 */
import type { LlmProvider } from "../domain/contracts";
import { ALL_LABELS, FALLBACK_LABEL, matchRule, type RouteLabel } from "./rules";

export interface RouteDecision {
  label: RouteLabel;
  confidence: number;
  reason: string;
  source: "rule" | "model" | "fallback";
  /** 置信度处于 0.5–0.8，按该路由走但要标记出来 */
  low: boolean;
}

export interface RouteOptions {
  /** 规则分高于此值直接采用，省一次模型调用 */
  ruleShortCircuit?: number;
  /** 低于此值判定为不可信 */
  lowThreshold?: number;
}

export const DEFAULT_ROUTE_OPTIONS: Required<RouteOptions> = {
  ruleShortCircuit: 0.9,
  lowThreshold: 0.8,
};

export async function routeMessage(
  input: string,
  provider: LlmProvider,
  opts: RouteOptions = {},
  labels: RouteLabel[] = ALL_LABELS,
): Promise<RouteDecision> {
  const { ruleShortCircuit, lowThreshold } = { ...DEFAULT_ROUTE_OPTIONS, ...opts };
  const rule = matchRule(input);

  if (rule && rule.score >= ruleShortCircuit) {
    return {
      label: rule.label,
      confidence: rule.score,
      reason: rule.reason,
      source: "rule",
      low: false,
    };
  }

  let model: { label: string; confidence: number; reason?: string } | null = null;
  try {
    model = await provider.classify(input, labels);
  } catch {
    model = null;
  }

  if (model && labels.includes(model.label as RouteLabel)) {
    const label = model.label as RouteLabel;
    if (model.confidence >= 0.5) {
      return {
        label,
        confidence: model.confidence,
        reason: model.reason ?? "模型分类",
        source: "model",
        low: model.confidence < lowThreshold,
      };
    }
  }

  if (rule) {
    return {
      label: rule.label,
      confidence: rule.score,
      reason: `${rule.reason}（模型不确定，回退规则）`,
      source: "rule",
      low: true,
    };
  }

  return {
    label: FALLBACK_LABEL,
    confidence: 0.3,
    reason: "无规则命中且模型不确定",
    source: "fallback",
    low: true,
  };
}

export { ALL_LABELS, FALLBACK_LABEL, matchRule };
export type { RouteLabel } from "./rules";
