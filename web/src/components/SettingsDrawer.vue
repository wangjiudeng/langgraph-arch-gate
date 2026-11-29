<script setup lang="ts">
import { ref, computed, watch } from "vue";
import {
  state,
  closeSettings,
  loadSettings,
  loadAllFacts,
  saveSettings,
  testLlm,
  addFact,
  patchFact,
  removeFact,
} from "../store/session";

const tab = ref<"model" | "memory">("model");
const form = ref({
  provider: "auto" as "auto" | "openai-compat" | "mock",
  baseUrl: "",
  model: "",
  apiKey: "",
  timeoutMs: 60000,
});
const draft = ref({ key: "", value: "", pinned: false, tags: "" });

const PRESETS = [
  { label: "DeepSeek", baseUrl: "https://api.deepseek.com/v1", model: "deepseek-chat" },
  { label: "智谱 GLM", baseUrl: "https://open.bigmodel.cn/api/paas/v4", model: "glm-4" },
  { label: "Moonshot", baseUrl: "https://api.moonshot.cn/v1", model: "kimi-k2-0905-preview" },
  { label: "OPENAI", baseUrl: "https://api.openai.com/v1", model: "gpt-4o-mini" },
];

const activeLabel = computed(() => {
  const s = state.settings;
  if (!s) return "未读取";
  return `${s.active.provider} · ${s.active.model || "默认模型"}`;
});

watch(
  () => state.settingsOpen,
  (open) => {
    if (open) tab.value = "model";
  },
);

// 设置拉回来之后再回填表单，避免打开抽屉那一刻 settings 还是 null
watch(
  () => state.settings,
  (s) => {
    if (!s) return;
    form.value.provider = s.llm.provider;
    form.value.baseUrl = s.llm.baseUrl;
    form.value.model = s.llm.model;
    form.value.timeoutMs = s.llm.timeoutMs;
    form.value.apiKey = "";
  },
  { immediate: true },
);

function applyPreset(p: { baseUrl: string; model: string }): void {
  form.value.provider = "openai-compat";
  form.value.baseUrl = p.baseUrl;
  form.value.model = p.model;
}

async function onSave(): Promise<void> {
  await saveSettings({ ...form.value });
  form.value.apiKey = "";
}

function splitTags(raw: string): string[] {
  return raw
    .split(/[,，\s]+/)
    .map((t) => t.trim())
    .filter(Boolean);
}

function tagsOf(f: { tags?: string[] }): string {
  return (f.tags ?? []).join(",");
}

function onBlurValue(key: string, value: string, old: string): void {
  if (value.trim() === old.trim() || !value.trim()) return;
  void patchFact(key, { value });
}

function onTogglePin(key: string, pinned: boolean): void {
  void patchFact(key, { pinned });
}

function onBlurTags(key: string, raw: string): void {
  void patchFact(key, { tags: splitTags(raw) });
}

async function onAdd(): Promise<void> {
  if (!draft.value.key.trim() || !draft.value.value.trim()) return;
  await addFact({
    key: draft.value.key.trim(),
    value: draft.value.value.trim(),
    tags: splitTags(draft.value.tags),
    pinned: draft.value.pinned,
  });
  draft.value = { key: "", value: "", pinned: false, tags: "" };
}

function onRemove(key: string): void {
  void removeFact(key);
}

function refresh(): void {
  void loadSettings();
  void loadAllFacts();
}
</script>

<template>
  <div v-if="state.settingsOpen" class="drawer-mask" @click.self="closeSettings">
    <aside class="drawer">
      <header class="drawer-head">
        <strong>设置</strong>
        <span class="muted">{{ activeLabel }}</span>
        <button class="ghost" @click="closeSettings">关闭</button>
      </header>

      <nav class="tabs">
        <button :class="{ on: tab === 'model' }" @click="tab = 'model'">模型接入</button>
        <button :class="{ on: tab === 'memory' }" @click="tab = 'memory'">长期记忆</button>
        <button class="ghost" @click="refresh">刷新</button>
      </nav>

      <!-- 模型接入 -->
      <section v-if="tab === 'model'" class="pane">
        <p class="tip">
          填 OpenAI 兼容地址即可（DeepSeek / 智谱 / Moonshot / 豆包方舟 / OpenAI 都支持）。
          不填 key 时自动走 Mock，项目永远能跑。
        </p>

        <div class="presets">
          <button v-for="p in PRESETS" :key="p.label" class="ghost" @click="applyPreset(p)">
            {{ p.label }}
          </button>
        </div>

        <label>接入方式
          <select v-model="form.provider">
            <option value="auto">自动（有 key 用真模型）</option>
            <option value="openai-compat">强制 OpenAI 兼容</option>
            <option value="mock">强制 Mock</option>
          </select>
        </label>

        <label>Base URL
          <input v-model="form.baseUrl" placeholder="https://api.deepseek.com/v1" />
        </label>

        <label>模型名
          <input v-model="form.model" placeholder="deepseek-chat" />
        </label>

        <label>API Key
          <input
            v-model="form.apiKey"
            type="password"
            :placeholder="state.settings?.llm.hasKey ? `已保存：${state.settings.llm.keyMasked}（留空表示不改）` : 'sk-...'"
          />
        </label>

        <label>超时（毫秒）
          <input v-model.number="form.timeoutMs" type="number" min="1000" step="1000" />
        </label>

        <div class="row">
          <button class="primary" @click="onSave">保存并生效</button>
          <button class="ghost" @click="testLlm">测试连接</button>
        </div>

        <p v-if="state.settingsNotice" class="notice">{{ state.settingsNotice }}</p>
        <p class="tip">
          key 只存在本机 <code>.data/settings.json</code>，接口只回打码值；演讲/演示时别把这文件传出去。
        </p>
      </section>

      <!-- 长期记忆 -->
      <section v-else class="pane">
        <p class="tip">
          跨会话长期偏好，改完立刻进下一次装配。改「内容」会生成新版本（旧值留痕，可回溯）；
          勾「硬约束」= pinned，任何 token 水位都不会被裁掉。
        </p>

        <table class="facts">
          <thead>
            <tr>
              <th>key</th>
              <th>内容</th>
              <th>tags</th>
              <th>硬约束</th>
              <th></th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="f in state.allFacts" :key="f.key">
              <td class="k">
                <code>{{ f.key }}</code>
                <em v-if="f.version && f.version > 1" class="tag">v{{ f.version }}</em>
              </td>
              <td>
                <input :value="f.value" @change="onBlurValue(f.key, ($event.target as HTMLInputElement).value, f.value)" />
              </td>
              <td>
                <input :value="tagsOf(f)" placeholder="前端,后端" @change="onBlurTags(f.key, ($event.target as HTMLInputElement).value)" />
              </td>
              <td class="c">
                <input type="checkbox" :checked="f.pinned" @change="onTogglePin(f.key, ($event.target as HTMLInputElement).checked)" />
              </td>
              <td class="c"><button class="ghost" @click="onRemove(f.key)">删</button></td>
            </tr>
            <tr v-if="state.allFacts.length === 0">
              <td colspan="5" class="muted">还没有长期记忆。下面加一条，或在对话里说「记住 …」。</td>
            </tr>
          </tbody>
        </table>

        <div class="addbox">
          <input v-model="draft.key" placeholder="key，如 pref.framework" />
          <input v-model="draft.value" placeholder="内容，如 后端用 Fastify" />
          <input v-model="draft.tags" placeholder="tags（可空）" />
          <label class="inline"><input v-model="draft.pinned" type="checkbox" /> 硬约束</label>
          <button class="primary" @click="onAdd">新增</button>
        </div>

        <h4>短期记忆为什么不在这里</h4>
        <p class="tip">
          短期就是这一次对话的上下文（原文 + 结构化摘要），由后端按 token 水位自动压（60 / 75 / 85），
          每轮重算，没有"人工维护"的意义；界面上给你看结果（水位和压缩步骤）就够了，不给你改。
        </p>
      </section>
    </aside>
  </div>
</template>
