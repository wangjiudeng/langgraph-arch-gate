/**
 * 编排层：只负责"把节点连成图"，不写业务。
 * 节点是纯函数，边是纯判断，装配集中在这里。
 */
import { StateGraph, START, END } from "@langchain/langgraph";
import { ArchState } from "../domain/state";
import { scanNode } from "./nodes/scan";
import { createArchitectNode, type ProviderSource } from "./nodes/architect";
import { gateNode } from "./nodes/gate";
import { checkNode } from "./nodes/check";
import { applyNode } from "./nodes/apply";
import { reviseNode } from "./nodes/revise";
import { routeAfterGate } from "./edges";
import { createCheckpointer, type CheckpointerKind } from "../infra/checkpointer";
import { buildInvestigate } from "./react/subgraph";
import { RuleDecider, type Decider } from "./react/decider";
import type { StopInfo } from "./react/subgraph";
import { createTools, type Tool, type ToolContext } from "../tools";


export interface BuildOptions {
  checkpointer?: CheckpointerKind;
  /** 只读工具集；默认给五个内置工具 */
  tools?: Tool[];
  /** 决策器：默认规则（零 Key 可跑），有 Key 时换成 LlmDecider */
  decider?: Decider;
  /** ReAct 步数上限，默认 6 */
  maxReactSteps?: number;
  /** 知识库检索：注入了 search_docs 才是真查（CLI/server 各自把 RagIndex 接进来） */
  searchDocs?: ToolContext["searchDocs"];
  /** 真模型：有它 architect 才"自己写方案"，否则走规则模板 */
  provider?: ProviderSource;
  /** 刹车触发回调：指标层用它记「超步死循环」这一类失败 */
  onReactStop?: (info: StopInfo) => void;
}

export function buildGraph(options: BuildOptions = {}) {
  // ReAct 子图：Agent 自己决定查什么，查够了才进 architect
  const investigate = buildInvestigate({
    tools: options.tools ?? createTools({ searchDocs: options.searchDocs }),
    decider: options.decider ?? new RuleDecider(),
    maxSteps: options.maxReactSteps ?? 6,
    onStop: options.onReactStop,
  });

  const graph = new StateGraph(ArchState)
    .addNode("scan", scanNode)
    .addNode("investigate", investigate)
    .addNode("architect", createArchitectNode(options.provider))
    .addNode("check", checkNode)
    .addNode("gate", gateNode)
    .addNode("apply", applyNode)
    .addNode("revise", reviseNode)
    .addEdge(START, "scan")
    .addEdge("scan", "investigate")
    .addEdge("investigate", "architect")
    .addEdge("architect", "check")
    .addEdge("check", "gate")
    .addConditionalEdges("gate", routeAfterGate, { apply: "apply", revise: "revise" })
    .addEdge("revise", "architect")
    .addEdge("apply", END);

  return graph.compile({ checkpointer: createCheckpointer(options.checkpointer) });
}
