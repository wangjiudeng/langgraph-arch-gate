/**
 * 指标登记处：一张"失败分类看板"的最小实现。
 *
 * 为什么要有它：面试官问"你项目里大模型调用失败率多少"，答"没统计过"就等于承认没上线过。
 * 这里把每次调用按四类归因记账，随时能算出成功率、各类占比、P50/P95、首字延迟和额度消耗。
 *
 * 四类口径（和业界拆法一致，不要混成一坨"失败"）：
 * 1. timeout_rate_limit：超时、限流（429）、上游过载；
 * 2. format_tool：返回不是合法 JSON、工具名/入参不合规；
 * 3. step_loop：Agent 自己打转——到步数上限、同动作重复；
 * 4. protocol：其它协议层异常（5xx、连接被断、响应体为空）。
 *
 * 只做进程内聚合：单实例够用，重启清零。要多实例就把 snapshot 推到 Prometheus，
 * 边界写在 docs/architecture-v2.md，不假装有。
 */

export type FailureClass = "timeout_rate_limit" | "format_tool" | "step_loop" | "protocol";

export const FAILURE_CLASSES: FailureClass[] = [
  "timeout_rate_limit",
  "format_tool",
  "step_loop",
  "protocol",
];

/** 分类的中文名，前端/文档共用一套说法，避免两处叫法不一样 */
export const FAILURE_LABEL: Record<FailureClass, string> = {
  timeout_rate_limit: "超时与限流",
  format_tool: "格式与工具错",
  step_loop: "超步死循环",
  protocol: "协议异常",
};

export type CallKind = "llm_call" | "agent_stop";

export interface RecordInput {
  kind: CallKind;
  provider?: string;
  ok: boolean;
  failure?: FailureClass;
  /** 整次耗时（含重试） */
  latencyMs: number;
  /** 首字延迟，只有流式调用才有 */
  firstTokenMs?: number;
  /** 这次调用重试了几次（0 表示一次成功） */
  retries?: number;
  /** 是否走到了降级（备模/模板兜底） */
  degraded?: boolean;
  promptTokens?: number;
  completionTokens?: number;
  traceId?: string;
}

export interface ClassStat {
  count: number;
  ratio: number;
  p50Ms: number;
  p95Ms: number;
}

export interface MetricsSnapshot {
  total: number;
  ok: number;
  failed: number;
  /** 调用级成功率（分母=尝试次数），保留 4 位小数；0 调用时给 1 */
  successRate: number;
  /** 请求级成功率（分母=用户请求数）：降级后拿到了答案也算成功，这是用户视角 */
  request: { total: number; ok: number; rate: number };
  byClass: Record<FailureClass, ClassStat>;
  latency: { p50Ms: number; p95Ms: number; maxMs: number };
  firstToken: { samples: number; p50Ms: number; p95Ms: number };
  retries: { total: number; calls: number };
  degraded: { calls: number; ratio: number };
  tokens: { prompt: number; completion: number };
  byProvider: Record<string, { total: number; failed: number }>;
  /** 最近 N 次调用明细，排查用；只留尾部，不让内存涨 */
  recent: Array<RecordInput & { at: number }>;
  since: string;
}

const RECENT_CAP = 50;

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  if (sorted.length === 1) return sorted[0]!;
  const idx = (sorted.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return Math.round(sorted[lo]!);
  const value = sorted[lo]! * (hi - idx) + sorted[hi]! * (idx - lo);
  return Math.round(value);
}

export class MetricsRegistry {
  private readonly since = new Date().toISOString();
  private requestTotal = 0;
  private requestOk = 0;
  private total = 0;
  private ok = 0;
  private readonly classCounts: Record<FailureClass, number> = {
    timeout_rate_limit: 0,
    format_tool: 0,
    step_loop: 0,
    protocol: 0,
  };
  /** 按分类存耗时，才能算"某一类失败大概多久才失败"——排查靠这个 */
  private readonly classLatency: Record<FailureClass, number[]> = {
    timeout_rate_limit: [],
    format_tool: [],
    step_loop: [],
    protocol: [],
  };
  private readonly allLatency: number[] = [];
  private readonly firstTokenLatency: number[] = [];
  private retryTotal = 0;
  private retryCalls = 0;
  private degradedCalls = 0;
  private promptTokens = 0;
  private completionTokens = 0;
  private readonly providerStats: Record<string, { total: number; failed: number }> = {};
  private recent: Array<RecordInput & { at: number }> = [];

  record(input: RecordInput): void {
    this.total += 1;
    if (input.ok) this.ok += 1;

    const latency = Math.max(0, Math.round(input.latencyMs));
    this.allLatency.push(latency);
    if (this.allLatency.length > 2000) this.allLatency.splice(0, this.allLatency.length - 2000);

    if (!input.ok) {
      const cls: FailureClass = input.failure ?? "protocol";
      this.classCounts[cls] += 1;
      const bucket = this.classLatency[cls];
      bucket.push(latency);
      if (bucket.length > 500) bucket.splice(0, bucket.length - 500);
    }

    if (typeof input.firstTokenMs === "number") {
      this.firstTokenLatency.push(Math.max(0, Math.round(input.firstTokenMs)));
      if (this.firstTokenLatency.length > 500) {
        this.firstTokenLatency.splice(0, this.firstTokenLatency.length - 500);
      }
    }

    if (typeof input.retries === "number" && input.retries > 0) {
      this.retryTotal += input.retries;
      this.retryCalls += 1;
    }
    if (input.degraded) this.degradedCalls += 1;

    this.promptTokens += input.promptTokens ?? 0;
    this.completionTokens += input.completionTokens ?? 0;

    const name = input.provider ?? "unknown";
    const stat = (this.providerStats[name] ??= { total: 0, failed: 0 });
    stat.total += 1;
    if (!input.ok) stat.failed += 1;

    this.recent.push({ ...input, at: Date.now() });
    if (this.recent.length > RECENT_CAP) this.recent.splice(0, this.recent.length - RECENT_CAP);
  }

  /** 请求级：一次用户请求最终有没有拿到结果（降级成功也算成功） */
  recordRequest(ok: boolean): void {
    this.requestTotal += 1;
    if (ok) this.requestOk += 1;
  }

  snapshot(): MetricsSnapshot {
    const failed = this.total - this.ok;
    const sorted = [...this.allLatency].sort((a, b) => a - b);
    const firstSorted = [...this.firstTokenLatency].sort((a, b) => a - b);

    const byClass = {} as Record<FailureClass, ClassStat>;
    for (const cls of FAILURE_CLASSES) {
      const count = this.classCounts[cls];
      const lat = [...this.classLatency[cls]].sort((a, b) => a - b);
      byClass[cls] = {
        count,
        ratio: failed === 0 ? 0 : Number((count / failed).toFixed(4)),
        p50Ms: percentile(lat, 0.5),
        p95Ms: percentile(lat, 0.95),
      };
    }

    return {
      total: this.total,
      ok: this.ok,
      failed,
      successRate: this.total === 0 ? 1 : Number((this.ok / this.total).toFixed(4)),
      request: {
        total: this.requestTotal,
        ok: this.requestOk,
        rate: this.requestTotal === 0 ? 1 : Number((this.requestOk / this.requestTotal).toFixed(4)),
      },
      byClass,
      latency: {
        p50Ms: percentile(sorted, 0.5),
        p95Ms: percentile(sorted, 0.95),
        maxMs: sorted.length ? sorted[sorted.length - 1]! : 0,
      },
      firstToken: {
        samples: firstSorted.length,
        p50Ms: percentile(firstSorted, 0.5),
        p95Ms: percentile(firstSorted, 0.95),
      },
      retries: { total: this.retryTotal, calls: this.retryCalls },
      degraded: {
        calls: this.degradedCalls,
        ratio: this.total === 0 ? 0 : Number((this.degradedCalls / this.total).toFixed(4)),
      },
      tokens: { prompt: this.promptTokens, completion: this.completionTokens },
      byProvider: { ...this.providerStats },
      recent: [...this.recent],
      since: this.since,
    };
  }

  /** 测试与压测脚本用：清空重来 */
  reset(): void {
    this.total = 0;
    this.ok = 0;
    this.requestTotal = 0;
    this.requestOk = 0;
    for (const cls of FAILURE_CLASSES) {
      this.classCounts[cls] = 0;
      this.classLatency[cls].length = 0;
    }
    this.allLatency.length = 0;
    this.firstTokenLatency.length = 0;
    this.retryTotal = 0;
    this.retryCalls = 0;
    this.degradedCalls = 0;
    this.promptTokens = 0;
    this.completionTokens = 0;
    for (const k of Object.keys(this.providerStats)) delete this.providerStats[k];
    this.recent = [];
  }
}

/** 全局单例：server 与 CLI 共用同一份账本 */
export const metrics = new MetricsRegistry();
