/**
 * SSE 写入器：只管把事件写出去，不管业务。
 * 必须关掉代理缓冲，否则流式会变成「憋一大坨」。
 */
import type { FastifyReply } from "fastify";
import { ServerResponse } from "node:http";

export interface SseSink {
  send(event: string, data: unknown): void;
  close(): void;
  readonly closed: boolean;
}

const HEARTBEAT_MS = 20_000;

export function startSse(reply: FastifyReply): SseSink {
  const raw: ServerResponse = reply.raw;
  reply.hijack();

  raw.writeHead(200, {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "x-accel-buffering": "no",
    "access-control-allow-origin": "*",
  });
  raw.write(": open\n\n");

  let closed = false;
  const timer = setInterval(() => {
    if (closed) return;
    raw.write(": ping\n\n");
  }, HEARTBEAT_MS);

  return {
    get closed() {
      return closed;
    },
    send(event: string, data: unknown) {
      if (closed) return;
      raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close() {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      raw.end();
    },
  };
}
