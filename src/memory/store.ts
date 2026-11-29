/**
 * 存储层：只经接口读写，上层不碰文件系统。
 * 本期用文件实现（不引 Redis），并发写用 per-file 串行队列兜住。
 *
 * v3 变化：
 *   - 同 key 写入不再原地覆盖，改版本化（旧记录标 supersededById）；
 *   - 新增 retrieveFacts：先 tags 硬过滤，再按「置信度×衰减×使用频率」打分，top_k 限 3；
 *   - 新增决策层读写；知识层由决策层的 approved 子集派生，不单独存（避免两处写、两处漂移）。
 */
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  emptySummary,
  isFactActive,
  type DecisionRecord,
  type EpisodicSummary,
  type Fact,
  type MemorySnapshot,
  type Turn,
} from "./types";
import { scoreFact } from "./score";

/** 人工编辑一条记忆时允许动的字段 */
export interface FactPatch {
  value?: string;
  confidence?: number;
  pinned?: boolean;
  tags?: string[];
  ttlDays?: number;
}

export interface RetrieveOptions {  /** 硬过滤维度：只有 tags 有交集的记录才参与打分 */
  tags?: string[];
  /** 返回条数，默认 3，硬上限 5（宁可少给不给错） */
  limit?: number;
  minConfidence?: number;
  now?: number;
}

export interface MemoryStore {
  read(userId: string, sessionId: string): Promise<MemorySnapshot>;
  appendTurn(userId: string, sessionId: string, turn: Turn): Promise<void>;
  writeSummary(userId: string, sessionId: string, summary: EpisodicSummary): Promise<void>;
  upsertFacts(userId: string, facts: Fact[]): Promise<Fact[]>;
  readFacts(userId: string): Promise<Fact[]>;
  retrieveFacts(userId: string, options?: RetrieveOptions): Promise<Fact[]>;
  recordFactUsage(userId: string, keys: string[]): Promise<void>;
  deleteFact(userId: string, key: string): Promise<boolean>;
  /** 设置页里人工改一条：改 value 走版本化，只改 pinned/tags/置信度是元数据修正，原地改 */
  patchFact(userId: string, key: string, patch: FactPatch): Promise<Fact | null>;
  /** 所有仍然生效的偏好（设置页要全量，和聊天用的 retrieveFacts 不是一回事） */
  listActiveFacts(userId: string): Promise<Fact[]>;
  appendDecision(userId: string, decision: DecisionRecord): Promise<void>;
  readDecisions(userId: string, limit?: number): Promise<DecisionRecord[]>;
  /** 知识层 = 决策层里 outcome=approved 的子集，派生不单存 */
  readKnowledge(userId: string, limit?: number): Promise<DecisionRecord[]>;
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

const DECISION_KEEP = 50;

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
      // 护栏：轮次上限 30 只做硬上限，真正的压缩由 token 水位决定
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

        // 语义重复检查只看 active 记录，避免被历史版本误判
        const similar = existing.find(
          (f) =>
            !f.supersededById &&
            f.key !== incoming.key &&
            isDuplicate(f.value, incoming.value),
        );
        if (similar) continue;

        const actives = existing.filter((f) => f.key === incoming.key && !f.supersededById);
        const current = actives[actives.length - 1];

        if (!current) {
          const created: Fact = { ...incoming, version: incoming.version ?? 1 };
          existing.push(created);
          written.push(created);
          continue;
        }

        // 值没变：只刷新使用痕迹，不产生新版本（避免记忆膨胀）
        if (normalize(current.value) === normalize(incoming.value)) {
          current.hitCount += 1;
          current.updatedAt = incoming.updatedAt;
          written.push(current);
          continue;
        }

        // 值变了：版本化，旧记录留痕不删
        const nextVersion = (current.version ?? 1) + 1;
        const newId = `${incoming.key}@v${nextVersion}`;
        current.supersededById = newId;
        const next: Fact = {
          ...incoming,
          version: nextVersion,
          previousValue: current.value,
        };
        existing.push(next);
        written.push(next);
      }

      await this.writeJson(file, existing);
      return written;
    });
  }

  async retrieveFacts(userId: string, options: RetrieveOptions = {}): Promise<Fact[]> {
    const all = await this.readFacts(userId);
    const now = options.now ?? Date.now();
    const limit = Math.min(Math.max(options.limit ?? 3, 1), 5);
    const minConfidence = options.minConfidence ?? 0.7;
    const wanted = (options.tags ?? []).filter(Boolean);

    const active = all.filter((f) => isFactActive(f, now));
    // 第一步永远是硬过滤：给了 tags 就要求交集，不让"相似但无关"混进来
    const filtered =
      wanted.length === 0
        ? active
        : active.filter((f) => (f.tags ?? []).some((t) => wanted.includes(t)));

    return filtered
      .filter((f) => f.confidence >= minConfidence || f.pinned)
      .map((f) => ({ f, score: scoreFact(f, now) }))
      .sort(
        (a, b) =>
          Number(Boolean(b.f.pinned)) - Number(Boolean(a.f.pinned)) || b.score - a.score,
      )
      .slice(0, limit)
      .map((x) => x.f);
  }

  async recordFactUsage(userId: string, keys: string[]): Promise<void> {
    if (keys.length === 0) return;
    const file = this.factsPath(userId);
    await this.serialize(file, async () => {
      const existing = await this.readFacts(userId);
      let changed = false;
      for (const f of existing) {
        if (f.supersededById || !keys.includes(f.key)) continue;
        f.hitCount += 1;
        f.lastUsedAt = new Date().toISOString();
        changed = true;
      }
      if (changed) await this.writeJson(file, existing);
    });
  }

  async deleteFact(userId: string, key: string): Promise<boolean> {    const file = this.factsPath(userId);
    return this.serialize(file, async () => {
      const existing = await this.readFacts(userId);
      const rest = existing.filter((f) => f.key !== key);
      if (rest.length === existing.length) return false;
      await this.writeJson(file, rest);
      return true;
    });
  }

  async listActiveFacts(userId: string): Promise<Fact[]> {
    const all = await this.readFacts(userId);
    return all.filter((f) => isFactActive(f));
  }

  async patchFact(userId: string, key: string, patch: FactPatch): Promise<Fact | null> {
    const file = this.factsPath(userId);
    return this.serialize(file, async () => {
      const existing = await this.readFacts(userId);
      const actives = existing.filter((f) => f.key === key && !f.supersededById);
      const current = actives[actives.length - 1];
      if (!current) return null;

      const now = new Date().toISOString();
      const nextValue = patch.value?.trim();

      // 改内容 = 产生新版本，旧记录留痕；只改元数据就原地动，不制造无意义版本
      if (nextValue && normalize(nextValue) !== normalize(current.value)) {
        const nextVersion = (current.version ?? 1) + 1;
        current.supersededById = `${key}@v${nextVersion}`;
        current.updatedAt = now;
        // 注意：不能 {...current} 复制 —— 旧记录刚被标了 supersededById，
        // 复制过来新版本自己也会被当成历史，一改就查不到了。
        const next: Fact = {
          key: current.key,
          value: nextValue,
          confidence: patch.confidence ?? current.confidence,
          source: current.source,
          updatedAt: now,
          hitCount: 0,
          version: nextVersion,
          previousValue: current.value,
        };
        if (patch.pinned !== undefined) next.pinned = patch.pinned;
        else if (current.pinned) next.pinned = true;
        if (patch.tags !== undefined) next.tags = patch.tags;
        else if (current.tags) next.tags = current.tags;
        if (patch.ttlDays !== undefined) next.ttlDays = patch.ttlDays;
        else if (current.ttlDays !== undefined) next.ttlDays = current.ttlDays;
        existing.push(next);
        await this.writeJson(file, existing);
        return next;
      }

      if (patch.confidence !== undefined) current.confidence = patch.confidence;
      if (patch.pinned !== undefined) current.pinned = patch.pinned;
      if (patch.tags !== undefined) current.tags = patch.tags;
      if (patch.ttlDays !== undefined) current.ttlDays = patch.ttlDays;
      current.updatedAt = now;
      await this.writeJson(file, existing);
      return current;
    });
  }

  async appendDecision(userId: string, decision: DecisionRecord): Promise<void> {
    const file = this.decisionsPath(userId);
    await this.serialize(file, async () => {
      const existing = await this.readDecisionsRaw(userId);
      existing.push(decision);
      const kept = existing.slice(-DECISION_KEEP);
      await this.writeJson(file, kept);
    });
  }

  async readDecisions(userId: string, limit = 5): Promise<DecisionRecord[]> {
    const all = await this.readDecisionsRaw(userId);
    return all.slice(-Math.max(1, limit)).reverse();
  }

  async readKnowledge(userId: string, limit = 5): Promise<DecisionRecord[]> {
    const all = await this.readDecisionsRaw(userId);
    return all
      .filter((d) => d.outcome === "approved")
      .slice(-Math.max(1, limit))
      .reverse();
  }

  private async readDecisionsRaw(userId: string): Promise<DecisionRecord[]> {
    const file = this.decisionsPath(userId);
    try {
      const raw = await readFile(file, "utf8");
      const parsed = JSON.parse(raw) as DecisionRecord[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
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

  private decisionsPath(userId: string): string {
    return join(this.root, safe(userId), "decisions.json");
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
