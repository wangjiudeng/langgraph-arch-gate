/**
 * 全局状态：在节点之间流转的那张纸。
 * 只定义「是什么」，不定义「怎么算」——算法在节点里。
 */
import { Annotation } from "@langchain/langgraph";
import type { Approval } from "./types";
import type { ReactDecision, ReactStep } from "../graph/react/decider";
import type { WriteRequest } from "../tools/write";

export const ArchState = Annotation.Root({
  requirement: Annotation<string>(),
  files: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  stack: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  risks: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  plan: Annotation<string>({ reducer: (_a, b) => b, default: () => "" }),
  revision: Annotation<number>({ reducer: (_a, b) => b, default: () => 0 }),
  decision: Annotation<Approval | null>({ reducer: (_a, b) => b, default: () => null }),

  // —— ReAct 调研段：Agent 自己决定查什么，查到的观察落在这里 ——
  investigation: Annotation<ReactStep[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  findings: Annotation<string[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  pending: Annotation<ReactDecision | null>({ reducer: (_a, b) => b, default: () => null }),
  reactDone: Annotation<boolean>({ reducer: (_a, b) => b, default: () => false }),
  reactSummary: Annotation<string>({ reducer: (_a, b) => b, default: () => "" }),
  /** Agent 想改现有页的申请单：只收集，不执行，等人放行 */
  pendingWrites: Annotation<WriteRequest[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
});

export type State = typeof ArchState.State;
