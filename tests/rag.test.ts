import test from "node:test";
import assert from "node:assert/strict";
import { RagIndex, exactTerms, isStrongTerm, RELEVANT_COVERAGE } from "../src/rag/index";

const DOCS = [
  {
    doc: "arch.md",
    raw: [
      "# 架构说明",
      "",
      "## 闸门怎么停",
      "图在 gate 节点中断，状态由 Checkpointer 存档，恢复时用 thread_id 加 Command(resume)。",
      "",
      "## 已知边界",
      "MemorySaver 是内存存档，进程退出就没了，跨进程要换 Sqlite 或 Postgres。",
    ].join("\n"),
  },
  {
    doc: "mem.md",
    raw: [
      "# 记忆设计",
      "",
      "## 压缩触发",
      "压缩看 token 水位：60% 排后台摘要，75% 同步压，85% 强制压。",
    ].join("\n"),
  },
];

function build(): RagIndex {
  const idx = new RagIndex();
  idx.loadTexts(DOCS);
  return idx;
}

test("中文问题能命中对应章节", () => {
  const idx = build();
  const hits = idx.search("闸门是怎么停下来的", { topK: 2 });
  assert.ok(hits.length > 0);
  assert.equal(hits[0]?.heading, "闸门怎么停");
  assert.equal(hits[0]?.relevant, true);
});

test("精确标识符优先命中到讲它的那一节", () => {
  const idx = build();
  const hits = idx.search("MemorySaver 能不能跨进程", { topK: 2 });
  assert.equal(hits[0]?.heading, "已知边界");
  assert.equal(hits[0]?.signals.strongRate, 1);
  assert.ok(hits[0]!.score > 0.5, `强命中应当明显高于弱匹配，实际 ${hits[0]?.score}`);
});

test("闲聊不注入：完全不沾边就返回空", () => {
  const idx = build();
  assert.equal(idx.search("今天天气不错").length, 0);
});

test("常见技术词不算强标识符，不因此把文档捞出来", () => {
  const idx = build();
  assert.equal(isStrongTerm("React"), false);
  assert.equal(isStrongTerm("MemorySaver"), true);
  assert.equal(isStrongTerm("0.7"), true);
  const hits = idx.search("帮我写个 React 组件", { topK: 3 });
  assert.equal(hits[0]?.relevant ?? false, false);
});

test("coverage 过线才算可注入", () => {
  const idx = build();
  const hits = idx.search("token 水位什么时候触发压缩", { topK: 3 });
  assert.ok(hits[0]!.signals.coverage >= RELEVANT_COVERAGE);
  assert.equal(hits[0]?.relevant, true);
});

test("topK 生效、空 query 返回空", () => {
  const idx = build();
  assert.ok(idx.search("记忆", { topK: 1 }).length <= 1);
  assert.equal(idx.search("   ").length, 0);
});

test("exactTerms 会摘引号短语和英文标识符", () => {
  assert.deepEqual(exactTerms('"渐进式披露" 和 MemorySaver'), ["渐进式披露", "MemorySaver"]);
});

test("页面优先：同页的块聚在一起，页面最高分决定位次", () => {
  const idx = new RagIndex();
  idx.loadTexts([
    {
      doc: "a.md",
      raw: "## 甲\n闸门中断后靠 Checkpointer 恢复，主题是恢复。\n\n## 乙\n闸门中断主题也提到恢复与状态，仍是恢复相关。",
    },
    {
      doc: "b.md",
      raw: "## 丙\nMemorySaver 跨进程无效，必须换 SqliteSaver，这是唯一结论。",
    },
  ]);
  const hits = idx.search("MemorySaver 跨进程 恢复", { topK: 3 });
  assert.equal(hits[0]?.doc, "b.md", "强命中页应当排第一");
  const samePage = hits.filter((h) => h.doc === hits[0]?.doc);
  assert.ok(samePage.every((h) => h.pageRank === hits[0]?.pageRank), "同页块共享页面排名");
});

test("结构先行：index.md 只当目录，不参与检索打分", () => {
  const idx = new RagIndex();
  idx.loadTexts([
    { doc: "index.md", raw: "# 目录\n- 闸门：见 a.md\n- 记忆：见 b.md\n- 检索：见 c.md" },
    { doc: "a.md", raw: "## 闸门\n图在 gate 中断，靠 Checkpointer 存档。" },
  ]);
  const st = idx.structure();
  assert.deepEqual(st.docs, ["a.md"], "导航页不出现在检索文档列表里");
  assert.ok(st.nav.includes("闸门"), "目录原文可读");
  const hits = idx.search("目录 闸门 记忆", { topK: 3 });
  assert.ok(hits.every((h) => h.doc !== "index.md"), "导航页不许被当证据捞出来");
});
