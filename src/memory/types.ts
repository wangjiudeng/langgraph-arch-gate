/**
 * 记忆领域类型。
 *
 * 口径（v3，对齐 2026-11 面经高频问法）：
 *   1. 短期上下文 / 任务状态 / 长期记忆，是三个「生命周期」，不是三个存储介质；
 *   2. 长期记忆再分事件 / 知识 / 决策三层，写入门槛依次收紧；
 *   3. 会话摘要仍是结构化四字段，绝不压成一句话。
 */

export type Role2 = "user" | "assistant";

export interface Turn {
  id: string;
  role: Role2;
  content: string;
  at: string;
  /** 写入时算好的 token 数，避免每次装配重算 */
  tokens: number;
}

/** 长期记忆的一条事实（偏好 / 约束 / 结论都走这个形状） */
export interface Fact {
  key: string;
  value: string;
  confidence: number;
  source: "explicit" | "implicit";
  updatedAt: string;
  previousValue?: string;
  hitCount: number;
  lastUsedAt?: string;

  /** 同 key 每次变更 +1；不原地覆盖，历史留痕 */
  version?: number;
  /** 过期天数：到期后不再进 prompt，但仍留在文件里可审计 */
  ttlDays?: number;
  /** 被哪条新记录取代（active 记录的该字段为空） */
  supersededById?: string;
  /** 关键约束（如「禁止重启核心数据库」）：任何水位都不许裁 */
  pinned?: boolean;
  /** 检索前的硬过滤维度：frontend / backend / location / work / constraint */
  tags?: string[];
}

/** 任务状态：结构化，跟摘要分开放，不许揉成一句话 */
export type TaskPhase = "idle" | "planning" | "gating" | "applying" | "done" | "blocked";

export interface TaskState {
  sessionId: string;
  goal: string;
  phase: TaskPhase;
  /** 已经推进到哪几步 */
  progress: string[];
  /** 卡在哪（审批 / 依赖 / 权限） */
  blockedBy?: string;
  /** 待人工确认的数量 */
  pendingApprovals: number;
  updatedAt: string;
}

export interface EpisodicSummary {
  /** 用户在这段会话里到底想干什么 */
  goal: string;
  /** 已确认的决策，动了会出错的那种 */
  decisions: string[];
  /** 还没解决的问题 */
  open: string[];
  /** 涉及的文件/模块 */
  files: string[];
  /** 被折叠的历史轮次要点的原文摘句，不做改写，避免漂移 */
  notes: string[];
  /** 已折叠的轮次 id，保证折叠幂等 */
  foldedTurnIds: string[];
  updatedAt: string;
}

/** 决策层：一条「当时怎么定的、前提是什么、结果如何」 */
export interface DecisionRecord {
  id: string;
  sessionId: string;
  requirement: string;
  /** 一句话结论 */
  solution: string;
  /** 复用这条结论前必须先核对的前提条件 */
  assumptions: string[];
  risks: string[];
  outcome: "approved" | "rejected";
  revision: number;
  decidedAt: string;
}

/** 记忆使用指标：没有这两个数，「记忆」就只是背概念 */
export interface MemoryUsageStat {
  /** 注入了几条（进当轮 prompt 的） */
  injected: number;
  /** 其中 pinned 保底几条 */
  pinned: number;
  /** 被回答真正用上的 */
  hit: number;
  /** 注入了但完全没被提的 */
  wasted: number;
  hitRate: number;
  wasteRate: number;
}

export interface MemorySnapshot {
  userId: string;
  sessionId: string;
  turns: Turn[];
  summary: EpisodicSummary;
  facts: Fact[];
}

export function emptySummary(): EpisodicSummary {
  return {
    goal: "",
    decisions: [],
    open: [],
    files: [],
    notes: [],
    foldedTurnIds: [],
    updatedAt: new Date().toISOString(),
  };
}

export function newTurn(role: Role2, content: string, tokens: number): Turn {
  return {
    id: `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`,
    role,
    content,
    at: new Date().toISOString(),
    tokens,
  };
}

export function emptyTaskState(sessionId: string): TaskState {
  return {
    sessionId,
    goal: "",
    phase: "idle",
    progress: [],
    pendingApprovals: 0,
    updatedAt: new Date().toISOString(),
  };
}

/** 某条事实是否还该进 prompt：被取代、或 TTL 到期，都不进 */
export function isFactActive(fact: Fact, now = Date.now()): boolean {
  if (fact.supersededById) return false;
  if (!fact.ttlDays) return true;
  const updated = Date.parse(fact.updatedAt);
  if (Number.isNaN(updated)) return true;
  return now - updated <= fact.ttlDays * 24 * 60 * 60 * 1000;
}
