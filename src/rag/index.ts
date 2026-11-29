/**
 * 混合检索：精确通道（标识符命中）+ 稀疏通道（BM25）→ RRF 融合 → 启发式重排。
 *
 * 为什么不做纯向量：没有 key 就没有 embedding，编一个假向量等于自欺；
 * 这里把向量留成 adapter 位（VectorChannel），实现了再插进来，融合逻辑不用改。
 *
 * 融合用 RRF 而不是分数加权：BM25 分和余弦分不在一个量纲上，
 * 直接加会被尺度大的通道带偏，RRF 只看排名，最省心。
 */
import { readdir, readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { Bm25Index, tokenize } from "./bm25";
import { chunkMarkdown, type Chunk } from "./chunk";
import { contentHash, outlineOf, type WikiManifest } from "./wiki";

export interface RagHit {
  id: string;
  doc: string;
  heading: string;
  text: string;
  /** 0~1 的可解释综合分：覆盖率为主，精确标识符和 BM25 排名为辅 */
  score: number;
  /** 是否够格当依据注入：coverage 过线，或强标识符命中一半以上 */
  relevant: boolean;
  /** 所属页面（wiki 的检索单元）在本次查询里的排名与分数 */
  pageRank: number;
  pageScore: number;
  /** 该页在封存之后被改过：证据可用，但要提示"可能过期，以原文为准" */
  stale: boolean;
  signals: {
    bm25Rank: number | null;
    bm25Raw: number;
    exact: number;
    strongRate: number;
    coverage: number;
    headingCoverage: number;
  };
}

/** 一页 wiki 的元信息：封存 hash、是否过期、页内小节 */
export interface PageInfo {
  doc: string;
  hash: string;
  /** 该页自上次封存后内容变了 */
  stale: boolean;
  /** 最近一次人工确认（封存）的时间；没封过则为 null */
  sealedAt: string | null;
  outline: string[];
}

/** 整页读的结果：页面优先模式的返回形态 */
export interface PageHit extends PageInfo {
  pageScore: number;
  /** 页内最相关的一节（给"只读页但要定位"的场合） */
  section: RagHit | null;
  text: string;
}

export interface LoadOptions {
  /** 页面封存清单（见 wiki.ts）：用来判定 stale */
  manifest?: WikiManifest;
}

export interface SearchOptions {
  topK?: number;
  /** 进融合的候选数，默认 topK*3，给重排留余量 */
  candidateK?: number;
}

/** 覆盖率门槛：query 里至少三成词真的出现在这块里，才算"在讲这件事" */
export const RELEVANT_COVERAGE = 0.28;

/** 从 query 里摘出"必须原样出现"的标识符：英文词、数字、带引号的短语 */
export function exactTerms(query: string): string[] {
  const terms: string[] = [];
  const quoted = /["「"]([^"」"]{2,})["」"]/g;
  let m: RegExpExecArray | null;
  while ((m = quoted.exec(query)) !== null) terms.push(m[1]!);

  const latin = /[A-Za-z][A-Za-z0-9._-]{2,}|\d{2,}/g;
  while ((m = latin.exec(query)) !== null) terms.push(m[0]);
  return [...new Set(terms.map((t) => t.trim()).filter(Boolean))];
}

/**
 * "强标识符"：类名、配置项、错误码、型号这类高区分度词。
 * React 这种常见技术词不算 —— 否则"帮我写个 React 组件"会把架构文档捞出来。
 */
export function isStrongTerm(term: string): boolean {
  return /\d/.test(term) || /[-_.]/.test(term) || term.length >= 6;
}

export class RagIndex {
  private chunks: Chunk[] = [];
  private byId = new Map<string, Chunk>();
  private bm25 = new Bm25Index();
  private loadedDocs = 0;
  /** 导航页（index.md）：只当"结构先行"的路由入口，不参与检索打分 */
  private navText = "";
  private pages = new Map<string, PageInfo>();
  private rawByDoc = new Map<string, string>();

  get size(): number {
    return this.chunks.length;
  }

  get docs(): number {
    return this.loadedDocs;
  }

  /** 结构先行：先拿目录，再读页——直接对整库提问更贵也更糊 */
  structure(): { docs: string[]; nav: string; pages: PageInfo[] } {
    const docs = [...new Set(this.chunks.map((c) => c.doc))];
    return { docs, nav: this.navText, pages: [...this.pages.values()] };
  }

  /** 页面封存信息：stale 的页要重编，structure 接口和前端都读这个 */
  pageList(): PageInfo[] {
    return [...this.pages.values()];
  }

  async loadDir(dir: string, opts: LoadOptions = {}): Promise<void> {
    const files = (await readdir(dir)).filter((f) => extname(f) === ".md").sort();
    const pages: Array<{ doc: string; raw: string }> = [];
    for (const f of files) {
      const raw = await readFile(join(dir, f), "utf8");
      if (raw.trim().length < 40) continue;
      pages.push({ doc: f, raw });
    }
    this.applyPages(pages, files.length, opts);
  }

  /** 测试用：直接喂文本，不走磁盘 */
  loadTexts(texts: Array<{ doc: string; raw: string }>, opts: LoadOptions = {}): void {
    this.applyPages(texts, texts.length, opts);
  }

  private applyPages(pages: Array<{ doc: string; raw: string }>, docs: number, opts: LoadOptions): void {
    const chunks: Chunk[] = [];
    this.pages = new Map();
    this.rawByDoc = new Map();
    this.navText = "";
    for (const p of pages) {
      if (p.doc === "index.md") {
        this.navText = p.raw;
        continue;
      }
      chunks.push(...chunkMarkdown(p.doc, p.raw));
      this.rawByDoc.set(p.doc, p.raw);
      const hash = contentHash(p.raw);
      const seal = opts.manifest?.[p.doc];
      this.pages.set(p.doc, {
        doc: p.doc,
        hash,
        // 没封过 → 不算过期（clone 下来默认全 fresh）；封过且 hash 变了 → 过期
        stale: seal ? seal.hash !== hash : false,
        sealedAt: seal?.sealedAt ?? null,
        outline: outlineOf(p.raw),
      });
    }
    this.setChunks(chunks, docs);
    this.loadedDocs = this.pages.size;
  }

  private setChunks(chunks: Chunk[], docs: number): void {
    this.chunks = chunks;
    this.byId = new Map(chunks.map((c) => [c.id, c]));
    this.bm25.build(chunks.map((c) => ({ id: c.id, text: `${c.heading}\n${c.text}` })));
    this.loadedDocs = docs;
  }

  search(query: string, opts: SearchOptions = {}): RagHit[] {
    const q = query.trim();
    if (!q || this.chunks.length === 0) return [];

    const topK = Math.min(Math.max(opts.topK ?? 3, 1), 10);
    const candidateK = Math.min(Math.max(opts.candidateK ?? topK * 3, topK), this.chunks.length);

    // 通道一：精确命中（标识符、引号短语）—— 订单号、类名这类，向量永远查不准
    const terms = exactTerms(q);
    const strongTerms = terms.filter(isStrongTerm);
    const exactHits: Array<{ id: string; n: number; strong: number }> = [];
    if (terms.length > 0) {
      for (const c of this.chunks) {
        const hay = `${c.heading}\n${c.text}`.toLowerCase();
        const matched = terms.filter((t) => hay.includes(t.toLowerCase()));
        if (matched.length > 0) {
          exactHits.push({
            id: c.id,
            n: matched.length,
            strong: strongTerms.filter((t) => hay.includes(t.toLowerCase())).length,
          });
        }
      }
    }
    const exactRanked = exactHits.sort((a, b) => b.n - a.n).slice(0, candidateK);

    // 通道二：BM25
    const bmHits = this.bm25.search(q, candidateK);

    // 融合：RRF 只看排名（BM25 分和余弦分不同量纲，直接加会被尺度大的带偏）
    const RRF_K = 10;
    const fused = new Map<string, number>();
    const add = (id: string, rank: number): void => {
      fused.set(id, (fused.get(id) ?? 0) + 1 / (RRF_K + rank));
    };
    exactRanked.forEach((h, i) => add(h.id, i + 1));
    bmHits.forEach((h, i) => add(h.id, i + 1));

    const qTokens = new Set(tokenize(q));
    const bmRankById = new Map(bmHits.map((h, i) => [h.id, i + 1]));
    const bmRawById = new Map(bmHits.map((h) => [h.id, h.score]));
    const exactById = new Map(exactRanked.map((h) => [h.id, h]));

    type PartialHit = Omit<RagHit, "pageRank" | "pageScore">;
    const candidates: PartialHit[] = [...fused.entries()].map(([id, rrf]) => {
      const c = this.byId.get(id)!;
      const docTokens = tokenize(`${c.heading}\n${c.text}`);
      const covered = new Set<string>();
      for (const t of docTokens) if (qTokens.has(t)) covered.add(t);
      const coverage = qTokens.size > 0 ? covered.size / qTokens.size : 0;

      // 标题命中单独算：标题是这一节的"主题句"，比正文里顺带提一句更有指向性
      const headTokens = new Set(tokenize(c.heading));
      let headHit = 0;
      for (const t of qTokens) if (headTokens.has(t)) headHit += 1;
      const headingCoverage = qTokens.size > 0 ? headHit / qTokens.size : 0;

      const e = exactById.get(id);
      const strongRate = strongTerms.length > 0 && e ? e.strong / strongTerms.length : 0;
      const bmRaw = bmRawById.get(id) ?? 0;
      const bmNorm = bmRaw / (bmRaw + 2);
      const rrfNorm = Math.min(1, rrf / 0.16);

      // 可解释加权：覆盖率是主信号（"在讲这件事"），强标识符和 BM25 排名做加成
      const raw = coverage * 0.5 + headingCoverage * 0.2 + strongRate * 0.2 + rrfNorm * 0.05 + bmNorm * 0.05;
      // 过期页轻降权 0.9：过期不等于错，不能直接排除；10% 只够在分数接近时让位
      const stale = this.pages.get(c.doc)?.stale ?? false;
      const score = Number((raw * (stale ? 0.9 : 1)).toFixed(4));

      return {
        id,
        doc: c.doc,
        heading: c.heading,
        text: c.text,
        score,
        relevant: coverage >= RELEVANT_COVERAGE || strongRate >= 0.5,
        stale,
        signals: {
          bm25Rank: bmRankById.get(id) ?? null,
          bm25Raw: Number(bmRaw.toFixed(3)),
          exact: e ? e.n : 0,
          strongRate: Number(strongRate.toFixed(2)),
          coverage: Number(coverage.toFixed(2)),
          headingCoverage: Number(headingCoverage.toFixed(2)),
        },
      };
    });

    // 页面优先：wiki 的检索单元是页面，不是块。
    // 同一页的块聚在一起排（页面最高分决定它的位次），避免 answer 拼出三段同一页、
    // 却漏掉另一页的关键一节。
    const pageBest = new Map<string, number>();
    for (const c of candidates) {
      pageBest.set(c.doc, Math.max(pageBest.get(c.doc) ?? 0, c.score));
    }
    const scored = candidates
      .map((c) => ({ ...c, pageScore: Number((pageBest.get(c.doc) ?? c.score).toFixed(4)) }))
      .sort((a, b) => b.pageScore - a.pageScore || b.score - a.score);

    // 轮流取页：先保证每页出一节，名额还有剩再补各页第二块。
    // 一条 query 命中同一页三节，信息是重复的；三页各一节才是真的覆盖。
    const groups = new Map<string, typeof scored>();
    for (const c of scored) {
      const g = groups.get(c.doc) ?? [];
      g.push(c);
      groups.set(c.doc, g);
    }
    const pageOrder = [...groups.keys()];
    const picked: typeof scored = [];
    for (let round = 0; picked.length < topK; round += 1) {
      let added = false;
      for (const doc of pageOrder) {
        const g = groups.get(doc)!;
        if (round < g.length && picked.length < topK) {
          picked.push(g[round]!);
          added = true;
        }
      }
      if (!added) break;
    }

    const pageRank = new Map<string, number>();
    for (const doc of pageOrder) pageRank.set(doc, pageRank.size + 1);
    return picked.map((c) => ({ ...c, pageRank: pageRank.get(c.doc) ?? 1 }));
  }

  /**
   * 整页读：口径类问题的正确打法。
   * 先按块算出页面分（复用手写权重），再按页取 topN，回整页原文 + 页内最相关的一节。
   * 整页给模型，是为了让它看到"这一页的上下文"，而不是被切走的 400 字。
   */
  searchPages(query: string, topPages = 1, maxChars = 1400): PageHit[] {
    const hits = this.search(query, { topK: Math.max(topPages * 3, 3), candidateK: 10 });
    if (hits.length === 0) return [];

    const best = new Map<string, RagHit>();
    for (const h of hits) {
      const cur = best.get(h.doc);
      if (!cur || h.score > cur.score) best.set(h.doc, h);
    }
    return [...best.entries()]
      .map(([doc, section]) => {
        const info = this.pages.get(doc);
        return {
          doc,
          hash: info?.hash ?? "",
          stale: info?.stale ?? false,
          sealedAt: info?.sealedAt ?? null,
          outline: info?.outline ?? [],
          pageScore: section.pageScore,
          section,
          text: (this.rawByDoc.get(doc) ?? section.text).slice(0, maxChars),
        };
      })
      .sort((a, b) => b.pageScore - a.pageScore)
      .slice(0, Math.max(topPages, 1));
  }
}
