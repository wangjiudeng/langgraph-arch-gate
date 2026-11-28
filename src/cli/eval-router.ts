/**
 * 路由评估：读标注集，算准确率与混淆情况。
 * npm run eval:router
 */
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { MockProvider } from "../llm/mock";
import { routeMessage, type RouteLabel } from "../routing/router";

interface Case {
  input: string;
  expect: RouteLabel;
}

const here = dirname(fileURLToPath(import.meta.url));

export async function evaluate(dir = join(here, "../../eval")): Promise<{
  total: number;
  correct: number;
  accuracy: number;
  misses: Array<{ input: string; expect: string; got: string }>;
}> {
  const raw = await readFile(join(dir, "routing.cases.json"), "utf8");
  const cases = JSON.parse(raw) as Case[];
  const provider = new MockProvider({ chunkDelayMs: 0 });
  const misses: Array<{ input: string; expect: string; got: string }> = [];
  let correct = 0;

  for (const c of cases) {
    const d = await routeMessage(c.input, provider);
    if (d.label === c.expect) correct += 1;
    else misses.push({ input: c.input, expect: c.expect, got: d.label });
  }

  return {
    total: cases.length,
    correct,
    accuracy: cases.length ? correct / cases.length : 0,
    misses,
  };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  evaluate()
    .then((r) => {
      console.log(`路由评估：${r.correct}/${r.total} 命中，准确率 ${(r.accuracy * 100).toFixed(1)}%`);
      for (const m of r.misses) console.log(`  错判：${m.input} → 期望 ${m.expect}，实际 ${m.got}`);
      if (r.accuracy < 0.85) process.exitCode = 1;
    })
    .catch((e) => {
      console.error(e);
      process.exitCode = 1;
    });
}
