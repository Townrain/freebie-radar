/**
 * 「获取可用模型」：拿表单里的端点、协议与密钥去问端点自己提供哪些模型。
 *
 * 探测只是便利手段——回复读不出来时由调用方回落到手填，绝不当成配置写库。
 * 三种协议的列表格式都在这里读：OpenAI 兼容的 `data` 数组、部分网关的
 * `models` 映射，以及 Anthropic 的 `data` 数组（带 `display_name`）。
 *
 * @module enrich/model-catalog
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { ANTHROPIC_VERSION, anthropicApiRoot, normalizeAiProtocol, type AiProtocol } from "../../shared/ai-protocol.ts";
import { normalizeModelProfile, type AiModelProfile } from "../../shared/ai-model.ts";
import { config, isPublicSite } from "../config.ts";
import { isPublicAddress } from "../webhook.ts";

/** 端点回复超过该字节数直接拒绝：列表被截断就不是合法 JSON，截断反而更糟。 */
const MAX_RESPONSE_BYTES = 4 * 1024 * 1024;

/** 探测请求的超时毫秒数；列表接口本身很快，慢到这个程度基本是网络问题。 */
const DISCOVERY_TIMEOUT_MS = 15_000;

/** 一次探测最多返回多少条模型；再多也只是把前端列表撑爆。 */
const MAX_LISTED_MODELS = 500;

/** 一条探测结果：模型 id、展示名，以及端点愿意披露的容量与能力。 */
export type DiscoveredModel = {
  id: string;
  name: string;
  profile: AiModelProfile;
};

/** 一次探测失败的原因，供界面直接展示。 */
export class ModelDiscoveryError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "ModelDiscoveryError";
  }
}

/** 探测需要的连接信息，字段与设置一致。 */
export type DiscoveryTarget = {
  baseUrl: string;
  apiKey: string;
  protocol?: AiProtocol;
};

/**
 * 拼出列表接口地址。基础地址按前缀处理而不是用 `URL` 解析，这样带部署路径的
 * 网关（`https://gateway.example/openai/v1`）不会丢掉自己的路径段。
 *
 * Anthropic 的列表接口挂在 `/v1/models`，而模型请求可能配到不带 `/v1` 的根
 * （网关文档两种写法都有人用），所以这里只对列表地址做一次 `/v1` 归一。
 * @param baseUrl - 用户填的基础地址。
 * @param protocol - 已规范化的协议类型。
 * @returns 列表接口地址。
 */
/**
 * Anthropic 协议下探测 404 时的回落地址：去掉 /v1 与 /anthropic 后缀，
 * 取服务根的 `/models`（DeepSeek 这类兼容层就是在根上暴露的）。
 * @param baseUrl - 用户填的基础地址。
 * @returns 回落地址。
 */
function fallbackListingUrl(baseUrl: string): string {
  const base = baseUrl.replace(/\/+$/, "");
  const root = base.replace(/\/(v1|anthropic)$/i, "").replace(/\/(v1|anthropic)$/i, "");
  return `${root}/models`;
}

export function discoveryUrl(baseUrl: string, protocol: AiProtocol): string {
  const base = baseUrl.replace(/\/+$/, "");
  // 与请求路径共用同一套归一：基础地址带不带 /v1 都能落到 /v1/models。
  if (normalizeAiProtocol(protocol) === "anthropic") return `${anthropicApiRoot(base)}/models?limit=1000`;
  return `${base}/models`;
}

/** 列表里的容量字段；各家写法不一，全部按「第一个能用的正整数」取值。 */
type ListingEntry = {
  id?: unknown;
  name?: unknown;
  display_name?: unknown;
  displayName?: unknown;
  owned_by?: unknown;
  context_window?: unknown;
  contextWindow?: unknown;
  context_length?: unknown;
  max_input_tokens?: unknown;
  max_output_tokens?: unknown;
  maxOutputTokens?: unknown;
  max_tokens?: unknown;
  max_completion_tokens?: unknown;
  capabilities?: { vision?: unknown; image_input?: unknown; thinking?: unknown } | null;
  /** 端点自报的思考档位，如 `{supported_levels:["low","high","max"], default_level:"high"}`。 */
  effort?: { supported_levels?: unknown; default_level?: unknown } | null;
  modalities?: { input?: unknown } | null;
  /** DeepSeek / 部分网关把能力平铺成数组：`input_modalities: ["text","image"]`。 */
  input_modalities?: unknown;
  inputModalities?: unknown;
  input?: unknown;
};

/** 取第一个可用的正整数。 */
function positive(...candidates: readonly unknown[]): number | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "number" && Number.isInteger(candidate) && candidate > 0) return candidate;
  }
  return undefined;
}

/** 取第一个非空字符串。 */
function text(...candidates: readonly unknown[]): string | undefined {
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim().length > 0) return candidate.trim();
  }
  return undefined;
}

/** 从各家五花八门的声明里读出「是否支持图片输入」。 */
function visionOf(entry: ListingEntry): boolean | undefined {
  const declared = entry.capabilities?.vision ?? entry.capabilities?.image_input;
  if (typeof declared === "boolean") return declared;
  // Anthropic 的 Models API 用 {supported: boolean} 这种对象形态报能力，直接取内部布尔。
  if (declared && typeof declared === "object" && !Array.isArray(declared)) {
    const supported = (declared as { supported?: unknown }).supported;
    if (typeof supported === "boolean") return supported;
  }
  const inputs = Array.isArray(entry.modalities?.input)
    ? entry.modalities.input
    : Array.isArray(entry.input_modalities)
      ? entry.input_modalities
      : Array.isArray(entry.inputModalities)
        ? entry.inputModalities
        : Array.isArray(entry.input)
          ? entry.input
          : undefined;
  if (inputs) {
    return inputs.some((m) => typeof m === "string" && (m === "image" || m === "vision"));
  }
  return undefined;
}

/**
 * 从端点自报的能力里读思考档位。档位名与 API 写法通常同名，所以 value 直接用档位名。
 * @param entry - 一条列表项。
 * @returns 档位数组；端点没报或格式不认识时为 undefined（保持"未声明"语义）。
 */
function effortsOf(entry: ListingEntry): { level: string; value: string }[] | undefined {
  const levels = entry.effort?.supported_levels;
  if (!Array.isArray(levels)) return undefined;
  const seen = new Set<string>();
  const rows: { level: string; value: string }[] = [];
  for (const level of levels) {
    if (typeof level !== "string") continue;
    const name = level.trim().toLowerCase();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    // off 没有对应的 API 参数，value 必须留空，否则「关闭思考」会被发成开启。
    rows.push({ level: name, value: name === "off" ? "" : name });
  }
  return rows.length ? rows : undefined;
}

/**
 * 读一条列表项，拼成探测结果。没有可用 id 的项跳过而不是整份失败：
 * 一行脏数据不该让用户拿不到其余可用模型。
 */
function readEntry(raw: unknown, fallbackId?: string): DiscoveredModel | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const entry = raw as ListingEntry;
  const id = text(fallbackId, entry.id);
  if (!id) return undefined;
  const name = text(entry.display_name, entry.displayName, entry.name) ?? id;
  const declared = normalizeModelProfile({
    contextWindow: positive(entry.context_window, entry.contextWindow, entry.context_length, entry.max_input_tokens),
    maxOutputTokens: positive(entry.max_output_tokens, entry.maxOutputTokens, entry.max_tokens, entry.max_completion_tokens),
    vision: visionOf(entry),
    // 端点已经把「这个模型支持哪些档位」报出来了，直接采信，不用用户手抄。
    reasoningEfforts: effortsOf(entry),
  });
  return { id, name, profile: declared };
}

/**
 * 读一份列表回复。`data` 数组优先；只有 `models` 时才按映射处理，
 * 并把映射的键当作请求 id（网关常把规范名放在嵌套 `id` 里）。
 * @param body - 已解析的回复体。
 * @returns 端点声明的模型，保持端点给的顺序。
 * @throws ModelDiscoveryError 当回复里既没有 `data` 数组也没有 `models` 映射。
 */
export function readModelListing(body: unknown): DiscoveredModel[] {
  const listing = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const data = listing.data;
  if (Array.isArray(data)) {
    return data.map((raw) => readEntry(raw)).filter((m): m is DiscoveredModel => m !== undefined);
  }
  const models = listing.models;
  if (models && typeof models === "object" && !Array.isArray(models)) {
    const out: DiscoveredModel[] = [];
    for (const [key, raw] of Object.entries(models as Record<string, unknown>)) {
      const entry = readEntry(raw, key);
      if (entry) out.push(entry);
    }
    return out;
  }
  throw new ModelDiscoveryError('端点的模型列表既没有 data 数组也没有 models 对象；请手动填写模型名');
}

/**
 * 按上限读回复体。先看声明的 `content-length`，再按实际读到的字节数兜底：
 * 只信任服务器自报长度的话，少报或流式回复就绕过了限制。
 */
async function readBounded(response: Response, url: string): Promise<string> {
  const oversized = (): ModelDiscoveryError =>
    new ModelDiscoveryError(`${url} 的回复超过 ${MAX_RESPONSE_BYTES} 字节`);
  const declared = Number(response.headers.get("content-length") ?? Number.NaN);
  if (Number.isFinite(declared) && declared > MAX_RESPONSE_BYTES) {
    await response.body?.cancel();
    throw oversized();
  }
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_RESPONSE_BYTES) throw oversized();
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {
      // 读完之后或读超限之后取消都只是清理，结果已经决定。
    });
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(body);
}

/** 端点地址的放行规则：与 webhook 一致，公开站默认禁止打到本机/内网/保留地址。 */
function allowPrivateTarget(): boolean {
  return !isPublicSite && config.webhookAllowPrivate;
}

/**
 * 校验探测目标地址，并在管理员显式允许前拒绝私网目标。
 *
 * 这个接口由管理员在「AI 引擎」里手动触发，但地址是表单里可随意填的，
 * 不做校验就等于给了一个可探测内网端口的原语；同仓库的 webhook 出站
 * 已有同一套口径，这里对齐而不是另发明一份。
 * @param raw - 用户填的基础地址。
 * @returns 解析后的 URL。
 * @throws ModelDiscoveryError 当 scheme 非法、带凭据或指向本机/内网。
 */
async function validateTarget(raw: string, resolver: typeof lookup): Promise<URL> {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ModelDiscoveryError(`端点地址无效：${raw}`);
  }
  if (!["http:", "https:"].includes(url.protocol)) {
    throw new ModelDiscoveryError("端点必须是 http(s) 地址");
  }
  if (url.username || url.password) {
    throw new ModelDiscoveryError("端点地址不能带用户名或密码");
  }
  if (allowPrivateTarget()) return url;
  const host = url.hostname.replace(/^\[|\]$/g, "");
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")) {
    throw new ModelDiscoveryError("端点不允许指向本机或内网地址");
  }
  if (isIP(host)) {
    if (!isPublicAddress(host)) throw new ModelDiscoveryError("端点不允许指向本机、内网或保留地址");
    return url;
  }
  // 域名要解析一次：只在字面量上判 IP 挡不住指向 127.0.0.1 的域名。
  try {
    const found = await resolver(host, { all: true, verbatim: true });
    if (!found.length) throw new Error("no address");
    if (found.some((a) => !isPublicAddress(a.address))) {
      throw new ModelDiscoveryError("端点不允许指向本机、内网或保留地址");
    }
  } catch (err) {
    if (err instanceof ModelDiscoveryError) throw err;
    throw new ModelDiscoveryError(`无法解析端点域名：${host}`, { cause: err });
  }
  return url;
}

/**
 * 校验一个出站请求目标地址。探测与连通测试共用：两处都允许调用方填任意
 * baseUrl，不校验就等于送出一个可打内网的原语。
 * @param raw - 调用方给的地址。
 * @throws ModelDiscoveryError 当 scheme 非法、带凭据或指向本机/内网。
 */
export async function assertPublicEndpoint(raw: string): Promise<void> {
  await validateTarget(raw, lookup);
}

/**
 * 问一个端点它提供哪些模型。
 * @param target - 表单当前显示的端点、协议与密钥（可以是尚未保存的草稿）。
 * @param options - 超时、可注入的 `fetch` 与 DNS 解析器，供测试替换。
 * @returns 端点声明的模型，保持端点给的顺序。
 * @throws ModelDiscoveryError 当地址为空、端点拒绝、回复不是 JSON 或格式读不懂。
 */
export async function discoverModels(
  target: DiscoveryTarget,
  options: { fetchImpl?: typeof fetch; timeoutMs?: number; resolve?: typeof lookup } = {},
): Promise<DiscoveredModel[]> {
  const protocol = normalizeAiProtocol(target.protocol);
  const baseUrl = target.baseUrl.trim();
  if (!baseUrl) throw new ModelDiscoveryError("请先填写 API 端点");
  const url = discoveryUrl(baseUrl, protocol);
  await validateTarget(baseUrl, options.resolve ?? lookup);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? DISCOVERY_TIMEOUT_MS);
  try {
    let response: Response;
    try {
      response = await (options.fetchImpl ?? fetch)(url, {
        method: "GET",
        // 不跟随重定向：跨域跳转会把 x-api-key 一起带到第三方（undici 只剥 authorization）。
        redirect: "manual",
        headers: {
          accept: "application/json",
          ...(protocol === "anthropic"
            ? {
                "anthropic-version": ANTHROPIC_VERSION,
                // 官方现在主推 Bearer，x-api-key 是老写法；两个都发，中转站认哪个都行。
                ...(target.apiKey ? { "x-api-key": target.apiKey, authorization: `Bearer ${target.apiKey}` } : {}),
              }
            : { ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}) }),
        },
        signal: controller.signal,
      });
    } catch (err) {
      if (controller.signal.aborted) throw new ModelDiscoveryError(`${url} 请求超时`, { cause: err });
      throw new ModelDiscoveryError(`无法连接 ${url}`, { cause: err });
    }
    if (response.status >= 300 && response.status < 400) {
      throw new ModelDiscoveryError(`${url} 返回 ${response.status} 重定向；探测不跟随跳转，请直接填写最终地址`);
    }
    // 不少中转/兼容层只在根路径暴露 /models（DeepSeek 的 /anthropic 下就没有）。
    // 404 时退回根地址再试一次，而不是让用户自己去猜该填哪个 base。
    if (response.status === 404 && protocol === "anthropic") {
      const fallback = fallbackListingUrl(baseUrl);
      if (fallback !== url) {
        try {
          const second = await (options.fetchImpl ?? fetch)(fallback, {
            method: "GET",
            redirect: "manual",
            headers: { accept: "application/json", ...(target.apiKey ? { authorization: `Bearer ${target.apiKey}` } : {}) },
            signal: controller.signal,
          });
          if (second.ok) {
            const raw = await readBounded(second, fallback);
            return readModelListing(JSON.parse(raw) as unknown).slice(0, MAX_LISTED_MODELS);
          }
        } catch {
          // 回落失败就按原始 404 报错，用户仍能手动填模型名。
        }
      }
    }
    if (!response.ok) {
      const hint = response.status === 401 || response.status === 403 ? "；请检查 API Key" : "";
      throw new ModelDiscoveryError(`${url} 返回 ${response.status}${hint}`);
    }
    // 读 body 也算在超时里：只包住 fetch 会让读阶段的中止漏成一句英文 AbortError。
    let raw: string;
    try {
      raw = await readBounded(response, url);
    } catch (err) {
      if (controller.signal.aborted) throw new ModelDiscoveryError(`${url} 请求超时`, { cause: err });
      throw err;
    }
    let body: unknown;
    try {
      body = JSON.parse(raw) as unknown;
    } catch (err) {
      throw new ModelDiscoveryError(`${url} 的回复不是 JSON`, { cause: err });
    }
    // 列表条数封顶：4MB 的回复能塞进几万条模型，前端渲染不动。
    return readModelListing(body).slice(0, MAX_LISTED_MODELS);
  } finally {
    clearTimeout(timer);
  }
}
