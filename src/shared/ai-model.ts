/**
 * 模型档案：探测或手填的容量与能力，决定界面展示与请求参数。
 *
 * 与协议解耦——同一份档案对 Chat Completions、Responses、Anthropic Messages
 * 都成立，各协议自己把 maxOutputTokens 与思考档位翻译成线上字段。
 */

/** 思考档位的一行：菜单里显示的档位名，以及发给端点的 API 参数值。 */
export type AiReasoningEffort = {
  /** 档位名，取自 {@link REASONING_LEVELS}。 */
  level: string;
  /** 该档位在 API 上的写法；不在 {@link REASONING_LEVELS} 内时由用户自填。 */
  value: string;
};

/** 一个模型的容量与能力档案；缺省字段表示端点没披露，界面按未知处理。 */
export type AiModelProfile = {
  /** 上下文窗口（token 数）。 */
  contextWindow?: number;
  /** 单次最大输出（token 数）。 */
  maxOutputTokens?: number;
  /** 是否接受图片输入。当前审核只发文本，该字段供界面标注与后续多模态预留。 */
  vision?: boolean;
  /** 声明的思考档位；空数组表示该模型不思考，请求里不会带任何思考参数。 */
  reasoningEfforts?: AiReasoningEffort[];
};

/** 档位的规范顺序，与 pi-ai 一致：off 在前，之后逐级增强。 */
export const REASONING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** 打开「思考强度」开关时预填的档位，与官方常见档位对齐。 */
export const DEFAULT_REASONING_LEVELS = ["off", "low", "medium", "high", "max"] as const;

/** 容量字段可写的十进制后缀；`1M` 按 1000K 计，与模型参数表的写法一致。 */
const CAPACITY_PATTERN = /^(\d+(?:\.\d+)?)([km])?$/i;
const CAPACITY_SCALE = { k: 1_000, m: 1_000_000 } as const;

/**
 * 读一段容量文本，让用户写 `256K` 或 `1M` 而不必数零。
 * @param text - 输入框原文。
 * @returns token 数；空白表示未填（`undefined`），无法解析返回 `NaN`。
 */
export function parseCapacity(text: string): number | undefined {
  const trimmed = text.trim();
  if (trimmed.length === 0) return undefined;
  const match = CAPACITY_PATTERN.exec(trimmed);
  if (match === null) return Number.NaN;
  const suffix = match[2]?.toLowerCase();
  const scale = suffix === "k" || suffix === "m" ? CAPACITY_SCALE[suffix] : 1;
  const scaled = Number(match[1]) * scale;
  // 小数倍在二进制浮点里会偏几个 ULP，整数意图要拉回整数值。
  const rounded = Math.round(scaled);
  return Math.abs(scaled - rounded) < 1e-6 ? rounded : scaled;
}

/**
 * 把 token 数写回最短且能被 {@link parseCapacity} 读回的形式。
 * @param value - 已存的容量。
 * @returns 输入框文本；非正整数原样写出。
 */
export function formatCapacity(value: number | undefined): string {
  if (value === undefined || !Number.isInteger(value) || value <= 0) return value === undefined ? "" : String(value);
  if (value % CAPACITY_SCALE.m === 0) return `${String(value / CAPACITY_SCALE.m)}M`;
  if (value % CAPACITY_SCALE.k === 0) return `${String(value / CAPACITY_SCALE.k)}K`;
  return String(value);
}

/** 缺省的最大输出预算：端点没披露时按此值请求，够放下 20 条审核结论的 JSON。 */
export const DEFAULT_MAX_OUTPUT_TOKENS = 4096;

/**
 * 规范化一份模型档案，丢弃非法字段而不是整份拒收。
 * @param raw - 来自设置表、探测回复或表单的原始值。
 * @returns 只含合法字段的档案。
 */
export function normalizeModelProfile(raw: unknown): AiModelProfile {
  const src = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const out: AiModelProfile = {};
  const positive = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
  const contextWindow = positive(src.contextWindow);
  if (contextWindow !== undefined) out.contextWindow = contextWindow;
  const maxOutputTokens = positive(src.maxOutputTokens);
  if (maxOutputTokens !== undefined) out.maxOutputTokens = maxOutputTokens;
  if (typeof src.vision === "boolean") out.vision = src.vision;
  if (Array.isArray(src.reasoningEfforts)) {
    const rows: AiReasoningEffort[] = [];
    for (const row of src.reasoningEfforts) {
      if (!row || typeof row !== "object" || Array.isArray(row)) continue;
      const entry = row as Record<string, unknown>;
      const level = typeof entry.level === "string" ? entry.level.trim() : "";
      if (!level) continue;
      const value = typeof entry.value === "string" ? entry.value.trim() : "";
      // off 是唯一允许空值的档位：它表示「不思考」，没有对应的 API 参数。
      if (!value && level !== "off") continue;
      if (rows.some((r) => r.level === level)) continue;
      rows.push({ level, value });
    }
    out.reasoningEfforts = rows;
  }
  return out;
}

/**
 * 把选中的档位翻译成要发给端点的 API 参数值。
 * @param profile - 模型档案。
 * @param level - 设置里选中的档位；空串表示按端点默认，不发任何参数。
 * @returns 档位对应的线上写法；`null` 表示该档位明确要求关闭思考，`undefined` 表示不发。
 */
export function resolveReasoningValue(
  profile: AiModelProfile | undefined,
  level: string | undefined,
): { level: string; value: string | null } | undefined {
  if (!level) return undefined;
  const row = profile?.reasoningEfforts?.find((r) => r.level === level);
  if (!row) return undefined;
  return { level: row.level, value: row.value === "" ? null : row.value };
}
