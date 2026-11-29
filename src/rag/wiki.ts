/**
 * wiki 页面的"封存"信息：页面自上次编译（人写了一版）以来，源有没有被改过。
 *
 * 为什么需要它：一旦页面是从原文编译出来的（而不是原文本身），页面就会和原文脱节。
 * 混用 wiki + 检索最大的风险不是查不到，是"页面说 A、原文已经改成 B"，模型挑了好看的那句。
 *
 * 做法：每页记一个内容 hash 和封存时间；加载时重算 hash，不一致就标 stale。
 * stale 不等于错——所以只轻降权（0.9）加标记，不直接排除，宁可多给模型一条带警告的证据。
 */
import { createHash } from "node:crypto";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";

export interface WikiSeal {
  /** 封存时的内容 hash（sha1 前 12 位） */
  hash: string;
  /** 封存时间（ISO） */
  sealedAt: string;
}

export type WikiManifest = Record<string, WikiSeal>;

export const MANIFEST_NAME = ".wiki-manifest.json";

export function contentHash(text: string): string {
  return createHash("sha1").update(text).digest("hex").slice(0, 12);
}

/** 页面内小节标题（`##` 级），给"整页读"时先用大纲定位 */
export function outlineOf(raw: string): string[] {
  return raw
    .split("\n")
    .filter((l) => /^##\s+/.test(l))
    .map((l) => l.replace(/^##\s+/, "").trim());
}

export async function readManifest(path: string): Promise<WikiManifest> {
  try {
    const parsed = JSON.parse(await readFile(path, "utf8")) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as WikiManifest) : {};
  } catch {
    return {};
  }
}

/** 人放行了一次页面修改之后，只重封这一页（不惊动其它页） */
export async function resealDoc(dir: string, manifestPath: string, doc: string): Promise<WikiManifest> {
  const manifest = await readManifest(manifestPath);
  const raw = await readFile(join(dir, doc), "utf8");
  manifest[doc] = { hash: contentHash(raw), sealedAt: new Date().toISOString() };
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}

/** 扫一遍页面，把所有页重新封存（人审完页面后跑一次，等价于"确认这版是准的"） */
export async function sealDir(dir: string, manifestPath: string): Promise<WikiManifest> {
  const files = (await readdir(dir)).filter((f) => extname(f) === ".md" && f !== "index.md").sort();
  const manifest: WikiManifest = {};
  const now = new Date().toISOString();
  for (const f of files) {
    const raw = await readFile(join(dir, f), "utf8");
    if (raw.trim().length < 40) continue;
    manifest[f] = { hash: contentHash(raw), sealedAt: now };
  }
  await writeFile(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return manifest;
}
