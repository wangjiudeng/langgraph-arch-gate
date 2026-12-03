import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig, ConfigError } from "../src/rules/config";
import { buildArchModel } from "../src/arch/model";
import { checkArchitecture } from "../src/rules";

test("合法配置能解析", () => {
  const c = parseConfig({ layers: { web: ["service"], service: ["domain"], domain: [] } });
  assert.deepEqual(Object.keys(c.layers), ["web", "service", "domain"]);
});

test("缺 layers / 值不是数组 都要报得清楚", () => {
  assert.throws(() => parseConfig({}), ConfigError);
  assert.throws(() => parseConfig({ layers: { web: "service" } }), /字符串数组/);
  assert.throws(() => parseConfig({ layers: {} }), /不能为空/);
  assert.throws(() => parseConfig({ layers: { web: [] }, protectedPaths: ["("] }), SyntaxError);
});

function repo(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), "arch-gate-"));
  for (const [rel, body] of Object.entries(files)) {
    const full = join(root, rel);
    mkdirSync(join(full, ".."), { recursive: true });
    writeFileSync(full, body, "utf8");
  }
  return root;
}

test("外部配置：客户仓库的分层能直接判（web 不许 import api）", () => {
  const root = repo({
    "domain/model.ts": "export const p = 1;\n",
    "service/user.ts": 'import { p } from "../domain/model";\nexport const u = p;\n',
    "api/client.ts": 'import { u } from "../service/user";\nexport const c = u;\n',
    "web/pages.ts": 'import { c } from "../api/client";\nexport const h = c;\n',
  });
  const config = parseConfig({ layers: { web: ["service", "domain"], api: ["service", "domain"], service: ["domain"], domain: [] } });
  const v = checkArchitecture({ model: buildArchModel(root), config });
  assert.equal(v.length, 1);
  assert.equal(v[0].ruleId, "R1-layer-direction");
  assert.match(v[0].evidence, /web 层 → api 层/);
});

test("外部配置：配置里没提的目录不参与分层判定，避免满屏误报", () => {
  const root = repo({
    "scripts/tool.ts": 'import { c } from "../api/client";\nexport const t = c;\n',
    "api/client.ts": "export const c = 1;\n",
  });
  const config = parseConfig({ layers: { api: [] } });
  const v = checkArchitecture({ model: buildArchModel(root), config });
  assert.equal(v.length, 0);
});
