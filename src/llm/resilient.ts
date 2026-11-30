/**
 * 韧性包装：超时 → 指数退避重试 → 备模降级 → 记账。
 *
 * 三个设计取舍（面试必问，先说清再写代码）：
 * 1. **重试只重试"可重试"的类**：超时/限流/5xx 退避重试；格式错只重试一次（多半是模型偶发），
 *    工具名非法这类直接不重试——重试也是白烧钱。
 * 2. **流式调用一旦吐字就不再重试**：已经发给用户的字收不回，再重试会输出两遍。
 *    所以"首字前"重试，"首字后"直接熔断走降级。
 * 3. **降级是链不是开关**：主模型 → 备模型 → Mock/模板，任何一级成功就算成功，
 *    但会记 `degraded=true`，成功率不会被降级"美化"成 100%。
 *
 * 这一层刻意不引入 Redis / 消息队列：单实例内存计数，重启清零，边界写在文档里。
 */
import type { ChatOptions, ClassifyResult, LlmMessage, LlmProvider, Usage } from "./types";
import { classifyFailure, type FailureInfo } from "./failure";
import { metrics as defaultMetrics, type MetricsRegistry } from "../obs/metrics";

export interface ResilientOptions {
  primary: LlmProvider;
  /** 降级链：主模型失败后按顺序试。最后一级通常是 Mock/模板，保证"永远有输出" */
  fallbacks?: LlmProvider[];
  /** 单次尝试的最大次数（含第一次）。默认 2：一次重试，够用且不拖长尾 */
  maxAttempts?: number;
  /** 退避基数：120ms → 240ms → 480ms（加 ±30% 抖动，避免整批同时重试） */
  baseDelayMs?: number;
  /** 单次尝试超时，覆盖 provider 内部超时 */
  attemptTimeoutMs?: number;
  metrics?: MetricsRegistry;
  /** 取当前请求的 traceId，用于把失败挂到某条链路上 */
  traceId?: () => string | undefined;
  /** 可注入的休眠，测试里传 0 延迟 */
  sleep?: (ms: number) => Promise<void>;
}

export interface ResilientCallReport {
  ok: boolean;
  provider: string;
  attempts: number;
  degraded: boolean;
  failure?: FailureInfo;
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  if (!Number.isFinite(ms) || ms <= 0) return p;
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      const err = new Error(`${label} timeout after ${ms}ms`);
      err.name = "TimeoutError";
      reject(err);
    }, ms);
    p.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** 把「重试 → 换备模」写成一条链，chat/json/classify/stream 共用同一套策略 */
export class ResilientProvider implements LlmProvider {
  readonly name: string;
  readonly model: string;
  private readonly chain: LlmProvider[];
  private readonly maxAttempts: number;
  private readonly baseDelayMs: number;
  private readonly attemptTimeoutMs: number;
  private readonly metrics: MetricsRegistry;
  private readonly traceId?: () => string | undefined;
  private readonly sleep: (ms: number) => Promise<void>;
  private lastReport: ResilientCallReport | null = null;

  constructor(opts: ResilientOptions) {
    this.name = opts.primary.name;
    this.model = opts.primary.model;
    this.chain = [opts.primary, ...(opts.fallbacks ?? [])];
    this.maxAttempts = Math.max(1, opts.maxAttempts ?? 2);
    this.baseDelayMs = Math.max(0, opts.baseDelayMs ?? 120);
    this.attemptTimeoutMs = opts.attemptTimeoutMs ?? 60_000;
    this.metrics = opts.metrics ?? defaultMetrics;
    this.traceId = opts.traceId;
    this.sleep = opts.sleep ?? defaultSleep;
  }

  /** 最近一次调用的处置过程，给 SSE 的 error 事件和 /api/metrics 用 */
  report(): ResilientCallReport | null {
    return this.lastReport;
  }

  async chat(messages: LlmMessage[], opts?: ChatOptions): Promise<{ text: string; usage?: Usage }> {
    return this.run("chat", (p, attemptOpts) => p.chat(messages, attemptOpts), opts);
  }

  async json<T>(messages: LlmMessage[], opts?: ChatOptions): Promise<T> {
    // json 失败换模型可能是另一种 prompt 风格，但契约一致，直接复用链
    return this.run("json", (p, attemptOpts) => p.json<T>(messages, attemptOpts), opts);
  }

  async classify(input: string, labels: string[]): Promise<ClassifyResult> {
    const startedAt = Date.now();
    let lastFailure: FailureInfo | null = null;
    let attempts = 0;
    let degraded = false;

    for (let idx = 0; idx < this.chain.length; idx += 1) {
      const provider = this.chain[idx]!;
      if (idx > 0) degraded = true;
      const triesForThis = idx === 0 ? this.maxAttempts : 1;
      for (let attempt = 0; attempt < triesForThis; attempt += 1) {
        attempts += 1;
        try {
          const result = await withTimeout(
            provider.classify(input, labels),
            this.attemptTimeoutMs,
            `${provider.name}.classify`,
          );
          this.record({
            ok: true,
            provider: provider.name,
            latencyMs: Date.now() - startedAt,
            retries: attempts - 1,
            degraded,
          });
          return result;
        } catch (err) {
          lastFailure = classifyFailure(err);
          if (!lastFailure.retryable) break;
          if (attempt + 1 < triesForThis) await this.sleep(this.backoff(attempt));
        }
      }
    }

    // 分类彻底失败不抛错：上层有规则兜底，这里给个低置信结果最安全
    return { label: labels[0] ?? "chat", confidence: 0.5, reason: "分类降级（重试与备模均失败）" };
  }

  /**
   * 流式：首字前允许重试与换模，首字后只熔断不重试——
   * 否则同一条回答会吐出两遍，这是流式重试最常见的坑。
   */
  async *stream(messages: LlmMessage[], opts?: ChatOptions): AsyncGenerator<string> {
    const startedAt = Date.now();
    let attempts = 0;
    let lastFailure: FailureInfo | null = null;
    let firstTokenMs: number | undefined;

    for (let idx = 0; idx < this.chain.length; idx += 1) {
      const provider = this.chain[idx]!;
      const degraded = idx > 0;
      const triesForThis = idx === 0 ? this.maxAttempts : 1;

      for (let attempt = 0; attempt < triesForThis; attempt += 1) {
        attempts += 1;
        let emitted = false;
        try {
          const iterator = provider.stream(messages, opts)[Symbol.asyncIterator]();
          // 首字前用超时兜住：上游卡住不回，不等 60 秒
          while (true) {
            const nextPromise = iterator.next();
            const next = emitted
              ? await nextPromise
              : await withTimeout(nextPromise, this.attemptTimeoutMs, `${provider.name}.stream.firstToken`);
            if (next.done) break;
            if (!emitted) {
              emitted = true;
              firstTokenMs = Date.now() - startedAt;
            }
            yield next.value;
          }
          this.record({
            ok: true,
            provider: provider.name,
            latencyMs: Date.now() - startedAt,
            firstTokenMs,
            retries: attempts - 1,
            degraded,
          });
          return;
        } catch (err) {
          lastFailure = classifyFailure(err);
          const hasOutput = emitted;
          this.record({
            ok: false,
            provider: provider.name,
            latencyMs: Date.now() - startedAt,
            firstTokenMs,
            retries: attempts - 1,
            degraded,
            failure: lastFailure.class,
          });
          // 已吐字：不重试、不换模，直接把错误抛给上层（前端保留已收到的部分）
          if (hasOutput) {
            this.lastReport = { ok: false, provider: provider.name, attempts, degraded, failure: lastFailure };
            throw err;
          }
          if (!lastFailure.retryable) break;
          if (attempt + 1 < triesForThis) await this.sleep(this.backoff(attempt));
        }
      }
    }

    this.lastReport = {
      ok: false,
      provider: this.name,
      attempts,
      degraded: true,
      failure: lastFailure ?? undefined,
    };
    throw new Error(`全部降级链路失败：${lastFailure?.code ?? "E_UNKNOWN"}`);
  }

  private async run<T>(
    kind: string,
    invoke: (p: LlmProvider, opts?: ChatOptions) => Promise<T>,
    opts?: ChatOptions,
  ): Promise<T> {
    const startedAt = Date.now();
    let attempts = 0;
    let lastFailure: FailureInfo | null = null;

    for (let idx = 0; idx < this.chain.length; idx += 1) {
      const provider = this.chain[idx]!;
      const degraded = idx > 0;
      const triesForThis = idx === 0 ? this.maxAttempts : 1;

      for (let attempt = 0; attempt < triesForThis; attempt += 1) {
        attempts += 1;
        try {
          const result = await withTimeout(invoke(provider, opts), this.attemptTimeoutMs, `${provider.name}.${kind}`);
          // 额度要记到账上：回答便宜还是贵，面试官问"成本怎么控"就靠这行数据
          const usage = (result as { usage?: Usage } | null)?.usage;
          this.record({
            ok: true,
            provider: provider.name,
            latencyMs: Date.now() - startedAt,
            retries: attempts - 1,
            degraded,
            promptTokens: usage?.promptTokens,
            completionTokens: usage?.completionTokens,
          });
          this.lastReport = { ok: true, provider: provider.name, attempts, degraded };
          return result;
        } catch (err) {
          lastFailure = classifyFailure(err);
          // 每次尝试都记一笔：调用级失败率的分母是"尝试次数"，不是"用户请求数"
          this.record({
            ok: false,
            provider: provider.name,
            latencyMs: Date.now() - startedAt,
            retries: attempts - 1,
            degraded,
            failure: lastFailure.class,
          });
          if (!lastFailure.retryable) break;
          if (attempt + 1 < triesForThis) await this.sleep(this.backoff(attempt));
        }
      }
    }

    this.lastReport = {
      ok: false,
      provider: this.name,
      attempts,
      degraded: true,
      failure: lastFailure ?? undefined,
    };
    throw new Error(`${kind} 全部降级链路失败：${lastFailure?.code ?? "E_UNKNOWN"}`);
  }

  private backoff(attempt: number): number {
    const base = this.baseDelayMs * 2 ** attempt;
    const jitter = base * (Math.random() * 0.6 - 0.3);
    return Math.max(0, Math.round(base + jitter));
  }

  private record(input: {
    ok: boolean;
    provider: string;
    latencyMs: number;
    firstTokenMs?: number;
    retries: number;
    degraded: boolean;
    failure?: FailureInfo["class"];
    promptTokens?: number;
    completionTokens?: number;
  }): void {
    this.metrics.record({
      kind: "llm_call",
      ok: input.ok,
      provider: input.provider,
      latencyMs: input.latencyMs,
      firstTokenMs: input.firstTokenMs,
      retries: input.retries,
      degraded: input.degraded,
      failure: input.failure,
      promptTokens: input.promptTokens,
      completionTokens: input.completionTokens,
      traceId: this.traceId?.(),
    });
  }
}
