import { normalizeAiProtocol, type AiProtocol } from "../../shared/ai-protocol.ts";
import { DEFAULT_MAX_OUTPUT_TOKENS, resolveReasoningValue, type AiModelProfile } from "../../shared/ai-model.ts";

type AiConnection = {
  baseUrl: string;
  apiKey: string;
  model: string;
  protocol?: AiProtocol;
  /** 模型档案：最大输出预算与思考档位都从这里取；缺省按内置默认。 */
  profile?: AiModelProfile;
  /** 设置的思考档位；空字符串等价于不发任何思考参数。 */
  reasoningLevel?: string;
};

type AiRequestOptions = {
  signal: AbortSignal;
  fetchImpl?: typeof fetch;
  errorLabel?: string;
  errorPreviewLength?: number;
};

/** Anthropic Messages 要求的稳定 API 版本头。 */
const ANTHROPIC_VERSION = "2023-06-01";

type AiTextResponse = {
  choices?: { message?: { content?: string } }[];
  status?: string;
  error?: { message?: string };
  output?: {
    type?: string;
    content?: { type?: string; text?: string }[];
  }[];
  /** Anthropic Messages：正文与思考都在 content 数组里，靠 type 区分。 */
  content?: { type?: string; text?: string }[];
  stop_reason?: string | null;
};

/**
 * 拼端点地址。基础地址按前缀处理，不用 URL 解析，保留网关自己的部署路径段。
 * @param baseUrl - 用户填的基础地址。
 * @param protocol - 已规范化的协议。
 * @returns 请求地址。
 */
export function endpointUrl(baseUrl: string, protocol: AiProtocol): string {
  const base = baseUrl.replace(/\/+$/, "");
  const normalized = normalizeAiProtocol(protocol);
  if (normalized === "anthropic") return `${base}/messages`;
  return base + (normalized === "response" ? "/responses" : "/chat/completions");
}

/**
 * 把思考档位翻译成各协议的线上写法。
 * @param protocol - 已规范化的协议。
 * @param reasoning - 选中的档位及其 API 参数值；`null` 表示要求关闭思考。
 * @returns 要并进请求体的字段；`undefined` 表示该协议没有对应写法，不发。
 */
function reasoningBody(
  protocol: AiProtocol,
  reasoning: { level: string; value: string | null } | undefined,
): Record<string, unknown> | undefined {
  if (!reasoning) return undefined;
  if (protocol === "anthropic") {
    // Anthropic 的 thinking 是对象：关闭写 disabled，其余档位写 effort。
    return { thinking: reasoning.value === null ? { type: "disabled" } : { type: "enabled", effort: reasoning.value } };
  }
  if (protocol === "response") return { reasoning: { effort: reasoning.value ?? "none" } };
  // Chat Completions 只能表达力度，没有通用的「关闭」写法。
  return reasoning.value === null ? undefined : { reasoning_effort: reasoning.value };
}

/** 交给模型的系统与用户提示词。 */
type AiPrompts = { system: string; user: string };

/**
 * 按协议拼请求体。
 * @param protocol - 已规范化的协议。
 * @param connection - 端点配置。
 * @param prompts - 系统与用户提示词。
 * @param reasoning - 已解析的思考档位。
 * @returns 序列化成 JSON 的请求体。
 */
function requestBody(
  protocol: AiProtocol,
  connection: AiConnection,
  prompts: AiPrompts,
  reasoning: { level: string; value: string | null } | undefined,
): Record<string, unknown> {
  const maxTokens = connection.profile?.maxOutputTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
  const extra = reasoningBody(protocol, reasoning);
  if (protocol === "anthropic") {
    // max_tokens 是 Anthropic 的必填项，少一个直接 400；思考 token 也算在里面，所以给它留足。
    return {
      model: connection.model,
      max_tokens: maxTokens,
      system: prompts.system,
      messages: [{ role: "user", content: prompts.user }],
      ...extra,
    };
  }
  if (protocol === "response") {
    return { model: connection.model, instructions: prompts.system, input: prompts.user, stream: false, store: false, ...extra };
  }
  return {
    model: connection.model,
    temperature: 0,
    messages: [
      { role: "system", content: prompts.system },
      { role: "user", content: prompts.user },
    ],
    ...extra,
  };
}

/**
 * 从回复里抽取正文文本；各协议的结构与需要跳过的块都不同。
 * @param protocol - 已规范化的协议。
 * @param data - 已解析的回复体。
 * @param errorLabel - 报错前缀。
 * @returns 纯文本正文。
 * @throws 当协议报告未完成、被拦截或思考耗尽预算时。
 */
function extractText(protocol: AiProtocol, data: AiTextResponse, errorLabel: string): string {
  if (protocol === "response") {
    if (data.status && data.status !== "completed") {
      throw new Error(`${errorLabel} Responses ${data.status}: ${data.error?.message ?? "响应未完成"}`);
    }
    // 只取 message 中的 output_text，跳过推理与工具输出，不把未完成结果当审核结论。
    return (data.output ?? [])
      .filter((item) => item.type === "message")
      .flatMap((item) => item.content ?? [])
      .filter((part) => part.type === "output_text" && typeof part.text === "string")
      .map((part) => part.text)
      .join("");
  }
  if (protocol === "anthropic") {
    // 思考、工具调用与 redacted_thinking 都不是正文；取错了会把推理过程当审核结论。
    const content = (data.content ?? [])
      .filter((block) => block.type === "text" && typeof block.text === "string")
      .map((block) => block.text)
      .join("");
    // 撞上 max_tokens 的回复是半截 JSON，重试换不来完整结果，直接判失败更诚实。
    if (data.stop_reason === "max_tokens") {
      throw new Error(`${errorLabel} 输出被 max_tokens 截断，请调大「最大输出」`);
    }
    if (data.stop_reason === "refusal") {
      throw new Error(`${errorLabel} 模型拒绝回答`);
    }
    return content;
  }
  return data.choices?.[0]?.message?.content ?? "";
}

/**
 * 统一协议请求与文本提取；超时、重试和业务 JSON 校验仍由调用方控制。
 * @param connection - 端点配置。
 * @param prompts - 系统与用户提示词。
 * @param options - 中止信号、可注入的 `fetch` 与报错文案。
 * @returns 正文与首字节耗时。
 */
export async function requestAiText(
  connection: AiConnection,
  prompts: AiPrompts,
  options: AiRequestOptions,
): Promise<{ content: string; ttfbMs: number }> {
  const protocol = normalizeAiProtocol(connection.protocol);
  const endpoint = endpointUrl(connection.baseUrl, protocol);
  const reasoning = resolveReasoningValue(connection.profile, connection.reasoningLevel);
  const body = requestBody(protocol, connection, prompts, reasoning);
  const startedAt = Date.now();
  const res = await (options.fetchImpl ?? fetch)(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(connection.apiKey
        ? protocol === "anthropic"
          ? {
              // 官方现在主推 Bearer，x-api-key 是老写法；两个都发，中转站认哪个都行。
              "x-api-key": connection.apiKey,
              authorization: `Bearer ${connection.apiKey}`,
              "anthropic-version": ANTHROPIC_VERSION,
            }
          : { authorization: `Bearer ${connection.apiKey}` }
        : protocol === "anthropic"
          ? { "anthropic-version": ANTHROPIC_VERSION }
          : {}),
    },
    body: JSON.stringify(body),
    signal: options.signal,
  });
  const ttfbMs = Date.now() - startedAt;
  const errorLabel = options.errorLabel ?? "AI";
  if (!res.ok) {
    throw new Error(`${errorLabel} HTTP ${res.status} ${(await res.text()).slice(0, options.errorPreviewLength ?? 120)}`);
  }
  const data = (await res.json()) as AiTextResponse;
  return { content: extractText(protocol, data, errorLabel), ttfbMs };
}
