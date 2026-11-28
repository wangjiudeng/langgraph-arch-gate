/**
 * token 估算：没有模型 usage 也要能算，宁可保守。
 * 中文按 1 字 1 token，英文按 4 字符 1 token，最后统一乘保守系数。
 */

export const CONSERVATIVE_RATIO = 1.2;

export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff\u3000-\u303f\uff00-\uffef]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil((cjk + other / 4) * CONSERVATIVE_RATIO);
}

export function estimateMessages(messages: Array<{ content: string }>): number {
  return messages.reduce((n, m) => n + estimateTokens(m.content), 0);
}

/**
 * 用真实 usage 校准估算系数：拿实际 token 数与我们估的比值修正，
 * 这样接上真模型之后，水位判定会越来越准。
 */
export function calibrate(estimated: number, actual?: number): number {
  if (!actual || estimated <= 0) return CONSERVATIVE_RATIO;
  const ratio = actual / estimated;
  return Math.max(0.8, Math.min(2.0, ratio));
}
