/**
 * Provider 工厂：有 key 用真模型，没 key 用 Mock，永远能启动。
 */
import { MockProvider } from "./mock";
import { OpenAICompatProvider } from "./openai";
import { ResilientProvider } from "./resilient";
import type { LlmProvider } from "./types";

export interface ProviderEnv {
  LLM_PROVIDER?: string;
  LLM_API_KEY?: string;
  LLM_BASE_URL?: string;
  LLM_MODEL?: string;
  LLM_TIMEOUT_MS?: string;
}

export function createProvider(env: ProviderEnv = process.env as ProviderEnv): LlmProvider {
  return resolveProvider(null, env);
}

/**
 * 运行期设置优先，环境变量兜底，都没有就 Mock —— 保证 clone 下来零配置能跑。
 * 界面里改了配置，调一次这里就能换掉当前 provider，不用重启。
 */
export function resolveProvider(
  settings?: { provider?: string; apiKey?: string; baseUrl?: string; model?: string; timeoutMs?: number } | null,
  env: ProviderEnv = process.env as ProviderEnv,
): LlmProvider {
  const s = settings ?? {};
  const uiMode = (s.provider ?? "").toLowerCase();
  const envMode = (env.LLM_PROVIDER ?? "").toLowerCase();
  const mode = uiMode && uiMode !== "auto" ? uiMode : envMode || "auto";

  const key = s.apiKey?.trim() || env.LLM_API_KEY?.trim();

  if (mode === "mock") return new MockProvider();
  if (!key) return new MockProvider();

  return new OpenAICompatProvider({
    baseUrl: s.baseUrl?.trim() || env.LLM_BASE_URL?.trim() || "https://api.openai.com/v1",
    apiKey: key,
    model: s.model?.trim() || env.LLM_MODEL?.trim() || "gpt-4o-mini",
    timeoutMs: s.timeoutMs ?? (env.LLM_TIMEOUT_MS ? Number(env.LLM_TIMEOUT_MS) : undefined),
  });
}

/**
 * 给任意 provider 套上「超时 + 退避重试 + 备模降级」，
 * 末级固定放 MockProvider：降级到底也要有输出，不许把用户晾在空响应上。
 */
export function withResilience(
  primary: LlmProvider,
  opts: { traceId?: () => string | undefined; maxAttempts?: number; attemptTimeoutMs?: number } = {},
): ResilientProvider {
  return new ResilientProvider({
    primary,
    fallbacks: primary.name === "mock" ? [] : [new MockProvider({ chunkDelayMs: 0 })],
    maxAttempts: opts.maxAttempts,
    attemptTimeoutMs: opts.attemptTimeoutMs,
    traceId: opts.traceId,
  });
}

export { MockProvider } from "./mock";
export { OpenAICompatProvider } from "./openai";
export { ResilientProvider } from "./resilient";
export { classifyFailure } from "./failure";
export type { LlmProvider, LlmMessage, Usage, ClassifyResult, ChatOptions } from "./types";
