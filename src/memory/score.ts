/**
 * 记忆打分与使用统计：纯函数，不碰 IO。
 * 单独拆出来，是为了让 store（检索排序）和 assemble（装配取舍）用同一套尺子。
 */
import type { Fact, MemoryUsageStat } from "./types";

const DECAY_HALF_LIFE_DAYS = 30;

/** 打分：置信度 × 时间衰减 × 使用频率加成 */
export function scoreFact(fact: Fact, now = Date.now()): number {
  const updated = Date.parse(fact.updatedAt);
  const ageDays = Number.isNaN(updated) ? 0 : Math.max(0, (now - updated) / 86_400_000);
  const decay = Math.pow(0.5, ageDays / DECAY_HALF_LIFE_DAYS);
  const usage = 1 + Math.min(fact.hitCount, 5) * 0.05;
  return fact.confidence * decay * usage;
}

/**
 * 记忆使用指标。
 * 判断「用上了」的口径：回答里出现了该条记忆的标识 token。
 *   - 取 value / key 里的英文与数字标识（Vue3、Fastify、NestJS…）做匹配；
 *   - 纯中文的偏好目前不自动判定（宁可算「未命中」，不虚报命中）；
 * 口径很粗，但足以把「注入 5 条一条没用」的浪费暴露出来，也留了升级成 LLM 打标的口子。
 */
function identityTokens(fact: Fact): string[] {
  const raw = `${fact.value} ${fact.key}`;
  const ascii = raw.match(/[A-Za-z][A-Za-z0-9_-]{2,}/g) ?? [];
  return ascii.map((s) => s.toLowerCase()).filter((s) => s.length >= 3);
}

export function scoreMemoryUsage(
  injected: Fact[],
  answer: string,
): MemoryUsageStat & { hitKeys: string[] } {
  const text = answer.toLowerCase();
  const hitKeys: string[] = [];
  for (const f of injected) {
    const tokens = identityTokens(f);
    if (tokens.length > 0 && tokens.some((t) => text.includes(t))) hitKeys.push(f.key);
  }
  const hit = hitKeys.length;
  const total = injected.length;
  const wasted = total - hit;
  return {
    hitKeys,
    injected: total,
    pinned: injected.filter((f) => f.pinned).length,
    hit,
    wasted,
    hitRate: total === 0 ? 0 : Number((hit / total).toFixed(2)),
    wasteRate: total === 0 ? 0 : Number((wasted / total).toFixed(2)),
  };
}
