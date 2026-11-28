<script setup lang="ts">
import { computed } from "vue";
import { state } from "../store/session";

const levelClass = computed(() => `pill level-${state.usage?.level ?? "none"}`);
const levelText = computed(() => {
  const map: Record<string, string> = {
    green: "上下文 绿",
    yellow: "上下文 黄·后台摘要",
    orange: "上下文 橙·轻量压缩",
    red: "上下文 红·强制压缩",
    none: "上下文 —",
  };
  return map[state.usage?.level ?? "none"] ?? "上下文 —";
});
const routeText = computed(() => {
  if (!state.route) return "未路由";
  const { label, confidence, low } = state.route;
  return `路由 ${label} · ${(confidence * 100).toFixed(0)}%${low ? " · 低置信" : ""}`;
});
</script>

<template>
  <div class="statusbar">
    <span class="pill">模型 {{ state.provider }}</span>
    <span class="pill">{{ routeText }}</span>
    <span :class="levelClass">{{ levelText }}</span>
    <span v-if="state.usage" class="pill muted">
      {{ state.usage.total }} / {{ state.usage.budget }} tok
    </span>
    <span v-if="state.usage?.steps?.length" class="pill muted">
      压缩：{{ state.usage.steps.join(" → ") }}
    </span>
  </div>
</template>
