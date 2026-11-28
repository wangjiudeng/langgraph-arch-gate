<script setup lang="ts">
import { state, deleteFact, refreshMemory } from "../store/session";
</script>

<template>
  <aside class="memory">
    <h2>记忆面板</h2>

    <div class="block">
      <div class="head">
        <span>会话摘要</span>
        <button class="ghost" @click="refreshMemory">刷新</button>
      </div>
      <p v-if="!state.summary?.goal" class="muted">还没有摘要，聊两句就有了。</p>
      <template v-else>
        <p><b>目标</b>：{{ state.summary.goal }}</p>
        <p v-if="state.summary.decisions.length"><b>已确认</b>：{{ state.summary.decisions.join("；") }}</p>
        <p v-if="state.summary.open.length"><b>未解决</b>：{{ state.summary.open.join("；") }}</p>
        <p v-if="state.summary.files.length"><b>涉及文件</b>：{{ state.summary.files.join("、") }}</p>
      </template>
    </div>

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
          <button class="ghost" title="删除" @click="deleteFact(f.key)">×</button>
        </li>
      </ul>
    </div>
  </aside>
</template>
