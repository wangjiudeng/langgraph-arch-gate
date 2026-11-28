/**
 * OpenAI 兼容 Provider：只要厂商支持 /v1/chat/completions，就能接。
 * 已覆盖 DeepSeek、豆包、智谱、Moonshot、OpenAI 等。
 */
import { matchRule } from "../routing/rules";
import type { ChatOptions, ClassifyResult, LlmMessage, LlmProvider, Usage } from "./types";

export interface OpenAICompatConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs?: number;
}

interface ChatCompletionResponse {
  choices?: Array<{ message?: { content?: string } }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}

function mapUsage(u: ChatCompletionResponse["usage"]): Usage | undefined {
  if (!u) return undefined;
  return {
    promptTokens: u.prompt_tokens,
    completionTokens: u.completion_tokens,
    totalTokens: u.total_tokens,
  };
}

export class OpenAICompatProvider implements LlmProvider {
  readonly name = "openai-compat";
  readonly model: string;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;

  constructor(cfg: OpenAICompatConfig) {
    this.baseUrl = cfg.baseUrl.replace(/\/$/, "");
    this.apiKey = cfg.apiKey;
    this.model = cfg.model;
    this.timeoutMs = cfg.timeoutMs ?? 60_000;
  }

  async chat(
    messages: LlmMessage[],
    opts?: ChatOptions,
  ): Promise<{ text: string; usage?: Usage }> {
    const res = await this.post(
      {
        model: this.model,
        messages,
        temperature: opts?.temperature ?? 0.3,
        max_tokens: opts?.maxTokens,
        stream: false,
      },
      opts?.signal,
    );
    const data = (await res.json()) as ChatCompletionResponse;
    const text = data.choices?.[0]?.message?.content ?? "";
    return { text, usage: mapUsage(data.usage) };
  }

  async *stream(messages: LlmMessage[], opts?: ChatOptions): AsyncGenerator<string> {
    const res = await this.post(
      {
        model: this.model,
        messages,
        temperature: opts?.temperature ?? 0.3,
        max_tokens: opts?.maxTokens,
        stream: true,
      },
      opts?.signal,
    );
    if (!res.body) throw new Error("stream body 为空");
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const frames = buffer.split("\n\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        const line = frame.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        const payload = line.slice(5).trim();
        if (payload === "[DONE]") return;
        try {
          const json = JSON.parse(payload) as {
            choices?: Array<{ delta?: { content?: string } }>;
          };
          const delta = json.choices?.[0]?.delta?.content;
          if (delta) yield delta;
        } catch {
          // 忽略无法解析的心跳/空帧
        }
      }
    }
  }

  async classify(input: string, labels: string[]): Promise<ClassifyResult> {
    const prompt: LlmMessage[] = [
      {
        role: "system",
        content:
          "你是意图分类器。只能从给定标签里选一个，输出 JSON：{\"label\":\"...\",\"confidence\":0.0-1.0,\"reason\":\"...\"}。置信度低于 0.5 时也必须给一个最可能的标签。",
      },
      { role: "user", content: `可选标签：${labels.join(" / ")}\n用户输入：${input}` },
    ];
    try {
      const raw = await this.json<ClassifyResult>(prompt, { temperature: 0 });
      if (raw.label && labels.includes(raw.label)) {
        return {
          label: raw.label,
          confidence: Math.max(0, Math.min(1, Number(raw.confidence) || 0)),
          reason: raw.reason,
        };
      }
    } catch {
      // 交给下面的规则兜底
    }
    const hit = matchRule(input);
    if (hit && labels.includes(hit.label)) {
      return { label: hit.label, confidence: hit.score, reason: `${hit.reason}（模型分类失败，规则兜底）` };
    }
    return { label: labels[0] ?? "chat", confidence: 0.5, reason: "分类降级" };
  }

  async json<T>(messages: LlmMessage[], opts?: ChatOptions): Promise<T> {
    const { text } = await this.chat(messages, { ...opts, temperature: 0 });
    const cleaned = text.trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start < 0 || end < 0) throw new Error("模型未返回 JSON");
    return JSON.parse(cleaned.slice(start, end + 1)) as T;
  }

  private async post(body: unknown, signal?: AbortSignal): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    const onAbort = () => controller.abort();
    signal?.addEventListener("abort", onAbort);
    try {
      const res = await fetch(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const detail = await res.text().catch(() => "");
        throw new Error(`LLM ${res.status}: ${detail.slice(0, 200)}`);
      }
      return res;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }
}
