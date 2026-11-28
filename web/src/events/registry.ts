/**
 * 事件渲染注册表：一个新事件类型只加一行，不改主流程。
 * 这就是「事件类型驱动渲染」的最小实现。
 */

export interface RenderContext {
  seq: number;
}

export type Renderer = (data: Record<string, unknown>, ctx: RenderContext) => void;

const renderers = new Map<string, Renderer>();

export function register(event: string, fn: Renderer): void {
  renderers.set(event, fn);
}

export function dispatch(event: string, data: Record<string, unknown>, ctx: RenderContext): void {
  const fn = renderers.get(event);
  if (!fn) {
    console.debug("[sse] 未注册的事件类型:", event);
    return;
  }
  fn(data, ctx);
}

export function knownEvents(): string[] {
  return [...renderers.keys()];
}
