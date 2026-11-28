/**
 * Mock Provider：不依赖任何 API Key，保证 clone 下来就能跑全链路。
 * 它用规则伪造"像模型"的输出，用于演示、单测与 CI。
 */
import { matchRule } from "../routing/rules";
import type { ChatOptions, ClassifyResult, LlmMessage, LlmProvider, Usage } from "./types";

export interface MockOptions {
  /** 每个流式分片的间隔，测试里传 0 */
  chunkDelayMs?: number;
  chunkSize?: number;
}

function approxTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    if (/[\u4e00-\u9fff]/.test(ch)) cjk += 1;
    else other += 1;
  }
  return Math.ceil(cjk + other / 4);
}

function lastUser(messages: LlmMessage[]): string {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const m = messages[i];
    if (m && m.role === "user") return m.content;
  }
  return "";
}

function hasMemory(messages: LlmMessage[]): boolean {
  return messages.some((m) => m.role === "system" && m.content.includes("【长期偏好】"));
}

export class MockProvider implements LlmProvider {
  readonly name = "mock";
  readonly model = "mock-rule-v1";

  private readonly chunkDelayMs: number;
  private readonly chunkSize: number;

  constructor(opts: MockOptions = {}) {
    this.chunkDelayMs = opts.chunkDelayMs ?? 18;
    this.chunkSize = opts.chunkSize ?? 10;
  }

  async chat(
    messages: LlmMessage[],
    _opts?: ChatOptions,
  ): Promise<{ text: string; usage?: Usage }> {
    const text = this.compose(messages);
    const promptTokens = messages.reduce((n, m) => n + approxTokens(m.content), 0);
    return {
      text,
      usage: { promptTokens, completionTokens: approxTokens(text), totalTokens: promptTokens + approxTokens(text) },
    };
  }

  async *stream(messages: LlmMessage[], opts?: ChatOptions): AsyncGenerator<string> {
    const { text } = await this.chat(messages, opts);
    for (let i = 0; i < text.length; i += this.chunkSize) {
      if (opts?.signal?.aborted) return;
      yield text.slice(i, i + this.chunkSize);
      if (this.chunkDelayMs > 0) await new Promise((r) => setTimeout(r, this.chunkDelayMs));
    }
  }

  async classify(input: string, labels: string[]): Promise<ClassifyResult> {
    const hit = matchRule(input);
    if (hit && labels.includes(hit.label)) {
      return { label: hit.label, confidence: hit.score, reason: hit.reason };
    }
    // 没命中强特征，给一个低置信的默认值，交给阈值层决定
    return { label: labels[0] ?? "chat", confidence: 0.55, reason: "规则未命中" };
  }

  async json<T>(_messages: LlmMessage[], _opts?: ChatOptions): Promise<T> {
    // Mock 不做结构化生成，返回空对象；真实链路由规则实现负责
    return {} as T;
  }

  private compose(messages: LlmMessage[]): string {
    const input = lastUser(messages);
    const hit = matchRule(input);
    const remembered = hasMemory(messages);
    const tail = remembered ? "（已带上你的长期偏好）" : "";

    if (hit?.label === "memory") {
      return `好的，记下了：${input.replace(/^(请)?(你)?(记住|记一下|记下来)[，,：:]?/, "").trim()}${tail}`;
    }
    if (hit?.label === "knowledge") {
      return `按当前接入方式，这个问题会先走检索再回答。演示环境没有真实知识库，我先给结论：${input.slice(0, 40)}。真实环境下这里会把检索到的片段合成带引用的回答。`;
    }
    return `收到：「${input.slice(0, 60)}」。这是 Mock 模型生成的回答，用于验证链路；配置 LLM_API_KEY 后会换成真实模型输出。${tail}`;
  }
}
