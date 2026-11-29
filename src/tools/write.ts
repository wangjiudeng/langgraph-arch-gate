/**
 * 写工具：Agent 想"让 wiki 变聪明"，必须能改文档；但改文档必须分级。
 *
 * 三档权限，写在工具声明里，不靠模型自觉：
 * - read（已有四个工具）：直接执行；
 * - safe-write：只新建 `docs/notes/*.md` 草稿页，永不覆盖已有文件，自动执行但留痕；
 * - gated-write：改现有页面某小节，**不落盘**，只产出"写申请"（含 diff 与理由），等人放行。
 *
 * 这条线就是"自主"与"可控"的边界：能自己记笔记，不能自己改结论。
 */
import { readFile, writeFile, mkdir } from "node:fs/promises";
import { join } from "node:path";

export interface WriteRequest {
  id: string;
  kind: "write_doc";
  doc: string;
  section: string;
  content: string;
  reason: string;
  /** 给人看的 diff 预览（旧行/新行各截一段） */
  diff: string;
}

export interface ApplyResult {
  ok: boolean;
  doc: string;
  section: string;
  message: string;
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^\w\u4e00-\u9fff-]+/g, "-")
    .replace(/-+/g, "-")
    .slice(0, 40)
    .replace(/^-|-$/g, "") || "note";
}

/** 抽出某个 `## 小节` 的正文（不含标题行） */
export function sectionOf(raw: string, section: string): { found: boolean; body: string } {
  const lines = raw.split("\n");
  const idx = lines.findIndex((l) => /^##\s+/.test(l) && l.replace(/^##\s+/, "").trim() === section.trim());
  if (idx === -1) return { found: false, body: "" };
  const rest: string[] = [];
  for (let i = idx + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i] ?? "")) break;
    rest.push(lines[i] ?? "");
  }
  return { found: true, body: rest.join("\n").trim() };
}

/** 替换小节正文；小节不存在则追加到文末 */
export function replaceSection(raw: string, section: string, content: string): string {
  const lines = raw.split("\n");
  const idx = lines.findIndex((l) => /^##\s+/.test(l) && l.replace(/^##\s+/, "").trim() === section.trim());
  if (idx === -1) {
    return `${raw.replace(/\s+$/, "")}\n\n## ${section}\n\n${content.trim()}\n`;
  }
  let end = lines.length;
  for (let i = idx + 1; i < lines.length; i += 1) {
    if (/^##\s+/.test(lines[i] ?? "")) {
      end = i;
      break;
    }
  }
  const head = lines.slice(0, idx + 1);
  const tail = lines.slice(end);
  return [...head, "", content.trim(), "", ...tail].join("\n");
}

export interface WriteContext {
  root?: string;
  /** 审计留痕：谁在第几轮改了什么，拒绝也要记 */
  audit?: (entry: Record<string, unknown>) => Promise<void>;
}

/** safe-write：新建草稿页，永不覆盖 */
export async function appendNote(ctx: WriteContext, input: string): Promise<{ ok: boolean; output: string }> {
  const root = ctx.root ?? process.cwd();
  const dir = join(root, "docs", "notes");
  const body = input.trim();
  if (body.length < 12) return { ok: false, output: "内容太短（至少 12 字），不像一条结论" };
  await mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().slice(0, 10);
  let path = join(dir, `${stamp}-${slug(body.slice(0, 20))}.md`);
  const exists = await readFile(path, "utf8").catch(() => null);
  if (exists !== null) path = join(dir, `${stamp}-${slug(body.slice(0, 20))}-${Date.now() % 10000}.md`);
  await writeFile(path, `# ${stamp} 调研笔记\n\n${body}\n`, "utf8");
  await ctx.audit?.({ kind: "append_note", path, at: new Date().toISOString() });
  return { ok: true, output: `已写草稿：docs/notes/${path.split("/").pop()}` };
}

/** gated-write：只产出申请单，不写盘 */
export async function prepareWriteDoc(
  ctx: WriteContext,
  input: string,
): Promise<{ ok: boolean; output: string; request?: WriteRequest }> {
  const root = ctx.root ?? process.cwd();
  let parsed: { doc?: string; section?: string; content?: string; reason?: string };
  try {
    parsed = JSON.parse(input) as typeof parsed;
  } catch {
    return { ok: false, output: '参数必须是 JSON：{"doc":"x.md","section":"小节名","content":"新内容","reason":"为什么"}' };
  }
  const doc = String(parsed.doc ?? "").trim();
  const section = String(parsed.section ?? "").trim();
  const content = String(parsed.content ?? "").trim();
  const reason = String(parsed.reason ?? "").trim();

  if (!/^[\w.-]+\.md$/.test(doc)) return { ok: false, output: "doc 只能是 docs 下的 .md 文件名，例如 memory-v3.md" };
  if (!section) return { ok: false, output: "section 必填（要改的小节标题）" };
  if (content.length < 12) return { ok: false, output: "content 太短（至少 12 字）" };
  if (!reason) return { ok: false, output: "reason 必填（为什么改，放行的人靠这句话判断）" };

  const raw = await readFile(join(root, "docs", doc), "utf8").catch(() => null);
  if (raw === null) return { ok: false, output: `没有这一页：${doc}` };

  const old = sectionOf(raw, section);
  const brief = (t: string): string => (t.length <= 300 ? t : `${t.slice(0, 300)}…`);
  const diff = old.found
    ? `- 旧（${old.body.length} 字）：${brief(old.body.replace(/\s+/g, " "))}\n+ 新（${content.length} 字）：${brief(content.replace(/\s+/g, " "))}`
    : `+ 新增小节「${section}」（${content.length} 字）：${brief(content.replace(/\s+/g, " "))}`;

  const request: WriteRequest = {
    id: `w_${Date.now().toString(36)}${Math.floor(Math.random() * 1000).toString(36)}`,
    kind: "write_doc",
    doc,
    section,
    content,
    reason,
    diff,
  };
  return { ok: false, output: `等待人工放行：改《${doc}》「${section}」`, request };
}

/** 人点了放行之后才执行（由 server 调用） */
export async function applyWrite(ctx: WriteContext, req: WriteRequest): Promise<ApplyResult> {
  const root = ctx.root ?? process.cwd();
  const path = join(root, "docs", req.doc);
  const raw = await readFile(path, "utf8").catch(() => null);
  if (raw === null) return { ok: false, doc: req.doc, section: req.section, message: `没有这一页：${req.doc}` };
  const next = replaceSection(raw, req.section, req.content);
  await writeFile(path, next, "utf8");
  await ctx.audit?.({ kind: "apply_write", doc: req.doc, section: req.section, reason: req.reason, at: new Date().toISOString() });
  return { ok: true, doc: req.doc, section: req.section, message: `已写入《${req.doc}》「${req.section}」` };
}
