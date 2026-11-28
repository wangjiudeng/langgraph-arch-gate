/**
 * 记忆领域类型：四层记忆的数据形状。
 * 关键点：会话摘要是「结构化四字段」，不是一句话概括。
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

export interface Fact {
  key: string;
  value: string;
  confidence: number;
  source: "explicit" | "implicit";
  updatedAt: string;
  previousValue?: string;
  hitCount: number;
  lastUsedAt?: string;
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
