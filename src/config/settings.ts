/**
 * 运行期设置：模型配置存在 .data/settings.json，改完立刻生效，不用重启进程。
 * 优先级：界面设置 > 环境变量 > Mock。
 *
 * 说明：key 只落在本机文件，接口一律返回打码后的形式。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export interface LlmSettings {
  /** auto = 有 key 走真模型，没 key 走 Mock */
  provider: "auto" | "openai-compat" | "mock";
  baseUrl: string;
  apiKey: string;
  model: string;
  timeoutMs: number;
}

export interface AppSettings {
  llm: LlmSettings;
}

export const DEFAULT_SETTINGS: AppSettings = {
  llm: {
    provider: "auto",
    baseUrl: "",
    apiKey: "",
    model: "",
    timeoutMs: 60_000,
  },
};

export function maskKey(key: string): string {
  const k = key.trim();
  if (!k) return "";
  if (k.length <= 8) return "*".repeat(k.length);
  return `${k.slice(0, 4)}****${k.slice(-4)}`;
}

/** 对外视图：永远不带明文 key */
export interface PublicSettings {
  llm: {
    provider: LlmSettings["provider"];
    baseUrl: string;
    model: string;
    timeoutMs: number;
    hasKey: boolean;
    keyMasked: string;
  };
}

export function toPublic(settings: AppSettings): PublicSettings {
  const llm = settings.llm;
  return {
    llm: {
      provider: llm.provider,
      baseUrl: llm.baseUrl,
      model: llm.model,
      timeoutMs: llm.timeoutMs,
      hasKey: Boolean(llm.apiKey),
      keyMasked: maskKey(llm.apiKey),
    },
  };
}

export class SettingsStore {
  private readonly file: string;

  constructor(file = join(process.cwd(), ".data", "settings.json")) {
    this.file = file;
  }

  async read(): Promise<AppSettings> {
    try {
      const raw = await readFile(this.file, "utf8");
      const parsed = JSON.parse(raw) as Partial<AppSettings>;
      return {
        llm: { ...DEFAULT_SETTINGS.llm, ...(parsed.llm ?? {}) },
      };
    } catch {
      return { llm: { ...DEFAULT_SETTINGS.llm } };
    }
  }

  /**
   * 只覆盖传进来的字段；apiKey 传空字符串表示"保持不变"（前端不回传明文），
   * 要清空必须显式传 clearKey: true。
   */
  async patch(input: Partial<LlmSettings> & { clearKey?: boolean }): Promise<AppSettings> {
    const current = await this.read();
    const next: AppSettings = { llm: { ...current.llm } };

    if (input.provider) next.llm.provider = input.provider;
    if (typeof input.baseUrl === "string") next.llm.baseUrl = input.baseUrl.trim();
    if (typeof input.model === "string") next.llm.model = input.model.trim();
    if (typeof input.timeoutMs === "number" && input.timeoutMs > 0) {
      next.llm.timeoutMs = Math.min(Math.max(input.timeoutMs, 1_000), 300_000);
    }
    if (input.clearKey) next.llm.apiKey = "";
    else if (typeof input.apiKey === "string" && input.apiKey.trim()) {
      next.llm.apiKey = input.apiKey.trim();
    }

    await mkdir(dirname(this.file), { recursive: true });
    await writeFile(this.file, JSON.stringify(next, null, 2), "utf8");
    return next;
  }
}
