/**
 * 意图分流：同一个知识库，不同问法该走不同的层。
 *
 * - 口径/设计/取舍类 → 读整页（wiki 的优势就是"一页讲完一件事"，切块反而丢上下文）
 * - 标识符/报错/版本类 → 走块检索（工单号、堆栈这种页面里根本没有）
 * - 两者都有 / 判断不了 → 混合（页面给结论，块给证据）
 *
 * 这条分流是"知道 wiki 和检索各自擅长什么"的唯一可证物，所以规则要可解释，
 * 别用一个小模型去分类——面试时被问"为什么是这三档"要能当场答。
 */
export type RagMode = "page" | "chunk" | "both";

export interface RagRoute {
  mode: RagMode;
  reason: string;
}

/**
 * 精确标识符：数字、版本号、文件名、端口、报错词、CamelCase 类名
 * —— 这些只可能在原文里，页面未必写全。
 *
 * 注意不把纯大写缩写（RAG / SSE / KG）算进来：它们是主题词，不是标识符，
 * 否则"RAG 的优缺点"会被当成"去查原文"，其实该读整页。
 */
const IDENT =
  /\b[\w.-]*\d[\w.-]*\b|[a-z][A-Z]|Error|Exception|stack\s?trace|堆栈|报错|日志|端口|port|\.(ts|js|json|yml|yaml|log|md)\b/;

/** 设计/口径词汇：问的是"为什么这么定"，不是"哪一行写着" */
const DESIGN = /为什么|为啥|怎么设计|怎么实现|设计|口径|区别|差别|差异|取舍|权衡|架构|原则|边界|策略|方案|对比|优缺点|适不适合|该不该|什么时候用/;

export function classifyRagMode(query: string): RagRoute {
  const q = query.trim();
  if (!q) return { mode: "both", reason: "空 query" };

  const ident = IDENT.test(q);
  const design = DESIGN.test(q);

  if (ident && design) return { mode: "both", reason: "既有标识符又有设计意图 → 页面结论 + 原文证据" };
  if (ident) return { mode: "chunk", reason: "含标识符/报错/版本号 → 原文才查得到" };
  if (design) return { mode: "page", reason: "问的是口径与取舍 → 整页读比切块准" };
  return { mode: "both", reason: "判断不了 → 默认混合" };
}
