/**
 * 架构模型层：把仓库摊平成「文件 → 所属层 + 依赖边」。
 * 只做事实抽取，不做判断——判断在 rules 层，这样规则可单测、可替换。
 */
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";

export type Layer =
  | "domain" | "infra" | "llm" | "memory" | "rag" | "routing"
  | "tools" | "graph" | "obs" | "cli" | "config" | "root" | "arch" | "rules" | "test" | "other";

const LAYER_DIRS: Record<string, Layer> = {
  domain: "domain", infra: "infra", llm: "llm", memory: "memory", rag: "rag",
  routing: "routing", tools: "tools", graph: "graph", obs: "obs", cli: "cli", config: "config",
  arch: "arch", rules: "rules",
};

export interface ArchFile {
  path: string;
  layer: Layer;
}

export interface ArchEdge {
  from: string;
  to: string;
  specifier: string;
  external: boolean;
}

export interface ArchModel {
  root: string;
  files: ArchFile[];
  edges: ArchEdge[];
  /** 用到的外部包（去重后的包名，不含相对路径和 node 内置） */
  externals: string[];
}

const SKIP_DIRS = new Set(["node_modules", ".git", "dist", "coverage", ".next"]);
const SOURCE_EXT = /\.(ts|tsx|mts|js|mjs)$/;

function layerOf(rel: string): Layer {
  if (rel.startsWith("tests/")) return "test";
  if (rel === "src/index.ts") return "root";
  const m = rel.match(/^src\/([^/]+)\//);
  if (m) return LAYER_DIRS[m[1]] ?? "other";
  if (rel.startsWith("scripts/") || rel.startsWith("server/")) return "cli";
  return "other";
}

/** 去注释：注释里出现的 import 不是依赖，不剥掉会误报（自检时踩过） */
function stripComments(code: string): string {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/[^\n]*$/gm, "").replace(/\s\/\/[^\n]*$/gm, "");
}

/** 抽 import：静态扫描，不引 parser，保证零依赖也能跑 */
function readSpecifiers(raw: string): string[] {
  const specs: string[] = [];
  const code = stripComments(raw);
  for (const m of code.matchAll(/from\s+["']([^"']+)["']/g)) specs.push(m[1]);
  for (const m of code.matchAll(/import\s+["']([^"']+)["']/g)) specs.push(m[1]);
  for (const m of code.matchAll(/require\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.push(m[1]);
  return specs;
}

function packageName(spec: string): string {
  if (spec.startsWith("@")) return spec.split("/").slice(0, 2).join("/");
  return spec.split("/")[0];
}

const NODE_BUILTIN = new Set([
  "fs", "path", "os", "url", "util", "crypto", "http", "https", "stream",
  "events", "child_process", "assert", "zlib", "buffer", "net", "tty",
]);

function isBuiltin(spec: string): boolean {
  if (spec.startsWith("node:")) return true;
  return NODE_BUILTIN.has(spec.split("/")[0]);
}

export function buildArchModel(root: string, maxFiles = 5000): ArchModel {
  const files: ArchFile[] = [];

  const walk = (dir: string) => {
    if (files.length >= maxFiles) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (SKIP_DIRS.has(name)) continue;
      const full = join(dir, name);
      let st;
      try {
        st = statSync(full);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(full);
      else if (SOURCE_EXT.test(name)) {
        const rel = relative(root, full).split("\\").join("/");
        files.push({ path: rel, layer: layerOf(rel) });
      }
    }
  };

  walk(root);

  const byPath = new Map<string, ArchFile>();
  for (const f of files) byPath.set(f.path, f);

  const edges: ArchEdge[] = [];
  const externals = new Set<string>();

  for (const file of files) {
    let code = "";
    try {
      code = readFileSync(join(root, file.path), "utf8");
    } catch {
      continue;
    }
    for (const spec of readSpecifiers(code)) {
      if (!spec.startsWith(".")) {
        if (isBuiltin(spec)) continue;
        externals.add(packageName(spec));
        edges.push({ from: file.path, to: `(external) ${packageName(spec)}`, specifier: spec, external: true });
        continue;
      }
      // 相对路径 → 仓库内文件，按 TS 常见后缀逐个试
      const base = resolve(root, dirname(file.path), spec);
      const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, join(base, "index.ts")];
      let hit = candidates.find((c) => existsSync(c));
      if (!hit) continue;
      // 命中的是目录（import "../tools"）时，按 index.ts 归一，否则层会判成 other
      try {
        if (statSync(hit).isDirectory()) {
          const idx = join(hit, "index.ts");
          if (!existsSync(idx)) continue;
          hit = idx;
        }
      } catch {
        continue;
      }
      const relTo = relative(root, hit).split("\\").join("/");
      if (!byPath.has(relTo)) byPath.set(relTo, { path: relTo, layer: layerOf(relTo) });
      edges.push({ from: file.path, to: relTo, specifier: spec, external: false });
    }
  }

  return { root, files: Array.from(byPath.values()), edges, externals: Array.from(externals).sort() };
}
