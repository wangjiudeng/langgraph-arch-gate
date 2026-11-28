/**
 * token 记忆抽取：从一轮对话里抽出「值得长期记住的东西」。
 * 显式指令置信度 0.9，隐式偏好 0.75，都不够阈值就不入库。
 */
import type { EpisodicSummary, Fact, Turn } from "./types";

const TOPICS: Array<{ re: RegExp; key: string }> = [
  { re: /vue/i, key: "pref.framework.vue" },
  { re: /react/i, key: "pref.framework.react" },
  { re: /fastify|nestjs|后端/i, key: "pref.backend" },
  { re: /(合肥|南京|上海|深圳|杭州)/, key: "pref.city" },
  { re: /(大疆|外包|甲方)/, key: "pref.work" },
];

export function deriveKey(value: string): string {
  for (const t of TOPICS) {
    if (t.re.test(value)) return t.key;
  }
  return "pref.note";
}

/** 显式：用户说「记住 …」 */
export function extractFacts(input: string, now = new Date().toISOString()): Fact[] {
  const explicit = input.match(/(?:请)?(?:你)?(?:记住|记一下|记下来)[，,：:]?\s*(.+)$/);
  const preference = input.match(/(我(?:喜欢|习惯|常用|一般用|用的|是))(.+)$/);

  const facts: Fact[] = [];
  if (explicit?.[1]) {
    const value = explicit[1].trim().slice(0, 80);
    facts.push({
      key: deriveKey(value),
      value,
      confidence: 0.9,
      source: "explicit",
      updatedAt: now,
      hitCount: 1,
    });
  } else if (preference?.[2]) {
    const value = `${preference[1]}${preference[2]}`.trim().slice(0, 80);
    facts.push({
      key: deriveKey(value),
      value,
      confidence: 0.75,
      source: "implicit",
      updatedAt: now,
      hitCount: 1,
    });
  }
  return facts;
}

const FILE_RE = /[\w./-]+\.(?:ts|tsx|js|jsx|vue|md|json|yml|yaml)/g;

/** 增量更新会话摘要：只增不重写，保证幂等 */
export function updateSummary(
  summary: EpisodicSummary,
  input: string,
  turn: Turn,
): EpisodicSummary {
  const next: EpisodicSummary = {
    ...summary,
    decisions: [...summary.decisions],
    open: [...summary.open],
    files: [...summary.files],
    notes: [...summary.notes],
    foldedTurnIds: [...summary.foldedTurnIds],
  };

  const trimmed = input.trim().slice(0, 80);
  if (!next.goal && trimmed) next.goal = trimmed;

  if (/(确定|决定|就用|改成|定为|采用)/.test(input) && !next.decisions.includes(trimmed)) {
    next.decisions.push(trimmed);
  }
  if (/(待|还没|需要|下次|之后再说|TODO)/.test(input) && !next.open.includes(trimmed)) {
    next.open.push(trimmed);
  }
  const files = input.match(FILE_RE) ?? [];
  for (const f of files) {
    if (!next.files.includes(f)) next.files.push(f);
  }
  if (!next.foldedTurnIds.includes(turn.id)) {
    next.notes.push(trimmed);
  }

  next.updatedAt = new Date().toISOString();
  return next;
}

/** 折叠一轮进摘要（幂等：同一 turn 重复折叠不会重复记） */
export function foldTurn(summary: EpisodicSummary, turn: Turn): EpisodicSummary {
  if (summary.foldedTurnIds.includes(turn.id)) return summary;
  const next: EpisodicSummary = {
    ...summary,
    notes: [...summary.notes, `${turn.role}: ${turn.content.trim().slice(0, 60)}`],
    foldedTurnIds: [...summary.foldedTurnIds, turn.id],
    updatedAt: new Date().toISOString(),
  };
  return next;
}
