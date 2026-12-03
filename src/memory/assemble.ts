/**
 * 记忆装配：按 token 水位动态压缩，不按轮次。
 * 五条铁律：
 *   1. 触发看水位，轮次只当护栏；
 *   2. 压缩按阶梯走，不许越级；
 *   3. system 段永不裁剪；
 *   4. pinned 事实（关键约束）任何水位都不裁；
 *   5. 偏好只取 top 3，前提是先按 tags 硬过滤过——宁可少给，不给错。
 */
import type { LlmMessage } from "../domain/contracts";
import { CONSERVATIVE_RATIO, estimateTokens } from "./tokens";
import { foldTurn } from "./extract";
import { scoreFact } from "./score";
import {
  isFactActive,
  type EpisodicSummary,
  type Fact,
  type MemoryUsageStat,
  type TaskState,
  type Turn,
} from "./types";

export interface Budget {
  /** 模型上下文窗口 */
  contextWindow: number;
  /** 安全系数，真实可用窗口 = contextWindow * safety */
  safety: number;
}

/**
 * safety 0.7 而不是 0.8：0.8 只算了输入，没给输出留空间。
 * 真实模型 max_tokens 一般占窗口 20%~30%，输入吃满 80% 会直接把输出挤掉。
 */
export const DEFAULT_BUDGET: Budget = { contextWindow: 8192, safety: 0.7 };

export type Level = "green" | "yellow" | "orange" | "red";

export interface RagSnippet {
  doc: string;
  heading: string;
  text: string;
  /** wiki 页在封存后被改过：用可以，但要提示可能过期 */
  stale?: boolean;
  /** 这一条是整页读（口径类）还是页内一节（证据类） */
  kind?: "page" | "section";
}

export interface AssembleInput {
  system: string;
  turns: Turn[];
  summary: EpisodicSummary;
  facts: Fact[];
  toolResults?: string[];
  /** RAG 检索回来的片段：和工具结果同属"外部注入材料"，共用 tools 段配额 */
  ragHits?: RagSnippet[];
  taskState?: TaskState;
  budget?: Partial<Budget>;
  now?: number;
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
  /** 实际注入的检索片段（压缩后），给 done 事件报指标用 */
  rag: RagSnippet[];
  memoryStat: MemoryUsageStat;
}

const QUOTA = { facts: 0.15, summary: 0.2, tools: 0.2, turns: 0.25, reserve: 0.05 };
const FACT_TOP_K = 3;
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

/** 偏好取舍：pinned 保底 + 其余按打分取 top 3，且必须先过 active 过滤 */
function pickFacts(facts: Fact[], now: number): { kept: Fact[]; dropped: number } {
  const active = facts.filter((f) => isFactActive(f, now) && f.confidence >= 0.5);
  const pinned = active.filter((f) => f.pinned);
  const ranked = active
    .filter((f) => !f.pinned)
    .sort((a, b) => scoreFact(b, now) - scoreFact(a, now))
    .slice(0, FACT_TOP_K);
  return { kept: [...pinned, ...ranked], dropped: active.length - pinned.length - ranked.length };
}

function composeTaskState(taskState: TaskState | undefined): string {
  if (!taskState || taskState.phase === "idle") return "";
  const lines = [`阶段：${taskState.phase}`];
  if (taskState.goal) lines.push(`目标：${taskState.goal}`);
  if (taskState.progress.length) lines.push(`已推进：${taskState.progress.join(" → ")}`);
  if (taskState.blockedBy) lines.push(`卡在：${taskState.blockedBy}`);
  if (taskState.pendingApprovals > 0) lines.push(`待确认：${taskState.pendingApprovals} 项`);
  return `【任务状态】\n${lines.join("\n")}`;
}

function composeSystem(
  base: string,
  facts: Fact[],
  summary: EpisodicSummary,
  taskState: TaskState | undefined,
  ragHits: RagSnippet[],
): string {
  const parts = [base.trim()];
  if (ragHits.length > 0) {
    const blocks = ragHits.map((h) => {
      const tag = h.kind === "page" ? "整页" : "节";
      const warn = h.stale ? " ⚠该页封存后被改动，可能过期，与原文冲突时以原文为准" : "";
      const body = h.text.replace(/\s+/g, " ").slice(0, h.kind === "page" ? 1000 : 400);
      return `- 《${h.doc}》${h.heading}［${tag}］${warn}：${body}`;
    });
    parts.push(`【检索到的项目资料（引用要标出处，别凭记忆编）】\n${blocks.join("\n")}`);
  }
  if (facts.length > 0) {
    const pinned = facts.filter((f) => f.pinned);
    const rest = facts.filter((f) => !f.pinned);
    const blocks: string[] = [];
    if (pinned.length > 0) {
      blocks.push(`【硬约束·不可违背】\n${pinned.map((f) => `- ${f.value}`).join("\n")}`);
    }
    if (rest.length > 0) {
      blocks.push(
        `【长期偏好】\n${rest
          .map((f) => `- ${f.key}：${f.value}（置信度 ${f.confidence}，v${f.version ?? 1}）`)
          .join("\n")}`,
      );
    }
    parts.push(blocks.join("\n"));
  }
  const state = composeTaskState(taskState);
  if (state) parts.push(state);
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
  const now = input.now ?? Date.now();

  const picked = pickFacts(input.facts, now);
  let facts = picked.kept;
  let summary: EpisodicSummary = { ...input.summary };
  let tools = [...(input.toolResults ?? [])];
  let rag = [...(input.ragHits ?? [])];
  let turns = takeRecentTurns(input.turns, window * QUOTA.turns);
  const steps: string[] = [];

  const ragTokens = (): number =>
    estimateTokens(rag.map((h) => `${h.doc}${h.heading}${h.text}`).join(" "));

  if (picked.dropped > 0) steps.push("retrieve-top-k");

  // 单段配额：超了先在本段内收敛
  if (summaryTokens(summary) > window * QUOTA.summary) {
    summary = trimSummary(summary);
    steps.push("trim-summary:quota");
  }
  if (estimateTokens(tools.join("")) + ragTokens() > window * QUOTA.tools) {
    tools = tools.map(summarizeToolResult);
    steps.push("tool-summarize:quota");
  }

  const measure = () => {
    const sections = {
      system: estimateTokens(input.system),
      facts: estimateTokens(facts.map((f) => `${f.key}${f.value}`).join(" ")),
      summary: summaryTokens(summary),
      tools: estimateTokens(tools.join(" ")) + ragTokens(),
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
    if (rag.some((h) => h.text.length > 160)) {
      // 最便宜的一级：检索材料只留最相关的一条，砍到 160 字，不动对话和摘要
      rag = rag
        .slice(0, 1)
        .map((h) => ({ ...h, text: h.text.slice(0, 160) }));
      steps.push("trim-rag");
    } else if (tools.some((t) => !t.includes(SUMMARY_MARK))) {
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
    } else if (facts.some((f) => !f.pinned)) {
      // 只裁非 pinned；关键约束留在原处，哪怕水位红
      facts = facts.filter((f) => f.pinned);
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
    { role: "system", content: composeSystem(input.system, facts, summary, input.taskState, rag) },
    ...turns.map<LlmMessage>((t) => ({ role: t.role, content: t.content })),
  ];

  const level = levelOf(m.ratio);
  const memoryStat: MemoryUsageStat = {
    injected: facts.length,
    pinned: facts.filter((f) => f.pinned).length,
    hit: 0,
    wasted: 0,
    hitRate: 0,
    wasteRate: 0,
  };

  return {
    messages,
    level,
    steps,
    usage: { total: m.total, budget: Math.round(window), ratio: Number(m.ratio.toFixed(3)), sections: m.sections },
    summary,
    turns,
    facts,
    rag,
    memoryStat,
  };
}
