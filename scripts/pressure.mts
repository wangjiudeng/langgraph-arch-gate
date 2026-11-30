/**
 * 故障注入压测：证明"分类看板 + 降级链"在真实故障下真的工作。
 *
 * 重要约定（面试必须这么说，不许包装）：
 * 这是**本地故障注入**，不是真实厂商压测——上游是按设定概率抛四类错误的模拟器。
 * 它能回答"你的降级和重试有没有用"，不能回答"某个厂商的 SLA 是多少"。
 * 后者只有一个诚实答案：拿真实 key、真实并发跑过才算。
 *
 * 运行：npm run pressure -- 200
 */
import { ResilientProvider } from "../src/llm/resilient";
import { MetricsRegistry, FAILURE_CLASSES, FAILURE_LABEL } from "../src/obs/metrics";
import type { ClassifyResult, LlmMessage, LlmProvider, Usage } from "../src/llm/types";

const ROUNDS = Number(process.argv[2] ?? 200);

/** 上游模拟器：按概率抛四类错误，正常时给固定延迟 */
class FaultyUpstream implements LlmProvider {
  readonly name = "faulty-upstream";
  readonly model = "sim-v1";

  constructor(
    private readonly rates: { timeout: number; ratelimit: number; format: number; protocol: number },
    private readonly p50Ms = 120,
  ) {}

  private async simulate(): Promise<void> {
    // 长尾：p50 附近抖动，10% 概率翻 3 倍
    const base = this.p50Ms * (Math.random() < 0.1 ? 3 : 1);
    await new Promise((r) => setTimeout(r, Math.round(base * (0.6 + Math.random() * 0.8))));
    const x = Math.random();
    const { timeout, ratelimit, format, protocol } = this.rates;
    if (x < timeout) {
      const err = new Error(`upstream timeout (simulated)`);
      err.name = "TimeoutError";
      throw err;
    }
    if (x < timeout + ratelimit) throw new Error("LLM 429: rate limited (simulated)");
    if (x < timeout + ratelimit + format) throw new Error("模型未返回 JSON (simulated)");
    if (x < timeout + ratelimit + format + protocol) throw new Error("LLM 503: upstream unavailable (simulated)");
  }

  async chat(_m: LlmMessage[]): Promise<{ text: string; usage?: Usage }> {
    await this.simulate();
    return { text: "压测回答", usage: { promptTokens: 820, completionTokens: 160 } };
  }

  async *stream(_m: LlmMessage[]): AsyncGenerator<string> {
    // 首字延迟单独模拟：比总耗时短一截
    await new Promise((r) => setTimeout(r, Math.round(this.p50Ms * 0.35)));
    await this.simulate();
    yield "压";
    yield "测";
  }

  async classify(input: string, labels: string[]): Promise<ClassifyResult> {
    await this.simulate();
    return { label: labels[0] ?? "chat", confidence: 0.8, reason: input.slice(0, 10) };
  }

  async json<T>(): Promise<T> {
    await this.simulate();
    return {} as T;
  }
}

/** 备模：健康，但没有"首字更快"的假设——降级只保证可用，不保证更快 */
class HealthyBackup implements LlmProvider {
  readonly name = "backup-sim";
  readonly model = "backup-v1";
  private async wait(): Promise<void> {
    await new Promise((r) => setTimeout(r, 90 + Math.random() * 40));
  }
  async chat(): Promise<{ text: string; usage?: Usage }> {
    await this.wait();
    return { text: "备模回答", usage: { promptTokens: 780, completionTokens: 150 } };
  }
  async *stream(): AsyncGenerator<string> {
    await this.wait();
    yield "备";
    yield "模";
  }
  async classify(_i: string, labels: string[]): Promise<ClassifyResult> {
    await this.wait();
    return { label: labels[0] ?? "chat", confidence: 0.7, reason: "backup" };
  }
  async json<T>(): Promise<T> {
    await this.wait();
    return {} as T;
  }
}

async function main(): Promise<void> {
  const m = new MetricsRegistry();
  const rp = new ResilientProvider({
    primary: new FaultyUpstream({ timeout: 0.06, ratelimit: 0.04, format: 0.02, protocol: 0.01 }),
    fallbacks: [new HealthyBackup()],
    maxAttempts: 2,
    baseDelayMs: 60,
    attemptTimeoutMs: 800,
    metrics: m,
  });

  for (let i = 0; i < ROUNDS; i += 1) {
    try {
      if (i % 2 === 0) await rp.chat([{ role: "user", content: "压测" }]);
      else {
        // 流式也压一半：验证"首字后不重试"这条在故障下不吐重复内容
        for await (const _ of rp.stream([{ role: "user", content: "压测" }])) void _;
      }
      m.recordRequest(true);
    } catch {
      // 全链路都挂：这条请求算失败，真实环境要进死信/告警
      m.recordRequest(false);
    }
  }

  const s = m.snapshot();
  const pct = (n: number) => `${(n * 100).toFixed(1)}%`;

  console.log("=".repeat(64));
  console.log(`本地故障注入压测（非真实厂商 SLA）  轮次 ${ROUNDS}  并发 1`);
  console.log("注入比例：超时 6% / 限流 4% / 格式错 2% / 协议错 1%");
  console.log("=".repeat(64));
  console.log(`上游尝试次数        ${s.total}`);
  console.log(`调用级成功率        ${pct(s.successRate)}（成功 ${s.ok} / 失败 ${s.failed}）`);
  console.log(`请求级成功率        ${pct(s.request.rate)}（${s.request.ok}/${s.request.total}，降级成功也算成功）`);
  console.log(`走降级的请求        ${s.degraded.calls} 次，占 ${pct(s.degraded.ratio)}`);
  console.log(`触发重试            ${s.retries.calls} 次调用，共 ${s.retries.total} 次重试`);
  console.log("-".repeat(64));
  console.log("失败分类（分母=失败次数）");
  for (const cls of FAILURE_CLASSES) {
    const c = s.byClass[cls];
    console.log(
      `  ${FAILURE_LABEL[cls].padEnd(6, "　")} ${String(c.count).padStart(4)} 条  占比 ${pct(c.ratio).padStart(6)}  失败耗时 P50 ${c.p50Ms}ms / P95 ${c.p95Ms}ms`,
    );
  }
  console.log("-".repeat(64));
  console.log(`整体耗时 P50 ${s.latency.p50Ms}ms / P95 ${s.latency.p95Ms}ms / 最大 ${s.latency.maxMs}ms`);
  console.log(`首字延迟 P50 ${s.firstToken.p50Ms}ms / P95 ${s.firstToken.p95Ms}ms（样本 ${s.firstToken.samples}）`);
  console.log(`额度消耗   prompt ${s.tokens.prompt} / completion ${s.tokens.completion}`);
  console.log("=".repeat(64));
  console.log("说明：数字来自本机模拟上游，用来验证判定与降级链；不用于对外宣称 SLA。");
}

void main();
