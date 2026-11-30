/**
 * 链路上下文：一个请求一个 traceId，贯穿「路由 → 调研 → 方案 → 闸门 → 落盘」。
 *
 * 用 AsyncLocalStorage 而不是把 traceId 塞进每个函数签名——
 * 图节点是纯函数，不该为了日志多背一个参数；并发请求之间也不会串。
 */
import { AsyncLocalStorage } from "node:async_hooks";

interface TraceStore {
  traceId: string;
  sessionId?: string;
}

const storage = new AsyncLocalStorage<TraceStore>();

export function newTraceId(prefix = "t"): string {
  const rand = Math.random().toString(36).slice(2, 8);
  return `${prefix}-${Date.now().toString(36)}-${rand}`;
}

export function runWithTrace<T>(store: TraceStore, fn: () => T): T {
  return storage.run(store, fn);
}

export function currentTraceId(): string | undefined {
  return storage.getStore()?.traceId;
}

export function currentSessionId(): string | undefined {
  return storage.getStore()?.sessionId;
}
