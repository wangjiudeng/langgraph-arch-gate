/**
 * 报告脚本：把最近一次审计记录渲染成可交付的 Markdown。
 * 用法：
 *   npm run report            # 最近一次
 *   npm run report -- <file>  # 指定某份审计 json
 */
import { readFileSync, writeFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { renderReviewReport } from "../src/domain/report";
import type { ReviewRecord } from "../src/domain/types";

const dir = resolve(process.cwd(), "docs", "reviews");
const arg = process.argv[2];

function latestJson(): string | null {
  if (!existsSync(dir)) return null;
  const files = readdirSync(dir).filter((f) => f.endsWith(".json"));
  if (files.length === 0) return null;
  files.sort((a, b) => statSync(join(dir, b)).mtimeMs - statSync(join(dir, a)).mtimeMs);
  return join(dir, files[0]);
}

const target = arg ? resolve(arg) : latestJson();
if (!target || !existsSync(target)) {
  console.error("没有审计记录。先跑一次评审：npm run demo");
  process.exit(1);
}

const record = JSON.parse(readFileSync(target, "utf8")) as ReviewRecord;
const md = renderReviewReport(record);
const out = target.replace(/\.json$/, ".md");
writeFileSync(out, md, "utf8");

console.log(md);
console.log(`\n→ 报告已写入 ${out}`);
