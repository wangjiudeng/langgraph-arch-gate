/**
 * SSE 客户端：EventSource 只支持 GET，且我们还要 POST 带 body，
 * 所以用 fetch + ReadableStream 手写解析。
 * 帧分隔是空行，字段是 event / data / id。
 */

export interface SseHandlers {
  onEvent: (event: string, data: Record<string, unknown>, seq: number) => void;
  onError: (err: unknown) => void;
}

let globalSeq = 0;
const seen = new Set<number>();

export async function postStream(
  path: string,
  body: unknown,
  handlers: SseHandlers,
  signal?: AbortSignal,
): Promise<void> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
      },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    handlers.onError(err);
    return;
  }

  if (!res.ok) {
    const text = await res.text().catch(() => "");
    handlers.onError(new Error(`HTTP ${res.status} ${text}`));
    return;
  }
  if (!res.body) {
    handlers.onError(new Error("响应流为空"));
    return;
  }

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
      if (frame.startsWith(":")) continue; // 心跳注释帧
      let event = "message";
      const dataLines: string[] = [];

      for (const line of frame.split("\n")) {
        if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:")) dataLines.push(line.slice(5).trim());
      }
      if (dataLines.length === 0) continue;

      let payload: Record<string, unknown>;
      try {
        payload = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
      } catch {
        continue;
      }

      globalSeq += 1;
      const seq = globalSeq;
      if (seen.has(seq)) continue; // 去重：同一序号不重复渲染
      seen.add(seq);
      if (seen.size > 5000) seen.clear();

      handlers.onEvent(event, payload, seq);
    }
  }
}
