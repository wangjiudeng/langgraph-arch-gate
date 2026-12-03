/**
 * 独立入口：给别人的仓库跑规则，不依赖本项目目录。
 * 用法：
 *   node arch-gate.mjs --root . --config arch-gate.json
 *   node arch-gate.mjs --root . --json > violations.json
 * 退出码：有 high 违规 → 1，否则 0。
 */
import { readFileSync } from "node:fs";
import { resolve, isAbsolute } from "node:path";
import { buildArchModel } from "../arch/model";
import { checkArchitecture, summarize, RULES } from "../rules";
import { parseConfig, ConfigError, type ArchConfig } from "../rules/config";

interface Args {
  root: string;
  config?: string;
  json: boolean;
  help: boolean;
}

function parseArgs(argv: string[]): Args {
  const out: Args = { root: process.cwd(), json: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--json") out.json = true;
    else if (a === "-h" || a === "--help") out.help = true;
    else if (a === "--root") out.root = argv[++i] ?? out.root;
    else if (a === "--config") out.config = argv[++i];
    else if (a.startsWith("--root=")) out.root = a.slice(7);
    else if (a.startsWith("--config=")) out.config = a.slice(9);
    else if (!a.startsWith("-")) out.root = a;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));

if (args.help) {
  console.log(`架构闸门 · 规则自检
用法：arch-gate [目录] [--config 配置文件] [--json]

  --root <目录>     要检查的仓库，默认当前目录
  --config <文件>   分层配置，形如 { "layers": { "web": ["service"], "service": ["domain"] } }
  --json            输出机器可读结果，便于进 CI
退出码：有 high 违规返回 1，否则返回 0。`);
  process.exit(0);
}

const root = isAbsolute(args.root) ? args.root : resolve(process.cwd(), args.root);

let config: ArchConfig | undefined;
if (args.config) {
  const file = isAbsolute(args.config) ? args.config : resolve(process.cwd(), args.config);
  try {
    config = parseConfig(JSON.parse(readFileSync(file, "utf8")));
  } catch (err) {
    const msg = err instanceof ConfigError || err instanceof SyntaxError ? `配置有问题：${err.message}` : String(err);
    console.error(msg);
    process.exit(2);
  }
}

const model = buildArchModel(root);
const violations = checkArchitecture({ model, config });
const s = summarize(violations);

if (args.json) {
  console.log(JSON.stringify({ root, rules: RULES.map((r) => r.id), summary: s, violations }, null, 2));
  process.exit(s.high > 0 ? 1 : 0);
}

const layers = new Map<string, number>();
for (const f of model.files) layers.set(f.layer, (layers.get(f.layer) ?? 0) + 1);

console.log(`\n仓库：${root}`);
console.log(`配置：${config ? "外部（" + Object.keys(config.layers).join(" / ") + "）" : "内置层表"}`);
console.log(`文件 ${model.files.length} 个｜依赖边 ${model.edges.length} 条｜外部包 ${model.externals.length} 个`);
console.log(`规则 ${RULES.length} 条｜违规 ${s.total} 条（high ${s.high} / medium ${s.medium}）`);

if (s.total === 0) {
  console.log("\n✓ 没有越界。\n");
} else {
  console.log("\n违规明细：");
  for (const v of violations.slice(0, 40)) {
    console.log(`\n[${v.severity}] ${v.ruleId}  ${v.file}`);
    console.log(`  证据：${v.evidence}`);
    console.log(`  建议：${v.hint}`);
  }
  if (violations.length > 40) console.log(`\n…还有 ${violations.length - 40} 条未展开`);
  console.log("");
}

process.exit(s.high > 0 ? 1 : 0);
