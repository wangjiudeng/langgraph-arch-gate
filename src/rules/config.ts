/**
 * 外部配置：让规则能跑在别人的仓库上。
 * 层名就是顶层目录名，键是「这个层」，值是「它允许 import 哪些层」。
 * 没出现在配置里的目录不参与分层检查（避免一上来满屏误报）。
 */
export interface ArchConfig {
  layers: Record<string, string[]>;
  /** 受限路径，字符串正则；不传则用内置那套 */
  protectedPaths?: string[];
}

export class ConfigError extends Error {}

export function parseConfig(raw: unknown): ArchConfig {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new ConfigError("配置必须是一个对象");
  const obj = raw as Record<string, unknown>;
  const layers = obj.layers;
  if (typeof layers !== "object" || layers === null || Array.isArray(layers)) {
    throw new ConfigError("缺少 layers：形如 { \"web\": [\"service\"], \"service\": [\"domain\"] }");
  }
  const out: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(layers as Record<string, unknown>)) {
    if (!Array.isArray(value) || value.some((v) => typeof v !== "string")) {
      throw new ConfigError(`层 ${name} 的值必须是字符串数组（允许 import 的层名）`);
    }
    out[name] = value as string[];
  }
  if (Object.keys(out).length === 0) throw new ConfigError("layers 不能为空");

  const protectedPaths = obj.protectedPaths;
  if (protectedPaths !== undefined) {
    if (!Array.isArray(protectedPaths) || protectedPaths.some((v) => typeof v !== "string")) {
      throw new ConfigError("protectedPaths 必须是字符串数组（正则）");
    }
    for (const p of protectedPaths as string[]) new RegExp(p); // 提前暴露写错的正则
  }
  return { layers: out, protectedPaths: protectedPaths as string[] | undefined };
}
