/**
 * 只读工具集：ReAct 循环的手脚。
 *
 * 三条硬约束，写在代码里而不是文档里：
 * 1. 只读——没有写文件、没有执行命令，Agent 想改东西必须过闸门；
 * 2. 沙箱——路径必须落在仓库内且不在禁止目录，`../` 和绝对路径直接拒；
 * 3. 有界——单次输出截断，避免一次 read_file 把上下文撑爆。
 */
import { readdir, readFile, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { appendNote, prepareWriteDoc, type WriteRequest } from "./write";

/** 允许读的顶层目录：代码与文档，不含 .git / .data / 环境变量文件 */
const ALLOWED_ROOTS = ["src", "server", "tests", "docs", "web/src", "package.json", "README.md", "tsconfig.json"];
const PARTS_LIMIT = 2000;
const OUT_LIMIT = 1600;

export interface ToolResult {
  ok: boolean;
  output: string;
  /** gated-write 工具只产出申请单，不落盘 */
  request?: WriteRequest;
}

/** 三档权限：读直接跑、写草稿自动跑、改现有页必须人放行 */
export type ToolRisk = "read" | "safe-write" | "gated-write";

export interface Tool {
  name: string;
  description: string;
  risk?: ToolRisk;
  run(input: string): Promise<ToolResult>;
}

function insideRepo(root: string, p: string): string | null {
  if (!p || isAbsolute(p) || p.includes("\0")) return null;
  const abs = resolve(root, p);
  const rel = relative(root, abs);
  if (rel.startsWith("..") || rel.includes(`..${sep}`)) return null;
  return abs;
}

function allowed(root: string, abs: string): boolean {
  const rel = relative(root, abs).split(sep).join("/");
  return ALLOWED_ROOTS.some((a) => rel === a || rel.startsWith(`${a}/`));
}

function clip(text: string, limit = OUT_LIMIT): string {
  return text.length <= limit ? text : `${text.slice(0, limit)}\n…（截断，原 ${text.length} 字）`;
}

export interface ToolContext {
  root?: string;
  /** 写操作留痕（谁改了哪页、理由、时间） */
  audit?: (entry: Record<string, unknown>) => Promise<void>;
  /** 文档检索：由 server 注入，复用 RagIndex，避免工具层再建一份索引 */
  searchDocs?: (q: string, topK: number) => Array<{ doc: string; heading: string; text: string; score: number }>;
}

export function createTools(ctx: ToolContext = {}): Tool[] {
  const root = ctx.root ?? process.cwd();

  const listFiles: Tool = {
    name: "list_files",
    description: "列出仓库内可读目录的文件（只读）",
    async run(input) {
      const target = input.trim() || "src";
      const abs = insideRepo(root, target);
      if (!abs || !allowed(root, abs)) return { ok: false, output: `拒绝：${target} 不在可读白名单` };
      const st = await stat(abs).catch(() => null);
      if (!st) return { ok: false, output: `不存在：${target}` };
      if (st.isFile()) return { ok: true, output: target };
      const files = (await readdir(abs, { withFileTypes: true }))
        .filter((d) => d.isFile() || d.isDirectory())
        .map((d) => `${d.isDirectory() ? "d " : "- "}${d.name}`)
        .sort()
        .slice(0, PARTS_LIMIT);
      return { ok: true, output: clip(files.join("\n")) };
    },
  };

  const readRepoFile: Tool = {
    name: "read_file",
    description: "读仓库内某个文件（只读，禁止 .. 与仓库外路径）",
    async run(input) {
      const target = input.trim();
      const abs = insideRepo(root, target);
      if (!abs || !allowed(root, abs)) return { ok: false, output: `拒绝：${target} 不在可读白名单` };
      const raw = await readFile(abs, "utf8").catch(() => null);
      if (raw === null) return { ok: false, output: `读不到：${target}` };
      return { ok: true, output: clip(raw) };
    },
  };

  const searchCode: Tool = {
    name: "search_code",
    description: "在 src/server/tests 里按关键字（或正则）搜，返回 命中文件:行",
    async run(input) {
      const needle = input.trim();
      if (needle.length < 2) return { ok: false, output: "关键字太短（至少 2 字）" };
      const dirs = ["src", "server", "tests"];
      const hits: string[] = [];
      const pattern = needle.startsWith("/") && needle.lastIndexOf("/") > 0 ? new RegExp(needle.slice(1, needle.lastIndexOf("/")), "i") : null;

      const walk = async (dir: string): Promise<void> => {
        const st = await stat(dir).catch(() => null);
        if (!st) return;
        if (st.isFile()) {
          if (!/\.(ts|mts|json|md)$/.test(dir)) return;
          const lines = (await readFile(dir, "utf8").catch(() => "")).split("\n");
          for (let i = 0; i < lines.length; i += 1) {
            const line = lines[i] ?? "";
            const hit = pattern ? pattern.test(line) : line.toLowerCase().includes(needle.toLowerCase());
            if (hit) hits.push(`${relative(root, dir)}:${i + 1}: ${line.trim().slice(0, 120)}`);
            if (hits.length >= 30) return;
          }
          return;
        }
        for (const d of await readdir(dir)) await walk(join(dir, d));
      };

      for (const d of dirs) await walk(join(root, d));
      return { ok: true, output: hits.length > 0 ? clip(hits.join("\n")) : `没有命中：${needle}` };
    },
  };

  const searchDocs: Tool = {
    name: "search_docs",
    description: "在项目知识库里检索（精确 + BM25 混合，返回页与节）",
    async run(input) {
      if (!ctx.searchDocs) return { ok: false, output: "文档检索未装配" };
      const hits = ctx.searchDocs(input.trim(), 3);
      if (hits.length === 0) return { ok: true, output: `知识库没查到：${input}` };
      return {
        ok: true,
        output: clip(hits.map((h) => `《${h.doc}》${h.heading}（${h.score}）：${h.text.replace(/\s+/g, " ").slice(0, 200)}`).join("\n")),
      };
    },
  };

  const readDocPage: Tool = {
    name: "read_page",
    description: "读知识库里的一整页（输入页文件名，如 memory-v3.md）",
    async run(input) {
      const name = input.trim();
      if (!/^[\w.-]+\.md$/.test(name)) return { ok: false, output: "只要页文件名，例如 reading: memory-v3.md" };
      const abs = insideRepo(root, join("docs", name));
      if (!abs || !allowed(root, abs)) return { ok: false, output: `拒绝：${name}` };
      const raw = await readFile(abs, "utf8").catch(() => null);
      if (raw === null) return { ok: false, output: `没有这一页：${name}` };
      return { ok: true, output: clip(raw) };
    },
  };

  // —— 写：草稿自动落，改现有页只出申请 ——
  const appendNoteTool: Tool = {
    name: "append_note",
    description: "把新结论写成 docs/notes 草稿页（新建，不覆盖任何现有文件）",
    risk: "safe-write",
    async run(input) {
      const r = await appendNote({ root, audit: ctx.audit }, input);
      return { ok: r.ok, output: r.output };
    },
  };

  const writeDocTool: Tool = {
    name: "write_doc",
    description:
      '申请修改现有 wiki 页的某个小节，参数 JSON：{"doc":"x.md","section":"小节名","content":"新内容","reason":"为什么"}。不会立刻生效，要人放行',
    risk: "gated-write",
    async run(input) {
      const r = await prepareWriteDoc({ root, audit: ctx.audit }, input);
      return { ok: r.ok, output: r.output, request: r.request };
    },
  };

  return [listFiles, readRepoFile, searchCode, searchDocs, readDocPage, appendNoteTool, writeDocTool];
}
