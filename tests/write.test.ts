import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { applyWrite, appendNote, prepareWriteDoc, replaceSection, sectionOf } from "../src/tools/write";
import { buildInvestigate } from "../src/graph/react/subgraph";
import { createTools } from "../src/tools";
import type { Decider } from "../src/graph/react/decider";

function repo(): string {
  const root = mkdtempSync(join(tmpdir(), "gate-write-"));
  mkdirSync(join(root, "docs"), { recursive: true });
  writeFileSync(
    join(root, "docs", "memory-v3.md"),
    "# 记忆\n\n## 1. 三层\n旧的三层说法。\n\n## 2. 预算\n预算 5734。\n",
    "utf8",
  );
  return root;
}

test("sectionOf / replaceSection：按小节定位并替换，不动其它节", () => {
  const raw = "# 标题\n\n## 甲\n甲内容\n\n## 乙\n乙内容\n";
  assert.deepEqual(sectionOf(raw, "甲"), { found: true, body: "甲内容" });
  const next = replaceSection(raw, "甲", "甲方改过了");
  assert.ok(next.includes("## 甲\n\n甲方改过了"));
  assert.ok(next.includes("乙内容"), "乙节不能被动到");
  const added = replaceSection(raw, "丙", "新内容");
  assert.ok(added.includes("## 丙\n\n新内容"), "不存在的小节追加到文末");
});

test("write_doc：只产出申请单，文件一个字都不改", async () => {
  const root = repo();
  const before = readFileSync(join(root, "docs", "memory-v3.md"), "utf8");
  const r = await prepareWriteDoc(
    { root },
    JSON.stringify({ doc: "memory-v3.md", section: "2. 预算", content: "预算改为 8192×0.7=5734，且按水位压缩。", reason: "口径更新" }),
  );
  assert.equal(r.ok, false, "gated 工具本身不执行，返回申请");
  assert.ok(r.request);
  assert.equal(r.request!.doc, "memory-v3.md");
  assert.match(r.request!.diff, /旧（/);
  assert.equal(readFileSync(join(root, "docs", "memory-v3.md"), "utf8"), before, "没放行就不许落盘");
});

test("applyWrite：人放行后才真写，且只写那一节", async () => {
  const root = repo();
  const req = (await prepareWriteDoc(
    { root },
    JSON.stringify({ doc: "memory-v3.md", section: "2. 预算", content: "预算改为 5734，超水位先砍检索。", reason: "口径更新" }),
  )).request!;
  const res = await applyWrite({ root }, req);
  assert.equal(res.ok, true);
  const after = readFileSync(join(root, "docs", "memory-v3.md"), "utf8");
  assert.ok(after.includes("超水位先砍检索"));
  assert.ok(after.includes("旧的三层说法"), "别的节还在");
});

test("写工具三道校验：非 docs 页、小节缺失、理由为空一律拒绝", async () => {
  const root = repo();
  const base = { doc: "memory-v3.md", section: "1. 三层", content: "足够长的一段新内容，用来测试拒绝逻辑。", reason: "x" };
  assert.equal((await prepareWriteDoc({ root }, JSON.stringify({ ...base, doc: "../secrets.md" }))).request, undefined);
  assert.equal((await prepareWriteDoc({ root }, JSON.stringify({ ...base, doc: "nope.md" }))).request, undefined);
  assert.equal((await prepareWriteDoc({ root }, JSON.stringify({ ...base, reason: "" }))).request, undefined);
});

test("append_note：只新建草稿页，同名不覆盖", async () => {
  const root = repo();
  const r1 = await appendNote({ root }, "第一条结论：闸门必须先落盘再执行，否则回滚没有依据。");
  assert.equal(r1.ok, true);
  const p1 = r1.output.replace("已写草稿：docs/notes/", "");
  const body1 = readFileSync(join(root, "docs", "notes", p1), "utf8");
  assert.ok(body1.includes("第一条结论"));

  const r2 = await appendNote({ root }, "第一条结论：闸门必须先落盘再执行，否则回滚没有依据。");
  assert.notEqual(r2.output, r1.output, "重名要换文件名，不许覆盖");
});

test("子图：gated 写工具只收集申请，不进 findings 也不落盘", async () => {
  const root = repo();
  const tools = createTools({ root });
  const decider: Decider = {
    name: "want-write",
    async decide(ctx) {
      if (ctx.steps.length === 0) {
        return {
          kind: "tool",
          tool: "write_doc",
          input: JSON.stringify({ doc: "memory-v3.md", section: "1. 三层", content: "新的三层口径：事件层/知识层/决策层。", reason: "口径修正" }),
          thought: "文档过时，提申请",
        };
      }
      return { kind: "done", summary: "等放行" };
    },
  };
  const graph = buildInvestigate({ tools, decider, maxSteps: 4 });
  const out = await graph.invoke({ requirement: "修正记忆文档" });

  assert.equal(out.pendingWrites.length, 1);
  assert.equal(out.pendingWrites[0]!.doc, "memory-v3.md");
  assert.equal(out.pendingWrites[0]!.kind, "write_doc");
  const after = readFileSync(join(root, "docs", "memory-v3.md"), "utf8");
  assert.ok(!after.includes("事件层/知识层/决策层"), "子图自己不许落盘");
});
