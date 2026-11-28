<script setup lang="ts">
import { ref } from "vue";
import { submitGate, state } from "../store/session";

const comment = ref("");
const busy = ref(false);

async function approve(): Promise<void> {
  busy.value = true;
  await submitGate(true, comment.value);
  busy.value = false;
}

async function reject(): Promise<void> {
  if (comment.value.trim().length < 2) {
    if (state.gate) state.gate.error = "驳回必须写清理由（至少 2 个字）";
    return;
  }
  busy.value = true;
  await submitGate(false, comment.value);
  busy.value = false;
}
</script>

<template>
  <section v-if="state.gate" class="gate">
    <header>
      <span class="badge">人工闸门</span>
      <span class="muted">第 {{ state.gate.revision + 1 }} 版方案</span>
      <span class="state" :class="state.gate.status">{{ state.gate.status }}</span>
    </header>

    <pre class="plan">{{ state.gate.plan }}</pre>

    <textarea
      v-model="comment"
      class="comment"
      rows="2"
      placeholder="驳回时必须写明理由，会回注到下一轮方案"
    />

    <p v-if="state.gate.error" class="err">{{ state.gate.error }}</p>

    <div class="actions">
      <button class="primary" :disabled="busy || state.gate.status !== 'pending'" @click="approve">
        通过并落盘
      </button>
      <button class="danger" :disabled="busy || state.gate.status !== 'pending'" @click="reject">
        驳回并给意见
      </button>
    </div>
  </section>
</template>
