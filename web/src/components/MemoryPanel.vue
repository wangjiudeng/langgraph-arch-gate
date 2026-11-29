<script setup lang="ts">
import { state, deleteFact, refreshMemory } from "../store/session";
</script>

<template>
  <aside class="memory">
    <h2>记忆面板</h2>

    <!-- 第一层：任务状态（当前任务走到哪） -->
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

    <!-- 第二层：会话摘要（情节记忆） -->
    <div class="block">
      <div class="head"><span>会话摘要</span></div>
      <p v-if="!state.summary?.goal" class="muted">还没有摘要，聊两句就有了。</p>
      <template v-else>
        <p><b>目标</b>：{{ state.summary.goal }}</p>
        <p v-if="state.summary.decisions.length"><b>已确认</b>：{{ state.summary.decisions.join("；") }}</p>
        <p v-if="state.summary.open.length"><b>未解决</b>：{{ state.summary.open.join("；") }}</p>
        <p v-if="state.summary.files.length"><b>涉及文件</b>：{{ state.summary.files.join("、") }}</p>
      </template>
    </div>

    <!-- 第三层：长期偏好（跨会话，版本化） -->
    <div class="block">
      <div class="head">
        <span>长期偏好</span>
        <span class="muted">{{ state.facts.length }} 条</span>
      </div>
      <p v-if="state.facts.length === 0" class="muted">说一句「记住 …」就会出现在这里。</p>
      <ul>
        <li v-for="f in state.facts" :key="f.key">
          <code>{{ f.key }}</code>
          <span>{{ f.value }}</span>
          <em v-if="f.version && f.version > 1" class="tag">v{{ f.version }}</em>
          <em v-if="f.pinned" class="tag pin">硬约束</em>
          <button class="ghost" title="删除" @click="deleteFact(f.key)">×</button>
        </li>
      </ul>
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
    </div>
  </aside>
</template>
