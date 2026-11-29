/**
 * wiki:seal —— 人审完 docs/ 页面后跑一次，把当前内容 hash 记为"已确认"。
 *
 * 用法：
 *   npm run wiki:seal
 *
 * 不跑也能用：没有清单时所有页都当 fresh；跑过一次之后，谁改了页面没重封，
 * 检索就会给它打 stale 标记（轻降权 0.9 + 回答里提示"可能过期"）。
 */
import { join } from "node:path";
import { MANIFEST_NAME, sealDir } from "../src/rag/wiki";

const dir = join(process.cwd(), "docs");
const manifest = await sealDir(dir, join(dir, MANIFEST_NAME));
const pages = Object.entries(manifest);
console.log(`已封存 ${pages.length} 页 → docs/${MANIFEST_NAME}`);
for (const [doc, seal] of pages) console.log(`  ${doc}  ${seal.hash}`);
