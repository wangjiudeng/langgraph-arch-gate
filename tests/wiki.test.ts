import assert from "node:assert/strict";
import { test } from "node:test";
import { RagIndex } from "../src/rag/index";
import { classifyRagMode } from "../src/rag/route";
import { contentHash, outlineOf, type WikiManifest } from "../src/rag/wiki";

const A = {
  doc: "a.md",
  raw: "## 一、口径\n记忆的预算按 8192 × 安全系数折算，水位 60/75/85 三档。\n\n## 二、边界\n不做多租户，不做鉴权。",
};
const B = {
  doc: "b.md",
  raw: "## 连接池\n端口 3001 起服务，超时 800ms 返回 504，详见 config.yml。",
};

test("contentHash 稳定、outline 只取二级标题", () => {
  assert.equal(contentHash("abc"), contentHash("abc"));
  assert.notEqual(contentHash("abc"), contentHash("abd"));
  assert.deepEqual(outlineOf(A.raw), ["一、口径", "二、边界"]);
});

test("封存过且内容没变 → fresh；内容变了 → stale", () => {
  const idx = new RagIndex();
  const manifest: WikiManifest = { "a.md": { hash: contentHash(A.raw), sealedAt: "2026-11-29" } };
  idx.loadTexts([A], { manifest });
  const page = idx.pageList().find((p) => p.doc === "a.md")!;
  assert.equal(page.stale, false);

  const idx2 = new RagIndex();
  idx2.loadTexts([A], { manifest: { "a.md": { hash: "000000000000", sealedAt: "2026-11-29" } } });
  assert.equal(idx2.pageList().find((p) => p.doc === "a.md")!.stale, true);
});

test("没封存过的页不算过期（clone 下来不应全红）", () => {
  const idx = new RagIndex();
  idx.loadTexts([A]);
  const page = idx.pageList().find((p) => p.doc === "a.md")!;
  assert.equal(page.stale, false);
  assert.equal(page.sealedAt, null);
});

test("stale 页轻降权 0.9，不排除——过期不等于错", () => {
  const raw = "## 记忆预算\n记忆预算按 5734 折算，水位分三档，超了先砍检索。";
  const manifest: WikiManifest = { "old.md": { hash: "deadbeefdead", sealedAt: "2026-10-01" } };
  const idx = new RagIndex();
  idx.loadTexts(
    [
      { doc: "old.md", raw },
      { doc: "new.md", raw },
    ],
    { manifest },
  );
  const hits = idx.search("记忆预算 水位 折算", { topK: 5 });
  const oldHit = hits.find((h) => h.doc === "old.md")!;
  const newHit = hits.find((h) => h.doc === "new.md")!;
  assert.equal(oldHit.stale, true);
  assert.equal(newHit.stale, false);
  // 同内容同信号，过期那页的分数应当正好是新页的 0.9 倍（四舍五入内）
  assert.ok(Math.abs(oldHit.score / newHit.score - 0.9) < 0.02, `比值 ${oldHit.score / newHit.score}`);
  assert.ok(hits.some((h) => h.doc === "old.md"), "被标过期也不能被踢出结果");
});

test("意图分流：口径类整页、标识符类走块、两者都有走混合", () => {
  assert.equal(classifyRagMode("记忆为什么分三层，取舍是什么").mode, "page");
  assert.equal(classifyRagMode("端口 3001 报错 ECONNREFUSED 日志在哪").mode, "chunk");
  assert.equal(classifyRagMode("MemorySaver 跨进程为什么会丢").mode, "both");
  assert.equal(classifyRagMode("今天天气不错").mode, "both");
  // 纯大写缩写是主题词，不是标识符：问 RAG 的取舍该读整页
  assert.equal(classifyRagMode("RAG 的优缺点和取舍").mode, "page");
});

test("整页读：返回页面原文、大纲和最相关一节", () => {
  const idx = new RagIndex();
  idx.loadTexts([A, B]);
  const pages = idx.searchPages("记忆预算怎么定、边界是什么", 1);
  assert.equal(pages.length, 1);
  assert.equal(pages[0]!.doc, "a.md");
  assert.deepEqual(pages[0]!.outline, ["一、口径", "二、边界"]);
  assert.ok(pages[0]!.text.includes("8192"), "整页要带原文，不是只有 400 字切片");
  assert.equal(pages[0]!.section?.doc, "a.md");
});

test("块检索不会把整页原文塞进来（两种粒度别混）", () => {
  const idx = new RagIndex();
  idx.loadTexts([A, B]);
  const hits = idx.search("端口 3001 超时 504", { topK: 2 });
  assert.equal(hits[0]?.doc, "b.md");
  assert.ok(!hits[0]!.text.includes("## 二、边界"), "块里不该有整页结构");
});
