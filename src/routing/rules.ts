/**
 * 规则表：路由的第一层，零成本、零延迟。
 * 只放强特征词，宁可漏判交给模型，不要滥判把请求带错。
 */

export type RouteLabel = "chat" | "knowledge" | "task" | "memory";

export interface RuleHit {
  label: RouteLabel;
  score: number;
  reason: string;
}

const PATTERNS: Array<{ label: RouteLabel; re: RegExp; score: number; reason: string }> = [
  // memory 优先级最高：用户显式要求记住，不该被当普通对话
  { label: "memory", re: /(记住|记一下|记下来|以后都|别再|别再提|我喜欢|我习惯|我的偏好)/, score: 0.95, reason: "显式记忆指令" },
  // task：有明确产出物动作
  { label: "task", re: /(改一下|改成|新增|实现|重构|修掉|修复|上线|部署|加一个|写一个|做一个|搞一个)/, score: 0.92, reason: "明确改造动作" },
  { label: "task", re: /(需求|评审|方案|架构|component|接口对接)/i, score: 0.85, reason: "交付类关键词" },
  // knowledge：问解释
  { label: "knowledge", re: /(怎么|为什么|是什么|如何|区别|原理|多少|能不能)/, score: 0.88, reason: "解释类提问" },
  // chat：寒暄
  { label: "chat", re: /^(你好|hi|在吗|谢谢|辛苦了|早上好|晚安)/i, score: 0.9, reason: "寒暄" },
];

export function matchRule(input: string): RuleHit | null {
  let best: RuleHit | null = null;
  for (const p of PATTERNS) {
    if (p.re.test(input)) {
      if (!best || p.score > best.score) {
        best = { label: p.label, score: p.score, reason: p.reason };
      }
    }
  }
  return best;
}

/** 无任何命中时的兜底标签 */
export const FALLBACK_LABEL: RouteLabel = "chat";

export const ALL_LABELS: RouteLabel[] = ["chat", "knowledge", "task", "memory"];
