import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { buildArchModel } from "../src/arch/model";
import { checkArchitecture, summarize, RULES } from "../src/rules";

function makeRepo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "arch-gate-"));
  for (const [rel, content] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return root;
}

test("R1：domain 反向 import infra 之外的层，必须报出来", () => {
  const root = makeRepo({
    "src/infra/db.ts": "export const x = 1;\n",
    "src/domain/bad.ts": 'import { x } from "../infra/db";\nexport const y = x;\n',
    "src/graph/uplink.ts": 'import { y } from "../domain/bad";\nexport const z = y;\n',
  });
  const model = buildArchModel(root);
  const v = checkArchitecture({ model });
  const r1 = v.filter((x) => x.ruleId === "R1-layer-direction");
  assert.equal(r1.length, 1, "domain → infra 有一条越界");
  assert.match(r1[0].evidence, /domain 层 → infra 层/);
  rmSync(root, { recursive: true, force: true });
});

test("R1：正常单向依赖不报", () => {
  const root = makeRepo({
    "src/domain/t.ts": "export const a = 1;\n",
    "src/infra/b.ts": 'import { a } from "../domain/t";\nexport const b = a;\n',
  });
  const model = buildArchModel(root);
  const v = checkArchitecture({ model });
  assert.equal(v.length, 0);
  rmSync(root, { recursive: true, force: true });
});

test("R2：两文件互引，报环并给完整路径", () => {
  const root = makeRepo({
    "src/graph/a.ts": 'import { b } from "./b";\nexport const a = b;\n',
    "src/graph/b.ts": 'import { a } from "./a";\nexport const b = a;\n',
  });
  const model = buildArchModel(root);
  const v = checkArchitecture({ model });
  const cyc = v.filter((x) => x.ruleId === "R2-import-cycle");
  assert.ok(cyc.length >= 1, "应该报出环");
  assert.match(cyc[0].evidence, /src\/graph\/a\.ts → src\/graph\/b\.ts/);
  rmSync(root, { recursive: true, force: true });
});

test("R3：改 package.json / 流水线文件，必须拦", () => {
  const root = makeRepo({ "src/index.ts": "export const x = 1;\n" });
  const model = buildArchModel(root);
  const v = checkArchitecture({
    model,
    changedFiles: ["./.github/workflows/ci.yml", "package.json", "src/index.ts"],
  });
  const r3 = v.filter((x) => x.ruleId === "R3-protected-path");
  assert.equal(r3.length, 2, "流水线与依赖清单各一条，普通源码不拦");
  rmSync(root, { recursive: true, force: true });
});

test("R4：新增外部依赖，比基线多一个就提示", () => {
  const root = makeRepo({
    "src/infra/http.ts": 'import { z } from "zod";\nexport const s = z;\n',
  });
  const model = buildArchModel(root);
  const v = checkArchitecture({ model, baselineExternals: [] });
  const r4 = v.filter((x) => x.ruleId === "R4-new-external-dep");
  assert.equal(r4.length, 1);
  assert.match(r4[0].evidence, /zod/);
  rmSync(root, { recursive: true, force: true });
});

test("注释里的 import 不算依赖（自检时踩过的坑）", () => {
  const root = makeRepo({
    "src/domain/a.ts": '// 这里写着 import "../graph/x" 只是举例\nexport const a = 1;\n',
    "src/graph/x.ts": "export const x = 1;\n",
  });
  const model = buildArchModel(root);
  const v = checkArchitecture({ model });
  assert.equal(v.length, 0, "注释不该产生依赖边");
  rmSync(root, { recursive: true, force: true });
});

test("规则登记完整：每条违规都能找到解释和改法", () => {
  for (const r of RULES) {
    assert.ok(r.why.length > 10, `${r.id} 缺少 why`);
    assert.ok(r.fix.length > 10, `${r.id} 缺少 fix`);
  }
  assert.equal(RULES.length, 4);
});

test("本项目自检：0 条 high", () => {
  const model = buildArchModel(process.cwd());
  const v = checkArchitecture({ model });
  const s = summarize(v);
  assert.equal(s.high, 0, `本项目不应有 high 违规，实际：${JSON.stringify(v.slice(0, 3))}`);
});
