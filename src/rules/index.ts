/**
 * 规则层：确定性检查，不调模型。
 * 每条规则只回答一件事——「这条边/这个改动，越界了吗」，越界就给证据。
 */
import type { ArchModel, Layer } from "../arch/model";
import type { ArchRule, ArchViolation, RuleSeverity } from "../domain/contracts";
import type { ArchConfig } from "./config";

export type Severity = RuleSeverity;

export interface Rule extends ArchRule {
  severity: Severity;
}

export const RULES: Rule[] = [
  {
    id: "R1-layer-direction",
    title: "分层单向依赖",
    severity: "high",
    why: "内层反向依赖外层，换框架、换存储时改一处崩一片。单向依赖是「可替换」的前提。",
    fix: "把被依赖的能力下沉到 domain/infra，或通过参数注入，不要让下层直接 import 上层。",
  },
  {
    id: "R2-import-cycle",
    title: "模块循环依赖",
    severity: "high",
    why: "环会让初始化顺序变成隐式契约，跑起来看着没事，换成打包器或测试环境就炸。",
    fix: "把共用部分抽到更底层，或改成事件/接口反转依赖方向。",
  },
  {
    id: "R3-protected-path",
    title: "受限文件被直接修改",
    severity: "high",
    why: "流水线、锁文件、依赖清单这类文件，AI 改一行就能让整个仓库的构建失效，且很难在 review 里看出来。",
    fix: "这类文件只允许人改；确需 AI 改，走 override 并在记录里写理由。",
  },
  {
    id: "R4-new-external-dep",
    title: "新增外部依赖",
    severity: "medium",
    why: "新依赖是供应链入口，也是包体积和许可证风险的来源，必须有人确认。",
    fix: "先在方案里说明用途与替代方案，人确认后再加。",
  },
];

/** 允许的依赖方向：key 可以 import value 里的层。没列的即禁止。 */
const ALLOWED: Record<Layer, Layer[]> = {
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
  other: ["domain", "infra", "graph", "tools", "llm", "memory", "rag", "routing", "obs", "config", "cli", "root", "test", "other"],
};

export type Violation = ArchViolation;

export interface CheckInput {
  model: ArchModel;
  /** 本次改动过的文件（给 R3 用）；不传则跳过 */
  changedFiles?: string[];
  /** 改动前的外部包基线（给 R4 用）；不传则跳过 */
  baselineExternals?: string[];
  /** 外部仓库的分层配置；不传则用本项目内置层表 */
  config?: ArchConfig;
}

const PROTECTED = [
  /^\.github\//,
  /^\.gitlab-ci\.ya?ml$/,
  /^package\.json$/,
  /^package-lock\.json$/,
  /^pnpm-lock\.yaml$/,
  /^yarn\.lock$/,
  /^tsconfig.*\.json$/,
  /^vite\.config\./,
];

function ruleOf(id: string): Rule {
  const r = RULES.find((x) => x.id === id);
  if (!r) throw new Error(`未登记的规则：${id}`);
  return r;
}

function findCycles(model: ArchModel, limit = 5): string[][] {
  const adj = new Map<string, string[]>();
  for (const e of model.edges) {
    if (e.external) continue;
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from)!.push(e.to);
  }

  const cycles: string[][] = [];
  const seen = new Set<string>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const done = new Set<string>();

  const dfs = (node: string) => {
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

  for (const f of model.files) if (!done.has(f.path)) dfs(f.path);
  return cycles;
}

export function checkArchitecture(input: CheckInput): Violation[] {
  const { model, config } = input;
  const out: Violation[] = [];
  const layerOfPath = new Map(model.files.map((f) => [f.path, f.layer]));

  // 有外部配置时，层名就取顶层目录名；配置里没出现的目录返回 null（不参与分层判定）
  const configuredLayer = (path: string): string | null | undefined => {
    if (!config) return undefined;
    const seg = path.split("/")[0];
    return Object.prototype.hasOwnProperty.call(config.layers, seg) ? seg : null;
  };
  const allowedFor = (layer: string): string[] | undefined =>
    config ? config.layers[layer] : ALLOWED[layer as Layer];

  // R1：分层单向
  for (const e of model.edges) {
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
      evidence: `${from} 层 → ${to} 层：import "${e.specifier}"（${e.to}）`,
      hint: r.fix,
    });
  }

  // R2：循环依赖
  for (const cyc of findCycles(model)) {
    const r = ruleOf("R2-import-cycle");
    out.push({
      ruleId: r.id,
      severity: r.severity,
      file: cyc[0],
      evidence: `环：${cyc.join(" → ")}`,
      hint: r.fix,
    });
  }

  // R3：受限文件
  if (input.changedFiles?.length) {
    for (const f of input.changedFiles) {
      const norm = f.replace(/^\.\//, "").split("\\").join("/");
      const patterns = input.config?.protectedPaths
        ? input.config.protectedPaths.map((p) => new RegExp(p))
        : PROTECTED;
      if (!patterns.some((re) => re.test(norm))) continue;
      const r = ruleOf("R3-protected-path");
      out.push({
        ruleId: r.id,
        severity: r.severity,
        file: norm,
        evidence: `命中受限路径：${norm}`,
        hint: r.fix,
      });
    }
  }

  // R4：新增外部依赖
  if (input.baselineExternals) {
    const before = new Set(input.baselineExternals);
    for (const pkg of model.externals) {
      if (before.has(pkg)) continue;
      const r = ruleOf("R4-new-external-dep");
      out.push({
        ruleId: r.id,
        severity: r.severity,
        file: "package.json",
        evidence: `新增外部依赖：${pkg}`,
        hint: r.fix,
      });
    }
  }

  return out;
}

export function summarize(violations: Violation[]): {
  total: number;
  high: number;
  medium: number;
  byRule: Record<string, number>;
} {
  const byRule: Record<string, number> = {};
  let high = 0;
  let medium = 0;
  for (const v of violations) {
    byRule[v.ruleId] = (byRule[v.ruleId] ?? 0) + 1;
    if (v.severity === "high") high += 1;
    else medium += 1;
  }
  return { total: violations.length, high, medium, byRule };
}
