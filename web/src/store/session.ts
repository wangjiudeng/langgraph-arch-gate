/**
 * 会话状态：一个 reactive 单例，组件只读它、只调动作。
 * 事件进来先过 registry，再改状态——渲染逻辑不写在流解析里。
 */
import { reactive } from "vue";
import { dispatch, register } from "../events/registry";
import { postStream } from "../api/sse";

export interface ChatMessage {
  id: string;
  role: "user" | "assistant";
  text: string;
  streaming: boolean;
}

export interface GateState {
  threadId: string;
  plan: string;
  revision: number;
  items: Array<{ id: string; label: string }>;
  status: "pending" | "submitting" | "approved" | "rejected" | "closed";
  comment: string;
  error?: string;
}

export interface FactView {
  key: string;
  value: string;
  confidence: number;
  version?: number;
  pinned?: boolean;
  tags?: string[];
  source?: string;
  updatedAt?: string;
}

/** 设置页里的模型配置（永远不含明文 key） */
export interface SettingsView {
  llm: {
    provider: "auto" | "openai-compat" | "mock";
    baseUrl: string;
    model: string;
    timeoutMs: number;
    hasKey: boolean;
    keyMasked: string;
  };
  active: { provider: string; model: string };
}

/** RAG 命中：只在检索到够格的片段时才出现 */
export interface WriteRequestView {
  id: string;
  doc: string;
  section: string;
  reason: string;
  diff: string;
  status?: "pending" | "submitting" | "approved" | "rejected";
  error?: string;
}

export interface ReactStepView {
  step: number;
  tool: string;
  input: string;
  thought: string;
  ok: boolean;
}

export interface RagView {
  doc: string;
  heading: string;
  score: number;
  injected: number;
  /** 本轮走的分支：整页（口径类）/ 页内一节（证据类）/ 混合 */
  mode?: "page" | "chunk" | "both";
  /** 该页封存后被改过，可能过期 */
  stale?: boolean;
}

/** 任务状态：结构化的一层，和摘要分开展示 */
export interface TaskStateView {
  phase: string;
  goal: string;
  progress: string[];
  blockedBy?: string;
  pendingApprovals: number;
}

/** 决策层 / 知识层的一条 */
export interface DecisionView {
  id?: string;
  outcome: "approved" | "rejected";
  solution: string;
  assumptions: string[];
  knowledge?: boolean;
}

/** 记忆指标：命中率 / 无关注入率 */
export interface MemoryStatView {
  injected: number;
  pinned: number;
  hit: number;
  wasted: number;
  hitRate: number;
  wasteRate: number;
  tags: string[];
}

export const state = reactive({
  sessionId: `web-${Date.now().toString(36)}`,
  messages: [] as ChatMessage[],
  route: null as null | { label: string; confidence: number; low: boolean; reason: string },
  gate: null as GateState | null,
  facts: [] as FactView[],
  summary: null as null | { goal: string; decisions: string[]; open: string[]; files: string[] },
  taskState: null as TaskStateView | null,
  decisions: [] as DecisionView[],
  memory: null as MemoryStatView | null,
  rag: null as RagView | null,
  react: null as null | { steps: ReactStepView[]; summary: string },
  pendingWrites: [] as WriteRequestView[],
  usage: null as null | { level: string; ratio: number; total: number; budget: number; steps: string[] },
  connected: false,
  sending: false,
  lastError: "",
  provider: "unknown",

  // 设置页：模型配置 + 全量长期记忆
  settingsOpen: false,
  settings: null as SettingsView | null,
  allFacts: [] as FactView[],
  settingsNotice: "",
});

let seqInRun = 0;

function uid(): string {
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

function lastAssistant(): ChatMessage | undefined {
  for (let i = state.messages.length - 1; i >= 0; i -= 1) {
    const m = state.messages[i];
    if (m && m.role === "assistant") return m;
  }
  return undefined;
}

/* ---------- 事件渲染器（唯一的"事件 → 状态"映射处） ---------- */

register("session", (data) => {
  state.connected = true;
  if (typeof data.threadId === "string") state.sessionId = data.threadId;
});

register("route", (data) => {
  state.route = {
    label: String(data.label ?? ""),
    confidence: Number(data.confidence ?? 0),
    low: Boolean(data.low),
    reason: String(data.reason ?? ""),
  };
  if (state.route.label === "task") {
    const m = lastAssistant();
    if (m && m.text === "") m.text = "正在扫描仓库、产出架构方案…";
  }
});

register("text-delta", (data) => {
  const m = lastAssistant();
  if (!m) return;
  const delta = String(data.delta ?? "");
  m.text = m.text.startsWith("正在扫描仓库") ? delta : m.text + delta;
  m.streaming = true;
});

register("tool", (data) => {
  const m = lastAssistant();
  if (!m) return;
  const name = String(data.name ?? "tool");
  const status = String(data.status ?? "running");
  m.text += `\n\n[工具] ${name} · ${status}`;
});

register("gate", (data) => {
  const threadId = String(data.threadId ?? state.sessionId);
  state.gate = {
    threadId,
    plan: String(data.plan ?? ""),
    revision: Number(data.revision ?? 0),
    items: Array.isArray(data.items) ? (data.items as GateState["items"]) : [],
    status: "pending",
    comment: "",
  };
  state.sending = false;
  const m = lastAssistant();
  if (m) {
    m.streaming = false;
    if (m.text.startsWith("正在扫描仓库")) m.text = "方案已就绪，等待你确认。";
  }
});

register("memory", (data) => {
  const written = Array.isArray(data.written) ? (data.written as FactView[]) : [];
  for (const f of written) {
    const hit = state.facts.find((x) => x.key === f.key);
    if (hit) hit.value = f.value;
    else state.facts.push(f);
  }
});

/* v1.3：任务状态与决策层各走各的事件，面板分层渲染 */
/** Agent 的写申请：只显示，不落盘，等用户点放行 */
register("write-request", (data) => {
  const items = Array.isArray(data.items) ? (data.items as WriteRequestView[]) : [];
  state.pendingWrites = items.map((x) => ({ ...x, status: "pending" as const }));
});

/** ReAct 自查过程：Agent 每一步调了什么工具、为什么 */
register("react", (data) => {
  const steps = Array.isArray(data.steps) ? (data.steps as ReactStepView[]) : [];
  state.react = { steps, summary: String(data.summary ?? "") };
});

register("rag", (data) => {
  state.rag = {
    doc: String(data.doc ?? ""),
    heading: String(data.heading ?? ""),
    score: Number(data.score ?? 0),
    injected: Number(data.injected ?? 0),
    mode: (data.mode as RagView["mode"]) ?? undefined,
    stale: Boolean(data.stale),
  };
});

register("task-state", (data) => {
  state.taskState = {
    phase: String(data.phase ?? "idle"),
    goal: String(data.goal ?? ""),
    progress: Array.isArray(data.progress) ? (data.progress as string[]) : [],
    blockedBy: typeof data.blockedBy === "string" ? data.blockedBy : undefined,
    pendingApprovals: Number(data.pendingApprovals ?? 0),
  };
});

register("decision", (data) => {
  const record: DecisionView = {
    id: typeof data.id === "string" ? data.id : undefined,
    outcome: data.outcome === "rejected" ? "rejected" : "approved",
    solution: String(data.solution ?? ""),
    assumptions: Array.isArray(data.assumptions) ? (data.assumptions as string[]) : [],
    knowledge: Boolean(data.knowledge),
  };
  state.decisions.unshift(record);
  if (state.taskState) {
    state.taskState.phase = record.outcome === "approved" ? "done" : "gating";
    state.taskState.pendingApprovals = record.outcome === "approved" ? 0 : 1;
  }
});

register("done", (data) => {
  state.sending = false;
  state.connected = false;

  // 检索信息：本次真的注入了，done 里也补一份（rag 事件可能因为断流丢了）
  const rag = data.rag as
    | {
        injected?: number;
        mode?: RagView["mode"];
        stale?: boolean;
        top?: { doc?: string; heading?: string; score?: number } | null;
      }
    | undefined;
  if (rag && typeof rag.injected === "number") {
    state.rag = rag.top?.doc
      ? {
          doc: String(rag.top.doc),
          heading: String(rag.top.heading ?? ""),
          score: Number(rag.top.score ?? 0),
          injected: rag.injected,
          mode: rag.mode,
          stale: Boolean(rag.stale),
        }
      : null;
  }
  const usage = data.usage as
    | { level?: string; ratio?: number; total?: number; budget?: number; steps?: string[] }
    | undefined;
  if (usage?.level) {
    state.usage = {
      level: usage.level,
      ratio: Number(usage.ratio ?? 0),
      total: Number(usage.total ?? 0),
      budget: Number(usage.budget ?? 0),
      steps: Array.isArray(usage.steps) ? usage.steps : [],
    };
  }
  const memory = data.memory as
    | { injected?: number; pinned?: number; hit?: number; wasted?: number; hitRate?: number; wasteRate?: number; tags?: string[] }
    | undefined;
  if (typeof memory?.injected === "number") {
    state.memory = {
      injected: memory.injected,
      pinned: Number(memory.pinned ?? 0),
      hit: Number(memory.hit ?? 0),
      wasted: Number(memory.wasted ?? 0),
      hitRate: Number(memory.hitRate ?? 0),
      wasteRate: Number(memory.wasteRate ?? 0),
      tags: Array.isArray(memory.tags) ? memory.tags : [],
    };
  }
  const m = lastAssistant();
  if (m) m.streaming = false;

  const approved = data.approved;
  if (typeof approved === "boolean" && state.gate) {
    state.gate.status = approved ? "approved" : "rejected";
    setTimeout(() => {
      if (state.gate?.status === "approved") state.gate = null;
    }, 3000);
  }
});

register("error", (data) => {
  const message = String(data.message ?? "未知错误");
  state.lastError = message;
  if (data.degraded) {
    const m = lastAssistant();
    if (m) m.text += `\n\n[降级] 模型调用失败，已切换 Mock：${message}`;
    return;
  }
  state.sending = false;
  const m = lastAssistant();
  if (m) m.streaming = false;
});

/* ---------- 动作 ---------- */

const handlers = {
  onEvent: (event: string, data: Record<string, unknown>, seq: number) => {
    dispatch(event, data, { seq });
  },
  onError: (err: unknown) => {
    state.sending = false;
    state.connected = false;
    state.lastError = err instanceof Error ? err.message : String(err);
    const m = lastAssistant();
    if (m) {
      m.streaming = false;
      if (m.text === "") m.text = "连接中断，可点「重发」再试一次。";
    }
  },
};

export async function sendMessage(text: string): Promise<void> {
  const trimmed = text.trim();
  if (!trimmed || state.sending) return;
  state.sending = true;
  state.lastError = "";
  seqInRun = 0;

  state.messages.push({ id: uid(), role: "user", text: trimmed, streaming: false });
  state.messages.push({ id: uid(), role: "assistant", text: "", streaming: true });

  await postStream(
    "/api/chat",
    { sessionId: state.sessionId, userId: "local-user", message: trimmed },
    handlers,
  );
}

/** 放行 / 驳回一张写申请：批准才落盘，驳回只记理由 */
export async function decideWrite(id: string, approve: boolean, comment = ""): Promise<void> {
  const item = state.pendingWrites.find((x) => x.id === id);
  if (!item || item.status === "submitting") return;
  if (!approve && comment.trim().length < 2) {
    item.error = "驳回要写清理由（至少 2 个字）";
    return;
  }
  item.status = "submitting";
  item.error = "";
  const res = await fetch("/api/agent/write", {
    method: "POST",
    headers: { "content-type": "application/json" },
    // 写申请按 threadId 存（= snapshot.sessionId），闸门在场时用它更准
    body: JSON.stringify({ sessionId: state.gate?.threadId ?? state.sessionId, id, approve, comment }),
  }).catch(() => null);
  const body = res ? ((await res.json().catch(() => null)) as { ok?: boolean; message?: string; error?: string } | null) : null;
  if (body?.ok) {
    item.status = approve ? "approved" : "rejected";
    if (approve) item.error = body.message;
    setTimeout(() => {
      state.pendingWrites = state.pendingWrites.filter((x) => x.id !== id);
    }, 2500);
  } else {
    item.status = "pending";
    item.error = body?.error ?? "提交失败，稍后再试";
  }
}

export async function submitGate(approved: boolean, comment = ""): Promise<void> {
  const gate = state.gate;
  if (!gate || gate.status === "submitting") return;
  if (!approved && comment.trim().length < 2) {
    gate.error = "驳回必须写清理由（至少 2 个字）";
    return;
  }

  gate.status = "submitting";
  gate.error = "";
  state.sending = true;
  state.messages.push({ id: uid(), role: "assistant", text: "", streaming: true });

  await postStream(`/api/gate/${encodeURIComponent(gate.threadId)}`, { approved, comment }, handlers);

  if (state.gate && state.gate.status === "submitting") {
    state.gate.status = "pending"; // 恢复失败时允许重试
    state.sending = false;
  }
}

export async function refreshMemory(): Promise<void> {
  try {
    const res = await fetch(`/api/memory/${encodeURIComponent(state.sessionId)}`);
    if (!res.ok) return;
    const body = (await res.json()) as {
      facts?: FactView[];
      summary?: { goal: string; decisions: string[]; open: string[]; files: string[] };
      taskState?: TaskStateView;
      decisions?: DecisionView[];
    };
    state.facts = body.facts ?? [];
    state.summary = body.summary ?? null;
    state.taskState = body.taskState ?? null;
    state.decisions = body.decisions ?? [];
  } catch {
    // 记忆面板失败不影响聊天
  }
}

export async function deleteFact(key: string): Promise<void> {
  state.facts = state.facts.filter((f) => f.key !== key);
  await removeFact(key);
}

export async function loadHealth(): Promise<void> {
  try {
    const res = await fetch("/api/health");
    const body = (await res.json()) as { provider?: string };
    state.provider = body.provider ?? "unknown";
  } catch {
    state.provider = "离线";
  }
}

/* ---------- 设置页 ---------- */

export function openSettings(): void {
  state.settingsOpen = true;
  void loadSettings();
  void loadAllFacts();
}

export function closeSettings(): void {
  state.settingsOpen = false;
  state.settingsNotice = "";
}

export async function loadSettings(): Promise<void> {
  try {
    const res = await fetch("/api/settings");
    if (!res.ok) return;
    state.settings = (await res.json()) as SettingsView;
    state.provider = state.settings.active.provider;
  } catch {
    state.settingsNotice = "读取设置失败";
  }
}

export async function saveSettings(input: {
  provider: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  timeoutMs: number;
}): Promise<void> {
  try {
    const res = await fetch("/api/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(input),
    });
    if (!res.ok) {
      state.settingsNotice = "保存失败";
      return;
    }
    state.settings = (await res.json()) as SettingsView;
    state.provider = state.settings.active.provider;
    state.settingsNotice = `已保存，当前生效：${state.settings.active.provider} · ${state.settings.active.model || "默认模型"}`;
  } catch {
    state.settingsNotice = "保存失败（网络）";
  }
}

export async function testLlm(): Promise<void> {
  state.settingsNotice = "正在测试…";
  try {
    const res = await fetch("/api/settings/test", { method: "POST" });
    const body = (await res.json()) as { ok?: boolean; message?: string; ms?: number; sample?: string; model?: string };
    state.settingsNotice = body.ok
      ? `连通正常（${body.model}，${body.ms}ms）：${body.sample ?? ""}`
      : `未连通：${body.message ?? "未知原因"}`;
  } catch {
    state.settingsNotice = "测试失败（网络）";
  }
}

export async function loadAllFacts(): Promise<void> {
  try {
    const res = await fetch("/api/memory/facts");
    if (!res.ok) return;
    const body = (await res.json()) as { facts?: FactView[] };
    state.allFacts = body.facts ?? [];
    state.facts = state.allFacts; // 右侧面板的条数和设置页保持同一份
  } catch {
    // 列表拉不到不影响聊天
  }
}

export async function addFact(input: {
  key: string;
  value: string;
  tags: string[];
  pinned: boolean;
}): Promise<void> {
  const res = await fetch("/api/memory/facts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...input, confidence: 1 }),
  });
  state.settingsNotice = res.ok ? "已新增一条偏好" : "新增失败";
  await loadAllFacts();
}

export async function patchFact(
  key: string,
  patch: { value?: string; tags?: string[]; pinned?: boolean },
): Promise<void> {
  const res = await fetch(`/api/memory/facts/${encodeURIComponent(key)}`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!res.ok) {
    state.settingsNotice = "修改失败";
    return;
  }
  const body = (await res.json()) as { fact?: FactView };
  const v = body.fact?.version;
  state.settingsNotice = v && v > 1 ? `已改并生成新版本 v${v}` : "已更新";
  await loadAllFacts();
}

export async function removeFact(key: string): Promise<void> {
  await fetch(`/api/memory/facts/${encodeURIComponent(key)}`, { method: "DELETE" });
  state.settingsNotice = "已删除";
  await loadAllFacts();
}

export function resetGate(): void {
  state.gate = null;
}
