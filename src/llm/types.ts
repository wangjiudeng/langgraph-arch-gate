/**
 * 大模型抽象层：只定义契约，不绑定厂商。
 * 上层（routing / memory / graph）只认接口，换个模型不改业务代码。
 */

export type Role = "system" | "user" | "assistant" | "tool";

export interface LlmMessage {
  role: Role;
  content: string;
}

export interface Usage {
  promptTokens?: number;
  completionTokens?: number;
  totalTokens?: number;
}

export interface ChatOptions {
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
}

export interface ClassifyResult {
  label: string;
  confidence: number;
  reason?: string;
}

export interface LlmProvider {
  readonly name: string;
  readonly model: string;
  chat(messages: LlmMessage[], opts?: ChatOptions): Promise<{ text: string; usage?: Usage }>;
  stream(messages: LlmMessage[], opts?: ChatOptions): AsyncGenerator<string>;
  classify(input: string, labels: string[]): Promise<ClassifyResult>;
  json<T>(messages: LlmMessage[], opts?: ChatOptions): Promise<T>;
}
