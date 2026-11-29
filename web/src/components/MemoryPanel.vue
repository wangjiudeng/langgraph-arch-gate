<script setup lang="ts">
import { modeLabel } from "../store/session";
import { state, refreshMemory, openSettings } from "../store/session";

const modeLabel = (m: "page" | "chunk" | "both"): string =>
  m === "page" ? "整页读" : m === "chunk" ? "块检索" : "页面+块";
</script>

<template>
  <aside class="memory">
    <h2>运行状态</h2>

    <!-- 任务状态：这是"当前任务走到哪"，跟短期上下文不是一回事 -->
    <div class="block">
      <div class="head">
        <span>任务状态</span>
        <button class="ghost" @click="refreshMemory">刷新</button>
      </div>
      <p v-if="!state.taskState" class="muted">还没有任务，发一条需求就会出现在这里。</p>
      <template v-else>
        <p><b>阶段</b>：{{ state.taskState.phase }}</p>
        <p v-if="state.taskState.goal"><b>目标</b>：{{ state.taskState.goal }}</p>
        <p v-if="state.taskState.progress.length">
          <b>已推进</b>：{{ state.taskState.progress.join(" → ") }}
        </p>
        <p v-if="state.taskState.blockedBy"><b>卡在</b>：{{ state.taskState.blockedBy }}</p>
        <p v-if="state.taskState.pendingApprovals > 0">
          <b>待确认</b>：{{ state.taskState.pendingApprovals }} 项
        </p>
      </template>
    </div>

    <!-- 上下文水位：短期记忆不给看内容，只给看"压没压、压到哪一级" -->
    <div v-if="state.usage" class="block">
      <div class="head">
        <span>上下文水位</span>
        <em class="tag" :class="`lv-${state.usage.level}`">{{ state.usage.level }}</em>
      </div>
      <p>
        已用 {{ state.usage.total }} / {{ state.usage.budget }} tokens（{{
          Math.round(state.usage.ratio * 100)
        }}%）
      </p>
      <p v-if="state.usage.steps.length" class="muted">
        本轮压缩：{{ state.usage.steps.join(" → ") }}
      </p>
      <p v-else class="muted">本轮没触发压缩。</p>
    </div>

    <!-- ReAct 自查：这是"Agent 自己做判断"的证据，不是流水线步骤 -->
    <div v-if="state.react" class="block">
      <div class="head">
        <span>Agent 自查（ReAct）</span>
        <span class="tag">{{ state.react.steps.length }} 步</span>
      </div>
      <p v-for="s in state.react.steps" :key="s.step" class="muted">
        {{ s.step }}. <b>{{ s.tool }}</b>({{ s.input }}) — {{ s.thought }}
      </p>
      <p class="muted">收口：{{ state.react.summary }}</p>
    </div>

    <!-- 检索：真查到了才出现，没查到就不要装作查到了 -->
    <div class="block">
      <div class="head">
        <span>知识层检索</span>
        <span v-if="state.rag?.mode" class="tag">{{ modeLabel(state.rag.mode) }}</span>
      </div>
      <p v-if="!state.rag" class="muted">本轮没有够格的资料，凭上下文回答。</p>
      <template v-else>
        <p><b>{{ state.rag.doc }}</b> · {{ state.rag.heading }}</p>
        <p class="muted">
          综合分 {{ state.rag.score }} · 注入 {{ state.rag.injected }} 段
          <span v-if="state.rag.stale" class="warn">· 该页封存后被改过，可能过期</span>
        </p>
      </template>
    </div>

    <!-- 决策层：过闸门时固化的结论 + 前提 -->
    <div class="block">
      <div class="head">
        <span>决策记录</span>
        <span class="muted">{{ state.decisions.length }} 条</span>
      </div>
      <p v-if="state.decisions.length === 0" class="muted">过一次闸门就会留下一条。</p>
      <ul>
        <li v-for="(d, i) in state.decisions.slice(0, 3)" :key="d.id ?? i">
          <code>{{ d.outcome === "approved" ? "通过" : "驳回" }}</code>
          <span>{{ d.solution }}</span>
          <em v-if="d.knowledge" class="tag">进知识层</em>
          <small v-if="d.assumptions.length" class="muted">
            前提：{{ d.assumptions.join("；") }}
          </small>
        </li>
      </ul>
    </div>

    <!-- 指标：没有这两个数的记忆都是背概念 -->
    <div v-if="state.memory" class="block">
      <div class="head"><span>记忆指标</span></div>
      <p>
        注入 {{ state.memory.injected }} 条（含硬约束 {{ state.memory.pinned }}）
      </p>
      <p>
        命中 {{ state.memory.hit }} 条 · 命中率 {{ Math.round(state.memory.hitRate * 100) }}%
      </p>
      <p class="muted">
        无关注入 {{ state.memory.wasted }} 条 · {{ Math.round(state.memory.wasteRate * 100) }}%
      </p>
      <p v-if="state.memory.tags.length" class="muted">检索维度：{{ state.memory.tags.join(" / ") }}</p>
      <p v-if="state.provider === 'mock'" class="muted">
        Mock 模式回答是回显，不会真的引用偏好，命中率只能当链路验证；接真模型后这个数才有意义。
      </p>
    </div>

    <div class="block">
      <div class="head"><span>长期记忆</span></div>
      <p class="muted">
        {{ state.facts.length }} 条生效偏好，已移到
        <button class="link" @click="openSettings">设置</button>
        里，可改内容、打硬约束、删条目。
      </p>
    </div>
  </aside>
</template>
