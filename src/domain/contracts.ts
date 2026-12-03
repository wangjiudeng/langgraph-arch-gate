/**
 * 跨层共享的类型只放这里：任何层都可以引它，它不引任何人。
 *
 * 这一层存在的理由很实际——类型是契约，不该因为「谁先定义」决定依赖方向。
 * 之前 domain 反向 import graph/tools 拿类型，就是缺了这块。
 */

/** ReAct 的一步：Agent 调了什么、为什么、结果如何 */
export interface ReactStep {
  step: number;
  tool: string;
  input: string;
  /** 这一步的理由，日志和前端都展示它——不然循环是个黑盒 */
  thought: string;
  ok: boolean;
  output: string;
}

/** ReAct 的下一步决定：继续调工具，还是收口 */
export type ReactDecision =
  | { kind: "tool"; tool: string; input: string; thought: string }
  | { kind: "done"; summary: string };

/** 对现有文档的修改申请：只收集，不落盘，等人放行 */
export interface WriteRequest {
  id: string;
  kind: "write_doc";
  doc: string;
  section: string;
  content: string;
  reason: string;
  /** 给人看的 diff 预览（旧行/新行各截一段） */
  diff: string;
}

/** LLM 契约（纯类型，不含实现）：换厂商不动业务代码 */
export type LlmRole = "system" | "user" | "assistant" | "tool";

export interface LlmMessage {
  role: LlmRole;
  content: string;
}

export interface LlmUsage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface LlmChatOptions {
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface LlmClassifyResult {
  label: string;
  confidence: number;
  reason?: string;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  chat(messages: LlmMessage[], opts?: LlmChatOptions): Promise<{ text: string; usage?: LlmUsage }>;
  stream(messages: LlmMessage[], opts?: LlmChatOptions): AsyncGenerator<string>;
  classify(input: string, labels: string[]): Promise<LlmClassifyResult>;
  json<T>(messages: LlmMessage[], opts?: LlmChatOptions): Promise<T>;
}

/** 规则等级 */
export type RuleSeverity = "high" | "medium";

/** 一条规则：只描述约束，不含检查逻辑 */
export interface ArchRule {
  id: string;
  title: string;
  severity: RuleSeverity;
  /** 为什么这条规则值钱 */
  why: string;
  /** 撞了之后怎么改 */
  fix: string;
}

/** 一条违规：证据 + 建议，能直接给人看 */
export interface ArchViolation {
  ruleId: string;
  severity: RuleSeverity;
  file: string;
  evidence: string;
  hint: string;
}
