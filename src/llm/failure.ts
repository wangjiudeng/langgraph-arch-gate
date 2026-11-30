/**
 * 失败归因：把五花八门的异常压成四类，才能做分类看板和分级处置。
 *
 * 归因规则不追求"百分百精确"，要求的是**稳定、可复现、可解释**——
 * 面试时讲"我怎么分的、为什么这么分、分错了会怎样"，比一个漂亮数字值钱。
 */
import type { FailureClass } from "../obs/metrics";

export interface FailureInfo {
  class: FailureClass;
  /** 给日志/SSE 用的错误码，别把上游原始报文透给前端 */
  code: string;
  retryable: boolean;
  message: string;
}

/**
 * 只有「明确让你慢点」的才算限流：429 太多请求、529 过载。
 * 503 是上游自身不可用，归到协议异常——两类处置不同：
 * 限流要退避等窗口，503 可以直接切备模。
 */
const RATE_LIMIT_CODES = new Set(["429", "529"]);

function statusOf(err: unknown): number | null {
  if (typeof err === "object" && err !== null) {
    const anyErr = err as { status?: unknown; statusCode?: unknown; cause?: unknown };
    const raw = anyErr.status ?? anyErr.statusCode;
    if (typeof raw === "number") return raw;
    if (typeof raw === "string" && /^\d+$/.test(raw)) return Number(raw);
    if (anyErr.cause) return statusOf(anyErr.cause);
  }
  return null;
}

function messageOf(err: unknown): string {
  if (err instanceof Error) return err.message;
  if (typeof err === "string") return err;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

/** 从 `LLM 429: ...` 这种我们自造的报文里抠状态码 */
function statusFromMessage(message: string): number | null {
  const m = /LLM\s+(\d{3})\b/.exec(message);
  if (m) return Number(m[1]);
  if (/rate[\s_-]?limit|too many requests|quota/i.test(message)) return 429;
  return null;
}

export function classifyFailure(err: unknown): FailureInfo {
  const message = messageOf(err);
  const name = err instanceof Error ? err.name : "";
  const status = statusOf(err) ?? statusFromMessage(message);

  // 1. 超时 / 限流：可重试，且要退避
  const isAbort = name === "AbortError" || name === "TimeoutError" || /aborted|timeout|timed out/i.test(message);
  if (isAbort || (status !== null && RATE_LIMIT_CODES.has(String(status)))) {
    return {
      class: "timeout_rate_limit",
      code: isAbort ? "E_TIMEOUT" : `E_UPSTREAM_${status}`,
      retryable: true,
      message,
    };
  }

  // 2. 格式与工具错：重试可能有用（同模型重采样），但更该修 prompt / 换模型
  if (/未返回\s*JSON|Unexpected token|JSON at position|语法错误|工具.*(不存在|不合规)|tool.*(invalid|unknown)/i.test(message)) {
    return { class: "format_tool", code: "E_FORMAT", retryable: true, message };
  }

  // 3. 超步死循环：不是异常，是 Agent 自己的刹车，由子图显式记账
  if (/步数上限|重复调用|判定打转|步.*上限/.test(message)) {
    return { class: "step_loop", code: "E_STEP_LOOP", retryable: false, message };
  }

  // 4. 其它一律协议层：5xx、连接断开、响应体为空
  return {
    class: "protocol",
    code: status !== null ? `E_PROTOCOL_${status}` : "E_PROTOCOL",
    retryable: status !== null && status >= 500,
    message,
  };
}
