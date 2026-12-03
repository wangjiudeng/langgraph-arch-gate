/**
 * 架构自检 CLI：拿规则跑一遍当前仓库，出违规清单。
 * 用法：npm run arch:check
 */
import { buildArchModel } from "../src/arch/model";
import { checkArchitecture, summarize, RULES } from "../src/rules";

const root = process.argv[2] ?? process.cwd();
const model = buildArchModel(root);
const violations = checkArchitecture({ model });
const s = summarize(violations);

const layers = new Map<string, number>();
for (const f of model.files) layers.set(f.layer, (layers.get(f.layer) ?? 0) + 1);

console.log(`\n仓库：${root}`);
console.log(`文件 ${model.files.length} 个｜依赖边 ${model.edges.length} 条｜外部包 ${model.externals.length} 个`);
console.log(`分层：${Array.from(layers.entries()).sort((a, b) => b[1] - a[1]).map(([k, v]) => `${k}(${v})`).join(" ")}`);
console.log(`规则 ${RULES.length} 条｜违规 ${s.total} 条（high ${s.high} / medium ${s.medium}）`);

if (s.total === 0) {
  console.log("\n✓ 没有越界。架构规则保持住了。\n");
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
