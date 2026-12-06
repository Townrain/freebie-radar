/** AI 协议类型：空字符串沿用 Chat Completions；response 使用 Responses；anthropic 使用 Anthropic Messages。 */
export type AiProtocol = "" | "response" | "anthropic";

/** 缺省配置兼容旧版本；只有显式选择时才切换协议，未知值一律回落 Chat Completions。 */
export function normalizeAiProtocol(value: unknown): AiProtocol {
  return value === "response" || value === "anthropic" ? value : "";
}
