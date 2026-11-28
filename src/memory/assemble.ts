/**
 * 记忆装配：按 token 水位动态压缩，不按轮次。
 * 三条铁律：
 *   1. 触发看水位，轮次只当护栏；
 *   2. 压缩按阶梯走，不许越级；
 *   3. system 段永不裁剪。
 */
import type { LlmMessage } from "../llm/types";
import { CONSERVATIVE_RATIO, estimateTokens } from "./tokens";
import { foldTurn } from "./extract";
import type { EpisodicSummary, Fact, Turn } from "./types";

export interface Budget {
  /** 模型上下文窗口 */
  contextWindow: number;
  /** 安全系数，真实可用窗口 = contextWindow * safety */
  safety: number;
}

export const DEFAULT_BUDGET: Budget = { contextWindow: 8192, safety: 0.8 };

export type Level = "green" | "yellow" | "orange" | "red";

export interface AssembleInput {
  system: string;
  turns: Turn[];
  summary: EpisodicSummary;
  facts: Fact[];
  toolResults?: string[];
  budget?: Partial<Budget>;
}

export interface Assembled {
  messages: LlmMessage[];
  level: Level;
  steps: string[];
  usage: {
    total: number;
    budget: number;
    ratio: number;
    sections: Record<string, number>;
  };
  summary: EpisodicSummary;
  turns: Turn[];
  facts: Fact[];
}

const QUOTA = { facts: 0.15, summary: 0.2, tools: 0.2, turns: 0.25, reserve: 0.05 };
const SUMMARY_MARK = "…（已摘要";

function summarizeToolResult(raw: string): string {
  if (raw.includes(SUMMARY_MARK)) return raw;
  const head = raw.trim().slice(0, 80).replace(/\s+/g, " ");
  return `${head}${SUMMARY_MARK}，原文 ${raw.length} 字）`;
}

function trimSummary(s: EpisodicSummary): EpisodicSummary {
  return {
    ...s,
    decisions: s.decisions.slice(-3),
    open: s.open.slice(-3),
    files: s.files.slice(0, 5),
    notes: s.notes.slice(-5),
    updatedAt: new Date().toISOString(),
  };
}

function summaryTokens(s: EpisodicSummary): number {
  return estimateTokens(
    [s.goal, ...s.decisions, ...s.open, ...s.files, ...s.notes].join(" "),
  );
}

function takeRecentTurns(turns: Turn[], quotaTokens: number): Turn[] {
  const kept: Turn[] = [];
  let used = 0;
  for (let i = turns.length - 1; i >= 0; i -= 1) {
    const t = turns[i];
    if (!t) continue;
    if (used + t.tokens > quotaTokens && kept.length > 0) break;
    kept.unshift(t);
    used += t.tokens;
  }
  return kept;
}

function composeSystem(base: string, facts: Fact[], summary: EpisodicSummary): string {
  const parts = [base.trim()];
  if (facts.length > 0) {
    parts.push(
      `【长期偏好】\n${facts.map((f) => `- ${f.key}：${f.value}（置信度 ${f.confidence}）`).join("\n")}`,
    );
  }
  const body: string[] = [];
  if (summary.goal) body.push(`目标：${summary.goal}`);
  if (summary.decisions.length) body.push(`已确认：${summary.decisions.join("；")}`);
  if (summary.open.length) body.push(`未解决：${summary.open.join("；")}`);
  if (summary.files.length) body.push(`涉及文件：${summary.files.join("、")}`);
  if (body.length > 0) parts.push(`【会话摘要】\n${body.join("\n")}`);
  return parts.join("\n\n");
}

export function assembleMemory(input: AssembleInput): Assembled {
  const budget: Budget = { ...DEFAULT_BUDGET, ...(input.budget ?? {}) };
  const window = budget.contextWindow * budget.safety;
  const reserve = Math.round(window * QUOTA.reserve);

  let facts = [...input.facts]
    .filter((f) => f.confidence >= 0.7)
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 5);
  let summary: EpisodicSummary = { ...input.summary };
  let tools = [...(input.toolResults ?? [])];
  let turns = takeRecentTurns(input.turns, window * QUOTA.turns);
  const steps: string[] = [];

  // 单段配额：超了先在本段内收敛
  if (summaryTokens(summary) > window * QUOTA.summary) {
    summary = trimSummary(summary);
    steps.push("trim-summary:quota");
  }
  if (estimateTokens(tools.join("")) > window * QUOTA.tools) {
    tools = tools.map(summarizeToolResult);
    steps.push("tool-summarize:quota");
  }

  const measure = () => {
    const sections = {
      system: estimateTokens(input.system),
      facts: estimateTokens(facts.map((f) => `${f.key}${f.value}`).join(" ")),
      summary: summaryTokens(summary),
      tools: estimateTokens(tools.join(" ")),
      turns: turns.reduce((n, t) => n + t.tokens, 0),
    };
    const total = Object.values(sections).reduce((a, b) => a + b, 0) + reserve;
    return { sections, total, ratio: total / window };
  };

  let m = measure();
  const levelOf = (ratio: number): Level =>
    ratio < 0.6 ? "green" : ratio <= 0.75 ? "yellow" : ratio <= 0.85 ? "orange" : "red";

  // 压缩阶梯：红了才逐级下探，不许越级
  let guard = 0;
  while (m.ratio > 0.75 && guard < 12) {
    guard += 1;
    if (tools.some((t) => !t.includes(SUMMARY_MARK))) {
      tools = tools.map(summarizeToolResult);
      steps.push("tool-summarize");
    } else if (turns.length > 2) {
      const oldest = turns[0];
      if (!oldest) break;
      summary = foldTurn(summary, oldest);
      turns = turns.slice(1);
      steps.push("fold-turn");
    } else if (summary.notes.length > 3 || summary.files.length > 5) {
      summary = trimSummary(summary);
      steps.push("trim-summary");
    } else if (facts.length > 2) {
      facts = facts.slice(0, 2);
      steps.push("drop-facts");
    } else if (turns.length > 1) {
      const oldest = turns[0];
      if (!oldest) break;
      summary = foldTurn(summary, oldest);
      turns = turns.slice(1);
      steps.push("fold-turn:force");
    } else if (turns.length === 1) {
      // 最后一级：单条输入本身就撑爆窗口，只能截断当前输入，并明确告知（不静默丢信息）
      const current = turns[0];
      if (!current) break;
      const others =
        estimateTokens(input.system) +
        summaryTokens(summary) +
        estimateTokens(facts.map((f) => f.value).join(" "));
      const available = Math.max(200, window - reserve - others);
      const charBudget = Math.floor(available / CONSERVATIVE_RATIO);
      if (current.content.length <= charBudget) break;
      const truncated = `${current.content.slice(0, Math.max(50, charBudget - 14))}…（输入过长，已截断）`;
      turns = [{ ...current, content: truncated, tokens: estimateTokens(truncated) }];
      steps.push("truncate-current");
    } else {
      break;
    }
    m = measure();
  }

  const messages: LlmMessage[] = [
    { role: "system", content: composeSystem(input.system, facts, summary) },
    ...turns.map<LlmMessage>((t) => ({ role: t.role, content: t.content })),
  ];

  const level = levelOf(m.ratio);
  return {
    messages,
    level,
    steps,
    usage: { total: m.total, budget: Math.round(window), ratio: Number(m.ratio.toFixed(3)), sections: m.sections },
    summary,
    turns,
    facts,
  };
}
