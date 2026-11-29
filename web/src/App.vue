<script setup lang="ts">
import { ref, nextTick, onMounted, watch } from "vue";
import {
  state,
  sendMessage,
  refreshMemory,
  loadHealth,
  resetGate,
  openSettings,
} from "./store/session";
import MessageBubble from "./components/MessageBubble.vue";
import GateCard from "./components/GateCard.vue";
import WriteCard from "./components/WriteCard.vue";
import ToolStatus from "./components/ToolStatus.vue";
import MemoryPanel from "./components/MemoryPanel.vue";
import SettingsDrawer from "./components/SettingsDrawer.vue";

const input = ref("");
const list = ref<HTMLElement | null>(null);

function scrollToEnd(): void {
  nextTick(() => {
    if (list.value) list.value.scrollTop = list.value.scrollHeight;
  });
}

async function submit(): Promise<void> {
  const text = input.value;
  if (!text.trim() || state.sending) return;
  input.value = "";
  resetGate();
  await sendMessage(text);
  scrollToEnd();
}

async function retry(): Promise<void> {
  const lastUser = [...state.messages].reverse().find((m) => m.role === "user");
  if (lastUser) await submit2(lastUser.text);
}

async function submit2(text: string): Promise<void> {
  input.value = text;
  await submit();
}

watch(
  () => state.messages.map((m) => m.text.length).join(","),
  scrollToEnd,
);

onMounted(() => {
  void loadHealth();
  void refreshMemory();
});
</script>

<template>
  <div class="app">
    <header class="topbar">
      <div class="brand">
        <span class="dot" />
        <strong>架构闸门</strong>
        <span class="muted">Agent 交付闭环 · v1.7</span>
      </div>
      <div class="top-actions">
        <ToolStatus />
        <button class="ghost" @click="openSettings">设置</button>
      </div>
    </header>

    <main class="main">
      <section class="chat">
        <div ref="list" class="list">
          <p v-if="state.messages.length === 0" class="hint">
            试着输入：<code>记住我用 Vue3 写前端</code> 或
            <code>把登录页改成暗色主题</code>
          </p>
          <MessageBubble v-for="m in state.messages" :key="m.id" :message="m" />
          <WriteCard />
          <GateCard />
          <p v-if="state.lastError" class="err">
            {{ state.lastError }}
            <button class="ghost" @click="retry">重发</button>
          </p>
        </div>

        <form class="composer" @submit.prevent="submit">
          <textarea
            v-model="input"
            rows="2"
            placeholder="说需求，或说「记住 …」"
            @keydown.enter.exact.prevent="submit"
          />
          <button class="primary" :disabled="state.sending" type="submit">
            {{ state.sending ? "生成中…" : "发送" }}
          </button>
        </form>
      </section>

      <MemoryPanel />
    </main>

    <SettingsDrawer />
  </div>
</template>
