/**
 * 可观测与韧性：四类归因、退避重试、备模降级、流式不重复吐字、指标账本。
 * 这些断言就是面试里"你怎么验证的"的答案本身。
 */
import test from "node:test";
import assert from "node:assert/strict";
import { classifyFailure } from "../src/llm/failure";
import { ResilientProvider } from "../src/llm/resilient";
import { MetricsRegistry } from "../src/obs/metrics";
import type { ClassifyResult, LlmProvider, Usage } from "../src/llm/types";

class FlakyProvider implements LlmProvider {
  readonly name = "flaky";
  readonly model = "flaky-1";
  calls = 0;
  constructor(
    private readonly plan: Array<"ok" | "timeout" | "format" | "protocol" | "ratelimit">,
    private readonly text = "答案",
  ) {}
  async chat(): Promise<{ text: string; usage?: Usage }> {
    return this.step<{ text: string; usage?: Usage }>((mode) => {
      if (mode === "timeout") {
        const err = new Error("aborted");
        err.name = "AbortError";
        throw err;
      }
      if (mode === "ratelimit") throw new Error("LLM 429: too many requests");
      if (mode === "format") throw new Error("模型未返回 JSON");
      if (mode === "protocol") throw new Error("LLM 500: boom");
      return { text: this.text, usage: { promptTokens: 10, completionTokens: 5 } };
    });
  }
  async *stream(): AsyncGenerator<string> {
    const mode = this.plan[Math.min(this.calls, this.plan.length - 1)]!;
    this.calls += 1;
    if (mode === "timeout") {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    }
    // 先吐半个字，再炸：验证"首字后不重试"
    yield "前";
    if (mode !== "ok") throw new Error("LLM 500: mid-stream boom");
    yield "后";
  }
  async classify(): Promise<ClassifyResult> {
    return { label: "chat", confidence: 0.9 };
  }
  async json<T>(): Promise<T> {
    return (await this.chat()) as unknown as T;
  }
  private step<T>(make: (mode: string) => T): T {
    const mode = this.plan[Math.min(this.calls, this.plan.length - 1)]!;
    this.calls += 1;
    return make(mode);
  }
}

const noSleep = async () => {};

test("归因：超时/限流 → timeout_rate_limit", () => {
  const aborted = new Error("The operation was aborted");
  aborted.name = "AbortError";
  assert.equal(classifyFailure(aborted).class, "timeout_rate_limit");
  assert.equal(classifyFailure(new Error("LLM 429: too many requests")).class, "timeout_rate_limit");
  assert.equal(classifyFailure(new Error("LLM 429: x")).retryable, true);
});

test("归因：格式错、死循环、协议异常各归各的", () => {
  assert.equal(classifyFailure(new Error("模型未返回 JSON")).class, "format_tool");
  assert.equal(classifyFailure(new Error("重复调用 search_docs(a)，判定打转")).class, "step_loop");
  assert.equal(classifyFailure(new Error("LLM 500: boom")).class, "protocol");
  assert.equal(classifyFailure(new Error("LLM 502: bad gateway")).retryable, true);
});

test("重试：第一次超时，第二次成功，账本记到 1 次重试", async () => {
  const m = new MetricsRegistry();
  const flaky = new FlakyProvider(["timeout", "ok"], "第二次成功");
  const rp = new ResilientProvider({ primary: flaky, maxAttempts: 2, baseDelayMs: 1, metrics: m, sleep: noSleep });
  const out = await rp.chat([]);
  assert.equal(out.text, "第二次成功");
  assert.equal(flaky.calls, 2);
  const snap = m.snapshot();
  // 调用级口径：1 次超时 + 1 次成功 → 分母是尝试次数
  assert.equal(snap.total, 2);
  assert.equal(snap.successRate, 0.5);
  assert.equal(snap.retries.total, 1);
  // 请求级口径：用户这一条请求拿到了答案
  m.recordRequest(true);
  assert.equal(m.snapshot().request.rate, 1);
});

test("降级：主模型一直失败 → 备模接管，成功率不被美化", async () => {
  const m = new MetricsRegistry();
  const primary = new FlakyProvider(["timeout", "timeout"]);
  const backup = new FlakyProvider(["ok"], "备模给的答案");
  const rp = new ResilientProvider({
    primary,
    fallbacks: [backup],
    maxAttempts: 2,
    baseDelayMs: 1,
    metrics: m,
    sleep: noSleep,
  });
  const out = await rp.chat([]);
  assert.equal(out.text, "备模给的答案");
  const snap = m.snapshot();
  // 主模型两次超时各记一笔失败，备模成功记一笔成功 → 1/3
  assert.equal(snap.total, 3);
  assert.equal(snap.ok, 1);
  assert.equal(snap.successRate, 0.3333);
  assert.equal(snap.byClass.timeout_rate_limit.count, 2);
  assert.equal(snap.degraded.calls, 1);
});

test("全链路失败：所有降级都挂才抛错，错误码可归因", async () => {
  const m = new MetricsRegistry();
  const rp = new ResilientProvider({
    primary: new FlakyProvider(["format"]),
    fallbacks: [new FlakyProvider(["format"])],
    maxAttempts: 1,
    metrics: m,
    sleep: noSleep,
  });
  await assert.rejects(() => rp.chat([]), /E_FORMAT/);
  assert.equal(m.snapshot().byClass.format_tool.count, 2);
});

test("流式：首字后炸不重试（否则回答吐两遍）", async () => {
  const m = new MetricsRegistry();
  const flaky = new FlakyProvider(["protocol"]);
  const rp = new ResilientProvider({ primary: flaky, maxAttempts: 2, baseDelayMs: 1, metrics: m, sleep: noSleep });
  const chunks: string[] = [];
  await assert.rejects(async () => {
    for await (const c of rp.stream([])) chunks.push(c);
  }, /E_PROTOCOL|500/);
  assert.deepEqual(chunks, ["前"]);
  assert.equal(flaky.calls, 1, "首字后不允许再调一次");
});

test("指标账本：P95、四类占比、额度累加", () => {
  const m = new MetricsRegistry();
  for (let i = 0; i < 10; i += 1) {
    m.record({ kind: "llm_call", ok: true, latencyMs: 100 + i * 10, promptTokens: 100, completionTokens: 50 });
  }
  m.record({ kind: "llm_call", ok: false, failure: "timeout_rate_limit", latencyMs: 3000 });
  m.record({ kind: "agent_stop", ok: false, failure: "step_loop", latencyMs: 0 });
  const s = m.snapshot();
  assert.equal(s.total, 12);
  assert.equal(s.failed, 2);
  assert.equal(s.successRate, 0.8333);
  assert.equal(s.byClass.timeout_rate_limit.count, 1);
  assert.equal(s.byClass.step_loop.count, 1);
  assert.equal(s.byClass.timeout_rate_limit.ratio, 0.5);
  assert.equal(s.tokens.prompt, 1000);
  assert.ok(s.latency.p95Ms >= 290);
  assert.ok(s.firstToken.samples === 0);
});
