/**
 * 启动入口：npm run dev:server
 */
import { buildServer } from "./app";

const port = Number(process.env.PORT ?? 3001);
const host = process.env.HOST ?? "0.0.0.0";

buildServer()
  .listen({ port, host })
  .then(() => {
    console.log(`[server] http://localhost:${port}`);
    console.log(`[server] 健康检查 GET /api/health`);
  })
  .catch((err) => {
    console.error("[server] 启动失败", err);
    process.exit(1);
  });
