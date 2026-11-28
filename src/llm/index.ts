/**
 * Provider 工厂：有 key 用真模型，没 key 用 Mock，永远能启动。
 */
import { MockProvider } from "./mock";
import { OpenAICompatProvider } from "./openai";
import type { LlmProvider } from "./types";

export interface ProviderEnv {
  LLM_PROVIDER?: string;
  LLM_API_KEY?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  LLM_TIMEOUT_MS?: string;
}

export function createProvider(env: ProviderEnv = process.env as ProviderEnv): LlmProvider {
  const mode = (env.LLM_PROVIDER ?? "auto").toLowerCase();
  const key = env.LLM_API_KEY?.trim();

  if (mode === "mock") return new MockProvider();
  if (!key) return new MockProvider();

  return new OpenAICompatProvider({
    baseUrl: env.LLM_BASE_URL?.trim() || "https://api.openai.com/v1",
    apiKey: key,
    model: env.LLM_MODEL?.trim() || "gpt-4o-mini",
    timeoutMs: env.LLM_TIMEOUT_MS ? Number(env.LLM_TIMEOUT_MS) : undefined,
  });
}

export { MockProvider } from "./mock";
export { OpenAICompatProvider } from "./openai";
export type { LlmProvider, LlmMessage, Usage, ClassifyResult, ChatOptions } from "./types";
