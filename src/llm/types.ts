/**
 * 大模型抽象层：只定义契约，不绑定厂商。
 * 上层（routing / memory / graph）只认接口，换个模型不改业务代码。
 *
 * 类型本体在 domain/contracts（跨层共享，避免下层反向 import 本层），这里只做转出。
 */
export type {
  LlmRole as Role,
  LlmMessage,
  LlmUsage as Usage,
  LlmChatOptions as ChatOptions,
  LlmClassifyResult as ClassifyResult,
  LlmProvider,
} from "../domain/contracts";
