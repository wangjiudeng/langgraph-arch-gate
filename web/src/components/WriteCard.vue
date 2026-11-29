<script setup lang="ts">
import { ref } from "vue";
import { decideWrite, state, type WriteRequestView } from "../store/session";

const comments = ref<Record<string, string>>({});

async function approve(w: WriteRequestView): Promise<void> {
  await decideWrite(w.id, true);
}
async function reject(w: WriteRequestView): Promise<void> {
  await decideWrite(w.id, false, comments.value[w.id] ?? "");
}
function label(s?: string): string {
  return s === "approved" ? "已写入" : s === "rejected" ? "已驳回" : s === "submitting" ? "提交中…" : "待你放行";
}
</script>

<template>
  <div v-if="state.pendingWrites.length > 0" class="block write-card">
    <div class="head">
      <span>Agent 想改文档（{{ state.pendingWrites.length }} 条）</span>
      <span class="tag">需人工放行</span>
    </div>
    <div v-for="w in state.pendingWrites" :key="w.id" class="write-item">
      <p>
        <b>{{ w.doc }}</b> · {{ w.section }}
        <span class="muted">· {{ label(w.status) }}</span>
      </p>
      <p class="muted">理由：{{ w.reason }}</p>
      <pre class="diff">{{ w.diff }}</pre>
      <p v-if="w.error" class="warn">{{ w.error }}</p>
      <div v-if="w.status === 'pending' || w.status === undefined" class="write-actions">
        <button class="primary" @click="approve(w)">放行，写入</button>
        <input v-model="comments[w.id]" placeholder="驳回理由（至少 2 字）" />
        <button class="ghost" @click="reject(w)">驳回</button>
      </div>
    </div>
  </div>
</template>
