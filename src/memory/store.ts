/**
 * 存储层：只经接口读写，上层不碰文件系统。
 * 本期用文件实现（不引 Redis），并发写用 per-file 串行队列兜住。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { emptySummary, type EpisodicSummary, type Fact, type MemorySnapshot, type Turn } from "./types";

export interface MemoryStore {
  read(userId: string, sessionId: string): Promise<MemorySnapshot>;
  appendTurn(userId: string, sessionId: string, turn: Turn): Promise<void>;
  writeSummary(userId: string, sessionId: string, summary: EpisodicSummary): Promise<void>;
  upsertFacts(userId: string, facts: Fact[]): Promise<Fact[]>;
  readFacts(userId: string): Promise<Fact[]>;
  deleteFact(userId: string, key: string): Promise<boolean>;
}

interface SessionFile {
  sessionId: string;
  turns: Turn[];
  summary: EpisodicSummary;
}

/** 归一化后比较：去空白、转小写，用来近似"语义重复" */
function normalize(text: string): string {
  return text.replace(/\s+/g, "").toLowerCase();
}

function isDuplicate(a: string, b: string): boolean {
  const x = normalize(a);
  const y = normalize(b);
  if (x === y) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return short.length >= 8 && long.includes(short) && short.length / long.length >= 0.8;
}

export class FileMemoryStore implements MemoryStore {
  private readonly root: string;
  private readonly queues = new Map<string, Promise<unknown>>();

  constructor(root = join(process.cwd(), ".data", "memory")) {
    this.root = root;
  }

  async read(userId: string, sessionId: string): Promise<MemorySnapshot> {
    const session = await this.readSession(userId, sessionId);
    return {
      userId,
      sessionId,
      turns: session.turns,
      summary: session.summary,
      facts: await this.readFacts(userId),
    };
  }

  async appendTurn(userId: string, sessionId: string, turn: Turn): Promise<void> {
    const file = this.sessionPath(userId, sessionId);
    await this.serialize(file, async () => {
      const session = await this.readSession(userId, sessionId);
      session.turns.push(turn);
      // 护栏：轮次上限 8 轮只做硬上限，真正的压缩由 token 水位决定
      if (session.turns.length > 30) session.turns = session.turns.slice(-30);
      await this.writeJson(file, session);
    });
  }

  async writeSummary(userId: string, sessionId: string, summary: EpisodicSummary): Promise<void> {
    const file = this.sessionPath(userId, sessionId);
    await this.serialize(file, async () => {
      const session = await this.readSession(userId, sessionId);
      session.summary = { ...summary, updatedAt: new Date().toISOString() };
      await this.writeJson(file, session);
    });
  }

  async readFacts(userId: string): Promise<Fact[]> {
    const file = this.factsPath(userId);
    try {
      const raw = await readFile(file, "utf8");
      const parsed = JSON.parse(raw) as Fact[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  async upsertFacts(userId: string, facts: Fact[]): Promise<Fact[]> {
    if (facts.length === 0) return [];
    const file = this.factsPath(userId);
    return this.serialize(file, async () => {
      const existing = await this.readFacts(userId);
      const written: Fact[] = [];

      for (const incoming of facts) {
        if (incoming.confidence < 0.7) continue; // 门槛：低置信不入库
        const sameKey = existing.find((f) => f.key === incoming.key);
        const similar = existing.find(
          (f) => f.key !== incoming.key && isDuplicate(f.value, incoming.value),
        );
        if (similar) continue; // 语义重复，跳过

        if (sameKey) {
          sameKey.previousValue = sameKey.value;
          sameKey.value = incoming.value;
          sameKey.confidence = incoming.confidence;
          sameKey.source = incoming.source;
          sameKey.updatedAt = incoming.updatedAt;
          written.push(sameKey);
        } else {
          existing.push(incoming);
          written.push(incoming);
        }
      }

      await this.writeJson(file, existing);
      return written;
    });
  }

  async deleteFact(userId: string, key: string): Promise<boolean> {
    const file = this.factsPath(userId);
    return this.serialize(file, async () => {
      const existing = await this.readFacts(userId);
      const rest = existing.filter((f) => f.key !== key);
      if (rest.length === existing.length) return false;
      await this.writeJson(file, rest);
      return true;
    });
  }

  private async readSession(userId: string, sessionId: string): Promise<SessionFile> {
    const file = this.sessionPath(userId, sessionId);
    try {
      const raw = await readFile(file, "utf8");
      const parsed = JSON.parse(raw) as Partial<SessionFile>;
      return {
        sessionId,
        turns: Array.isArray(parsed.turns) ? parsed.turns : [],
        summary: { ...emptySummary(), ...(parsed.summary ?? {}) },
      };
    } catch {
      return { sessionId, turns: [], summary: emptySummary() };
    }
  }

  private sessionPath(userId: string, sessionId: string): string {
    return join(this.root, safe(userId), `${safe(sessionId)}.json`);
  }

  private factsPath(userId: string): string {
    return join(this.root, safe(userId), "facts.json");
  }

  private async writeJson(file: string, data: unknown): Promise<void> {
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, JSON.stringify(data, null, 2), "utf8");
  }

  /** 同一文件的写操作排成一队，避免并发覆盖 */
  private serialize<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    const next = prev.then(fn, fn);
    this.queues.set(
      key,
      next.catch(() => undefined),
    );
    return next;
  }
}

function safe(id: string): string {
  return id.replace(/[^\w.-]/g, "_").slice(0, 64) || "anonymous";
}
