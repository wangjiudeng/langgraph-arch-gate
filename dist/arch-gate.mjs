#!/usr/bin/env node

// src/cli/arch-gate.ts
import { readFileSync as readFileSync2 } from "node:fs";
import { resolve as resolve2, isAbsolute } from "node:path";

// src/arch/model.ts
import { readFileSync, readdirSync, statSync, existsSync } from "node:fs";
import { join, relative, resolve, dirname } from "node:path";
var LAYER_DIRS = {
  domain: "domain",
  infra: "infra",
  llm: "llm",
  memory: "memory",
  rag: "rag",
  routing: "routing",
  tools: "tools",
  graph: "graph",
  obs: "obs",
  cli: "cli",
  config: "config",
  arch: "arch",
  rules: "rules"
};
var SKIP_DIRS = /* @__PURE__ */ new Set(["node_modules", ".git", "dist", "coverage", ".next"]);
var SOURCE_EXT = /\.(ts|tsx|mts|js|mjs)$/;
function layerOf(rel) {
  if (rel.startsWith("tests/")) return "test";
  if (rel === "src/index.ts") return "root";
  const m = rel.match(/^src\/([^/]+)\//);
  if (m) return LAYER_DIRS[m[1]] ?? "other";
  if (rel.startsWith("scripts/") || rel.startsWith("server/")) return "cli";
  return "other";
}
function stripComments(code) {
  return code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/[^\n]*$/gm, "").replace(/\s\/\/[^\n]*$/gm, "");
}
function readSpecifiers(raw) {
  const specs = [];
  const code = stripComments(raw);
  for (const m of code.matchAll(/from\s+["']([^"']+)["']/g)) specs.push(m[1]);
  for (const m of code.matchAll(/import\s+["']([^"']+)["']/g)) specs.push(m[1]);
  for (const m of code.matchAll(/require\s*\(\s*["']([^"']+)["']\s*\)/g)) specs.push(m[1]);
  return specs;
}
function packageName(spec) {
  if (spec.startsWith("@")) return spec.split("/").slice(0, 2).join("/");
  return spec.split("/")[0];
}
var NODE_BUILTIN = /* @__PURE__ */ new Set([
  "fs",
  "path",
  "os",
  "url",
  "util",
  "crypto",
  "http",
  "https",
  "stream",
  "events",
  "child_process",
  "assert",
  "zlib",
  "buffer",
  "net",
  "tty"
]);
function isBuiltin(spec) {
  if (spec.startsWith("node:")) return true;
  return NODE_BUILTIN.has(spec.split("/")[0]);
}
function buildArchModel(root2, maxFiles = 5e3) {
  const files = [];
  const walk = (dir) => {
    if (files.length >= maxFiles) return;
    let entries;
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
        const rel = relative(root2, full).split("\\").join("/");
        files.push({ path: rel, layer: layerOf(rel) });
      }
    }
  };
  walk(root2);
  const byPath = /* @__PURE__ */ new Map();
  for (const f of files) byPath.set(f.path, f);
  const edges = [];
  const externals = /* @__PURE__ */ new Set();
  for (const file of files) {
    let code = "";
    try {
      code = readFileSync(join(root2, file.path), "utf8");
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
      const base = resolve(root2, dirname(file.path), spec);
      const candidates = [base, `${base}.ts`, `${base}.tsx`, `${base}.mts`, join(base, "index.ts")];
      let hit = candidates.find((c) => existsSync(c));
      if (!hit) continue;
      try {
        if (statSync(hit).isDirectory()) {
          const idx = join(hit, "index.ts");
          if (!existsSync(idx)) continue;
          hit = idx;
        }
      } catch {
        continue;
      }
      const relTo = relative(root2, hit).split("\\").join("/");
      if (!byPath.has(relTo)) byPath.set(relTo, { path: relTo, layer: layerOf(relTo) });
      edges.push({ from: file.path, to: relTo, specifier: spec, external: false });
    }
  }
  return { root: root2, files: Array.from(byPath.values()), edges, externals: Array.from(externals).sort() };
}

// src/rules/index.ts
var RULES = [
  {
    id: "R1-layer-direction",
    title: "\u5206\u5C42\u5355\u5411\u4F9D\u8D56",
    severity: "high",
    why: "\u5185\u5C42\u53CD\u5411\u4F9D\u8D56\u5916\u5C42\uFF0C\u6362\u6846\u67B6\u3001\u6362\u5B58\u50A8\u65F6\u6539\u4E00\u5904\u5D29\u4E00\u7247\u3002\u5355\u5411\u4F9D\u8D56\u662F\u300C\u53EF\u66FF\u6362\u300D\u7684\u524D\u63D0\u3002",
    fix: "\u628A\u88AB\u4F9D\u8D56\u7684\u80FD\u529B\u4E0B\u6C89\u5230 domain/infra\uFF0C\u6216\u901A\u8FC7\u53C2\u6570\u6CE8\u5165\uFF0C\u4E0D\u8981\u8BA9\u4E0B\u5C42\u76F4\u63A5 import \u4E0A\u5C42\u3002"
  },
  {
    id: "R2-import-cycle",
    title: "\u6A21\u5757\u5FAA\u73AF\u4F9D\u8D56",
    severity: "high",
    why: "\u73AF\u4F1A\u8BA9\u521D\u59CB\u5316\u987A\u5E8F\u53D8\u6210\u9690\u5F0F\u5951\u7EA6\uFF0C\u8DD1\u8D77\u6765\u770B\u7740\u6CA1\u4E8B\uFF0C\u6362\u6210\u6253\u5305\u5668\u6216\u6D4B\u8BD5\u73AF\u5883\u5C31\u70B8\u3002",
    fix: "\u628A\u5171\u7528\u90E8\u5206\u62BD\u5230\u66F4\u5E95\u5C42\uFF0C\u6216\u6539\u6210\u4E8B\u4EF6/\u63A5\u53E3\u53CD\u8F6C\u4F9D\u8D56\u65B9\u5411\u3002"
  },
  {
    id: "R3-protected-path",
    title: "\u53D7\u9650\u6587\u4EF6\u88AB\u76F4\u63A5\u4FEE\u6539",
    severity: "high",
    why: "\u6D41\u6C34\u7EBF\u3001\u9501\u6587\u4EF6\u3001\u4F9D\u8D56\u6E05\u5355\u8FD9\u7C7B\u6587\u4EF6\uFF0CAI \u6539\u4E00\u884C\u5C31\u80FD\u8BA9\u6574\u4E2A\u4ED3\u5E93\u7684\u6784\u5EFA\u5931\u6548\uFF0C\u4E14\u5F88\u96BE\u5728 review \u91CC\u770B\u51FA\u6765\u3002",
    fix: "\u8FD9\u7C7B\u6587\u4EF6\u53EA\u5141\u8BB8\u4EBA\u6539\uFF1B\u786E\u9700 AI \u6539\uFF0C\u8D70 override \u5E76\u5728\u8BB0\u5F55\u91CC\u5199\u7406\u7531\u3002"
  },
  {
    id: "R4-new-external-dep",
    title: "\u65B0\u589E\u5916\u90E8\u4F9D\u8D56",
    severity: "medium",
    why: "\u65B0\u4F9D\u8D56\u662F\u4F9B\u5E94\u94FE\u5165\u53E3\uFF0C\u4E5F\u662F\u5305\u4F53\u79EF\u548C\u8BB8\u53EF\u8BC1\u98CE\u9669\u7684\u6765\u6E90\uFF0C\u5FC5\u987B\u6709\u4EBA\u786E\u8BA4\u3002",
    fix: "\u5148\u5728\u65B9\u6848\u91CC\u8BF4\u660E\u7528\u9014\u4E0E\u66FF\u4EE3\u65B9\u6848\uFF0C\u4EBA\u786E\u8BA4\u540E\u518D\u52A0\u3002"
  }
];
var ALLOWED = {
  domain: ["domain"],
  infra: ["domain", "infra"],
  config: ["domain", "infra", "config"],
  llm: ["domain", "infra", "obs", "routing", "llm"],
  memory: ["domain", "infra", "memory"],
  rag: ["domain", "infra", "rag"],
  routing: ["domain", "infra", "routing"],
  tools: ["domain", "infra", "tools", "rag"],
  obs: ["domain", "obs"],
  graph: ["domain", "infra", "graph", "tools", "llm", "memory", "rag", "routing", "obs", "arch", "rules"],
  cli: ["domain", "infra", "graph", "tools", "llm", "memory", "rag", "routing", "obs", "config", "cli", "root", "arch", "rules"],
  root: ["domain", "infra", "graph", "tools", "llm", "memory", "rag", "routing", "obs", "config", "cli", "root"],
  test: ["domain", "infra", "graph", "tools", "llm", "memory", "rag", "routing", "obs", "config", "cli", "root", "arch", "rules", "test"],
  arch: ["domain", "infra", "arch"],
  rules: ["domain", "infra", "arch", "rules"],
  other: ["domain", "infra", "graph", "tools", "llm", "memory", "rag", "routing", "obs", "config", "cli", "root", "test", "other"]
};
var PROTECTED = [
  /^\.github\//,
  /^\.gitlab-ci\.ya?ml$/,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^pnpm-lock\.yaml$/,
  /^yarn\.lock$/,
  /^tsconfig.*\.json$/,
  /^vite\.config\./
];
function ruleOf(id) {
  const r = RULES.find((x) => x.id === id);
  if (!r) throw new Error(`\u672A\u767B\u8BB0\u7684\u89C4\u5219\uFF1A${id}`);
  return r;
}
function findCycles(model2, limit = 5) {
  const adj = /* @__PURE__ */ new Map();
  for (const e of model2.edges) {
    if (e.external) continue;
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e.to);
  }
  const cycles = [];
  const seen = /* @__PURE__ */ new Set();
  const stack = [];
  const onStack = /* @__PURE__ */ new Set();
  const done = /* @__PURE__ */ new Set();
  const dfs = (node) => {
    if (cycles.length >= limit) return;
    stack.push(node);
    onStack.add(node);
    for (const next of adj.get(node) ?? []) {
      if (cycles.length >= limit) break;
      if (onStack.has(next)) {
        const at = stack.indexOf(next);
        const cyc = stack.slice(at).concat(next);
        const key = [...cyc].sort().join(">");
        if (!seen.has(key)) {
          seen.add(key);
          cycles.push(cyc);
        }
      } else if (!done.has(next)) {
        dfs(next);
      }
    }
    stack.pop();
    onStack.delete(node);
    done.add(node);
  };
  for (const f of model2.files) if (!done.has(f.path)) dfs(f.path);
  return cycles;
}
function checkArchitecture(input) {
  const { model: model2, config: config2 } = input;
  const out = [];
  const layerOfPath = new Map(model2.files.map((f) => [f.path, f.layer]));
  const configuredLayer = (path) => {
    if (!config2) return void 0;
    const seg = path.split("/")[0];
    return Object.prototype.hasOwnProperty.call(config2.layers, seg) ? seg : null;
  };
  const allowedFor = (layer) => config2 ? config2.layers[layer] : ALLOWED[layer];
  for (const e of model2.edges) {
    if (e.external) continue;
    const cf = configuredLayer(e.from);
    const ct = configuredLayer(e.to);
    if (cf === null || ct === null) continue;
    const from = cf ?? layerOfPath.get(e.from);
    const to = ct ?? layerOfPath.get(e.to);
    if (!from || !to) continue;
    if (from === to) continue;
    if (allowedFor(from)?.includes(to)) continue;
    const r = ruleOf("R1-layer-direction");
    out.push({
      ruleId: r.id,
      severity: r.severity,
      file: e.from,
      evidence: `${from} \u5C42 \u2192 ${to} \u5C42\uFF1Aimport "${e.specifier}"\uFF08${e.to}\uFF09`,
      hint: r.fix
    });
  }
  for (const cyc of findCycles(model2)) {
    const r = ruleOf("R2-import-cycle");
    out.push({
      ruleId: r.id,
      severity: r.severity,
      file: cyc[0],
      evidence: `\u73AF\uFF1A${cyc.join(" \u2192 ")}`,
      hint: r.fix
    });
  }
  if (input.changedFiles?.length) {
    for (const f of input.changedFiles) {
      const norm = f.replace(/^\.\//, "").split("\\").join("/");
      const patterns = input.config?.protectedPaths ? input.config.protectedPaths.map((p) => new RegExp(p)) : PROTECTED;
      if (!patterns.some((re) => re.test(norm))) continue;
      const r = ruleOf("R3-protected-path");
      out.push({
        ruleId: r.id,
        severity: r.severity,
        file: norm,
        evidence: `\u547D\u4E2D\u53D7\u9650\u8DEF\u5F84\uFF1A${norm}`,
        hint: r.fix
      });
    }
  }
  if (input.baselineExternals) {
    const before = new Set(input.baselineExternals);
    for (const pkg of model2.externals) {
      if (before.has(pkg)) continue;
      const r = ruleOf("R4-new-external-dep");
      out.push({
        ruleId: r.id,
        severity: r.severity,
        file: "package.json",
        evidence: `\u65B0\u589E\u5916\u90E8\u4F9D\u8D56\uFF1A${pkg}`,
        hint: r.fix
      });
    }
  }
  return out;
}
function summarize(violations2) {
  const byRule = {};
  let high = 0;
  let medium = 0;
  for (const v of violations2) {
    byRule[v.ruleId] = (byRule[v.ruleId] ?? 0) + 1;
    if (v.severity === "high") high += 1;
    else medium += 1;
  }
  return { total: violations2.length, high, medium, byRule };
}

// src/rules/config.ts
var ConfigError = class extends Error {
};
function parseConfig(raw) {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ConfigError("\u914D\u7F6E\u5FC5\u987B\u662F\u4E00\u4E2A\u5BF9\u8C61");
  const obj = raw;
  const layers2 = obj.layers;
  if (typeof layers2 !== "object" || layers2 === null || Array.isArray(layers2)) {
    throw new ConfigError('\u7F3A\u5C11 layers\uFF1A\u5F62\u5982 { "web": ["service"], "service": ["domain"] }');
  }
  const out = {};
  for (const [name, value] of Object.entries(layers2)) {
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
      throw new ConfigError(`\u5C42 ${name} \u7684\u503C\u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4\uFF08\u5141\u8BB8 import \u7684\u5C42\u540D\uFF09`);
    }
    out[name] = value;
  }
  if (Object.keys(out).length === 0) throw new ConfigError("layers \u4E0D\u80FD\u4E3A\u7A7A");
  const protectedPaths = obj.protectedPaths;
  if (protectedPaths !== void 0) {
    if (!Array.isArray(protectedPaths) || protectedPaths.some((v) => typeof v !== "string")) {
      throw new ConfigError("protectedPaths \u5FC5\u987B\u662F\u5B57\u7B26\u4E32\u6570\u7EC4\uFF08\u6B63\u5219\uFF09");
    }
    for (const p of protectedPaths) new RegExp(p);
  }
  return { layers: out, protectedPaths };
}

// src/cli/arch-gate.ts
function parseArgs(argv) {
  const out = { root: process.cwd(), json: false, help: false };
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
var args = parseArgs(process.argv.slice(2));
if (args.help) {
  console.log(`\u67B6\u6784\u95F8\u95E8 \xB7 \u89C4\u5219\u81EA\u68C0
\u7528\u6CD5\uFF1Aarch-gate [\u76EE\u5F55] [--config \u914D\u7F6E\u6587\u4EF6] [--json]

  --root <\u76EE\u5F55>     \u8981\u68C0\u67E5\u7684\u4ED3\u5E93\uFF0C\u9ED8\u8BA4\u5F53\u524D\u76EE\u5F55
  --config <\u6587\u4EF6>   \u5206\u5C42\u914D\u7F6E\uFF0C\u5F62\u5982 { "layers": { "web": ["service"], "service": ["domain"] } }
  --json            \u8F93\u51FA\u673A\u5668\u53EF\u8BFB\u7ED3\u679C\uFF0C\u4FBF\u4E8E\u8FDB CI
\u9000\u51FA\u7801\uFF1A\u6709 high \u8FDD\u89C4\u8FD4\u56DE 1\uFF0C\u5426\u5219\u8FD4\u56DE 0\u3002`);
  process.exit(0);
}
var root = isAbsolute(args.root) ? args.root : resolve2(process.cwd(), args.root);
var config;
if (args.config) {
  const file = isAbsolute(args.config) ? args.config : resolve2(process.cwd(), args.config);
  try {
    config = parseConfig(JSON.parse(readFileSync2(file, "utf8")));
  } catch (err) {
    const msg = err instanceof ConfigError || err instanceof SyntaxError ? `\u914D\u7F6E\u6709\u95EE\u9898\uFF1A${err.message}` : String(err);
    console.error(msg);
    process.exit(2);
  }
}
var model = buildArchModel(root);
var violations = checkArchitecture({ model, config });
var s = summarize(violations);
if (args.json) {
  console.log(JSON.stringify({ root, rules: RULES.map((r) => r.id), summary: s, violations }, null, 2));
  process.exit(s.high > 0 ? 1 : 0);
}
var layers = /* @__PURE__ */ new Map();
for (const f of model.files) layers.set(f.layer, (layers.get(f.layer) ?? 0) + 1);
console.log(`
\u4ED3\u5E93\uFF1A${root}`);
console.log(`\u914D\u7F6E\uFF1A${config ? "\u5916\u90E8\uFF08" + Object.keys(config.layers).join(" / ") + "\uFF09" : "\u5185\u7F6E\u5C42\u8868"}`);
console.log(`\u6587\u4EF6 ${model.files.length} \u4E2A\uFF5C\u4F9D\u8D56\u8FB9 ${model.edges.length} \u6761\uFF5C\u5916\u90E8\u5305 ${model.externals.length} \u4E2A`);
console.log(`\u89C4\u5219 ${RULES.length} \u6761\uFF5C\u8FDD\u89C4 ${s.total} \u6761\uFF08high ${s.high} / medium ${s.medium}\uFF09`);
if (s.total === 0) {
  console.log("\n\u2713 \u6CA1\u6709\u8D8A\u754C\u3002\n");
} else {
  console.log("\n\u8FDD\u89C4\u660E\u7EC6\uFF1A");
  for (const v of violations.slice(0, 40)) {
    console.log(`
[${v.severity}] ${v.ruleId}  ${v.file}`);
    console.log(`  \u8BC1\u636E\uFF1A${v.evidence}`);
    console.log(`  \u5EFA\u8BAE\uFF1A${v.hint}`);
  }
  if (violations.length > 40) console.log(`
\u2026\u8FD8\u6709 ${violations.length - 40} \u6761\u672A\u5C55\u5F00`);
  console.log("");
}
process.exit(s.high > 0 ? 1 : 0);
