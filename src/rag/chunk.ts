/**
 * 切块：按 Markdown 标题切，段落优先、超长再切。
 *
 * 为什么不固定字数滑窗：标题本身就是天然语义边界，按标题切能保住
 * "这一块在讲什么"，回答引用时也能带出章节名，比 500 字盲切可解释得多。
 */

export interface Chunk {
  /** 稳定 id：文档名 + 标题 + 序号，重建索引后不变 */
  id: string;
  doc: string;
  heading: string;
  text: string;
  /** 粗略字符数，用来算平均长度 */
  length: number;
}

const MAX_CHARS = 900;

export function chunkMarkdown(doc: string, raw: string): Chunk[] {
  const lines = raw.split(/\r?\n/);
  const blocks: Array<{ heading: string; lines: string[] }> = [];
  let heading = "（开头）";
  let buf: string[] = [];

  const flush = (): void => {
    const text = buf.join("\n").trim();
    if (text) blocks.push({ heading, lines: [text] });
    buf = [];
  };

  for (const line of lines) {
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      heading = h[2]!.trim();
      continue;
    }
    buf.push(line);
  }
  flush();

  const chunks: Chunk[] = [];
  for (const block of blocks) {
    for (const piece of splitLong(block.lines[0]!)) {
      chunks.push({
        id: `${doc}#${chunks.length}`,
        doc,
        heading: block.heading,
        text: piece,
        length: piece.length,
      });
    }
  }
  return chunks;
}

/** 超长段按空行（段落）累加切开，尽量不切断一句话 */
function splitLong(text: string): string[] {
  if (text.length <= MAX_CHARS) return [text];
  const paras = text.split(/\n\s*\n/);
  const out: string[] = [];
  let cur = "";
  for (const p of paras) {
    if (cur && cur.length + p.length + 2 > MAX_CHARS) {
      out.push(cur.trim());
      cur = "";
    }
    cur = cur ? `${cur}\n\n${p}` : p;
  }
  if (cur.trim()) out.push(cur.trim());
  return out.length > 0 ? out : [text];
}
