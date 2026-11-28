<script setup lang="ts">
import type { ChatMessage } from "../store/session";

defineProps<{ message: ChatMessage }>();
</script>

<template>
  <div class="msg" :class="message.role">
    <div class="avatar">{{ message.role === "user" ? "我" : "AI" }}</div>
    <div class="bubble">
      <pre>{{ message.text }}<span v-if="message.streaming" class="caret" /></pre>
    </div>
  </div>
</template>
