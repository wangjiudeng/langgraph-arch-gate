/**
 * BM25：稀疏检索通道。中文用 2-gram，英文/数字按词。
 *
 * 不引 embedding 的理由：本项目零配置能跑，向量通道现在只有接口没实现
 * （见 README 已知边界）。BM25 在"术语、错误码、型号、类名"这类查询上本来就比
 * 纯向量准，正好补上向量最弱的那一块。
 */

export interface Bm25Doc {
  id: string;
  text: string;
}

export interface Bm25Hit {
  id: string;
  score: number;
}

const K1 = 1.5;
const B = 0.75;

export function tokenize(input: string): string[] {
  const lower = input.toLowerCase();
  const tokens: string[] = [];
  const latin = /[a-z0-9][a-z0-9._-]+/g;
  let m: RegExpExecArray | null;
  while ((m = latin.exec(lower)) !== null) tokens.push(m[0]);

  const cjk = /[\u4e00-\u9fa5]+/g;
  while ((m = cjk.exec(lower)) !== null) {
    const s = m[0];
    if (s.length === 1) {
      tokens.push(s);
      continue;
    }
    for (let i = 0; i + 1 < s.length; i += 1) tokens.push(s.slice(i, i + 2));
  }
  return tokens;
}

export class Bm25Index {
  private readonly docs: Bm25Doc[] = [];
  private readonly tf: Array<Map<string, number>> = [];
  private readonly dl: number[] = [];
  private readonly df = new Map<string, number>();
  private avgdl = 0;

  build(docs: Bm25Doc[]): void {
    this.docs.length = 0;
    this.tf.length = 0;
    this.dl.length = 0;
    this.df.clear();

    for (const d of docs) {
      this.docs.push(d);
      const tokens = tokenize(d.text);
      const freq = new Map<string, number>();
      for (const t of tokens) freq.set(t, (freq.get(t) ?? 0) + 1);
      this.tf.push(freq);
      this.dl.push(tokens.length);
      for (const t of freq.keys()) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    }
    const total = this.dl.reduce((a, b) => a + b, 0);
    this.avgdl = this.docs.length > 0 ? total / this.docs.length : 0;
  }

  search(query: string, limit = this.docs.length): Bm25Hit[] {
    const qTokens = tokenize(query);
    if (qTokens.length === 0 || this.docs.length === 0) return [];
    const n = this.docs.length;
    const hits: Bm25Hit[] = [];

    for (let i = 0; i < n; i += 1) {
      let score = 0;
      const freq = this.tf[i]!;
      const len = this.dl[i]!;
      for (const q of qTokens) {
        const f = freq.get(q);
        if (!f) continue;
        const df = this.df.get(q) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += idf * (f * (K1 + 1)) / (f + K1 * (1 - B + (B * len) / (this.avgdl || 1)));
      }
      if (score > 0) hits.push({ id: this.docs[i]!.id, score });
    }

    return hits.sort((a, b) => b.score - a.score).slice(0, limit);
  }
}
