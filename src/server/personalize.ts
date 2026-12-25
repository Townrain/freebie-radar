import { all, dbRevision, excludeWritesFromRevision, get, run, totalChanges, tx } from "./db.ts";
import { CATEGORY_SET } from "../shared/taxonomy.ts";
import { clusterOfCategory } from "./rank/clusters.ts";

/**
 * P2 个性化重排：只读查库 + 纯计算，不写库、不动召回、不动打分。
 *
 * 核心算法（相对 P1 的升级）：
 *   1. PBM 归一化位置去偏：w_norm(p, N) = (1 / log2(2 + p)) / mean(1 / log2(2 + 0..N-1))，
 *      任意批长下均值恒为 1.0；分子不加权、分母按曝光倾向加权，后排点击得到合理反偏抬升，
 *      修正 P1 分子分母同乘 1/(1+p) 放大首位马太效应的反方向缺陷。
 *   2. 7 同质兴趣簇 + 两级 Leave-One-Out 经验贝叶斯收缩：
 *      拆开 `CATEGORY_GROUPS` 里混杂 13 类的 `freebie` 大桶；细分类向「同簇兄弟先验」收缩，
 *      兄弟先验向用户经验均值收缩，彻底避免双重计数与小样本单次收藏撞顶。
 *   3. 正负双通道连续经验贝叶斯映射：
 *      正通道（收藏 1.0 / 点赞 0.5 / 点开原文 opened_at 0.2，取最高档）使用 C¹ 平滑有界偏好比
 *      （r ≥ 1 走 log₂(r)，r < 1 走 (r-1)/ln 2 防未碰分类 15 条曝光即砸穿 0.85 地板）；
 *      负通道（用户手动关闭 hidden / ignored_at 非空）以 `qBase = posRamp × (totalNeg / totalExp)`
 *      作为经验贝叶斯先验基线，仅惩罚高于用户日常关闭习惯的超额关闭率，使活跃混合用户因子中位数
 *      锚定在 1.00 附近，同时在纯负反馈（posRamp = 0）下未关闭分类严格停在 1.000。
 *   4. 低基数多因子融合（category + kind + obtain）：
 *      仅对真实存在基础区分度的维度分配权重（默认 0.60 / 0.20 / 0.20，无区分度维度自动归零并重归一化），
 *      不让单类 UCB 或全员等值负反馈稀释其他维度。
 *   5. `(source_id, cluster, day)` 无状态连续门控：
 *      按来源×同质簇×日单位折算关闭率，30 天衰减 + (+1/+10) 收缩，rate ∈ [15%, 30%] 线性映射
 *      gate ∈ [1.0, 0.80]；踩综合源里的 game/lottery 不连坐同源 ai/vps，无新曝光自动恢复。
 *   6. Gamma-Poisson UCB 轻量探索 + 列表级贪心多样性打散：
 *      低曝光且无负反馈的细分类获得温和确定性探索加成（随衰减自动重探索，不需永久毕业状态机）；
 *      ≥ 3 类候选池启用温和同类别/同来源贪心去冗余，防单日热点刷屏。
 *
 * 曝光来源与行为源仍按站点形态与登录态分流（`user_push_logs` 仅认 `ok = 1` 投递成功记录，
 * 跨日志同一条目按单次曝光去重，同日优先保留批长更大的记录）：
 *   公开站 → user_push_logs / user_item_states；
 *   自建站 → digests / (未登录: items 全局列；已登录: items 全局列 ∪ user_item_states 按字段合并)。
 *
 * 没有任何行为或曝光样本太少的用户返回非激活 Profile / 空 Map —— 调用方据此保持原顺序，
 * 守住「默认关闭 / 未登录 / 无行为时逐条一致」的红线。
 */

const DAY_MS = 86_400_000;
/** 只用最近 60 天的曝光日志算偏好（与 retention.exposureDays / pushLogDays 默认 60 天对齐） */
const WINDOW_DAYS = 60;
/** 行为与曝光统一 30 天半衰期 */
const HALF_LIFE_DAYS = 30;
/** 缓存 TTL：正常请求不会每秒重扫一遍日志 */
const CACHE_TTL_MS = 60_000;
/** 去重后曝光条目不足这个数就认为样本太少，不做个性化（冷启动抖动） */
export const MIN_EXPOSURE_ITEMS = 20;
/** 单个分类（或其所属同质簇）的去重曝光样本不足这个数时不单独出偏好 */
const MIN_CATEGORY_ITEMS = 5;
/** 零活跃保护：衰减后总有效行为证据低于此值时跳过个性化 */
export const MIN_TOTAL_ACTIVITY = 0.5;

/** 偏好因子钳制区间（自动贝叶斯） */
export const MIN_MULTIPLIER = 0.85;
export const MAX_MULTIPLIER = 1.15;
/** 叠加来源门控后的自动总因子下限（避免压死条目出现机会） */
export const MIN_TOTAL_MULTIPLIER = 0.80;
/** 可选手动分类微调倍率区间（默认 1.00 = 纯自动不干预） */
export const MANUAL_MIN_MULTIPLIER = 0.70;
export const MANUAL_MAX_MULTIPLIER = 1.30;
/** 自动倍率 × 手动微调的最终总因子钳制区间（防止手动值把低质水帖顶到最前） */
export const COMBINED_MIN_MULTIPLIER = 0.65;
export const COMBINED_MAX_MULTIPLIER = 1.35;

export const EXPOSURE_SOURCES = ["web", "bot", "bot_daily", "bot_instant"] as const;
export type ExposureSource = (typeof EXPOSURE_SOURCES)[number];

/** 两级经验贝叶斯收缩强度（等效归一化曝光数） */
const ALPHA_CLUSTER = 25;
const ALPHA_CAT = 15;
const ALPHA_FACTOR = 25;
/** 正通道总体活跃度平滑斜坡，防止极少量衰减残差被比值放大 */
const POS_ACTIVITY_PRIOR = 0.5;
/** 负通道超额关闭率的对数映射增益 */
const NEG_GAIN = 4.0;
/** 偏好比映射到乘子的斜率：正侧 2x → +1.0 对应 1.15，负侧 C¹ 线性延拓防未碰分类过早触底 */
const FACTOR_SLOPE = 0.15;

/** 多因子基础权重（仅在对应维度存在非零区分度时参与并重归一化） */
const WEIGHT_CATEGORY = 0.60;
const WEIGHT_KIND = 0.20;
const WEIGHT_OBTAIN = 0.20;

/** 来源×兴趣簇连续门控参数（(source_id, cluster, day) 单位） */
const GATE_PRIOR_NUM = 1;
const GATE_PRIOR_DEN = 10;
const GATE_LOW_RATE = 0.15;
const GATE_RATE_SPAN = 0.15;
const GATE_MAX_DROP = 0.20;

/** Gamma-Poisson UCB 轻量探索（仅作用于低有效曝光且无关闭记录的细分类） */
const UCB_EXPOSURE_THRESHOLD = 8;
const UCB_BETA = 0.25;
const MAX_UCB_LOG_BONUS = 0.25;

/** 列表级贪心多样性打散（仅在候选池包含 ≥ 3 个不同细分类时生效） */
const DIVERSITY_MIN_CATEGORIES = 3;
const DIVERSITY_CAT_DECAY = 0.96;
const DIVERSITY_SRC_DECAY = 0.98;
const DIVERSITY_MAX_STEPS = 3;

const STARRED_WEIGHT = 1;
const LIKED_WEIGHT = 0.5;
const OPENED_WEIGHT = 0.2;
const HIDDEN_WEIGHT = -0.5;
/** SQLite 单条语句的参数上限远大于此，分块只是避免极端用户把 IN 列表撑爆 */
const MAX_IN_PARAMS = 400;

/**
 * 自建站（selfhost）哨兵 userId = 0。
 * users 建表 DDL 带 `CHECK (id > 0)`（db.ts v28 / v41 / v44），物理保证不与真实用户撞键。
 */
export const SELFHOST_USER_ID = 0;

function isSelfhost(userId: number): boolean {
  return userId === SELFHOST_USER_ID;
}

/** 30 天半衰期：60 天前的信号只剩 1/4。 */
export function timeDecay(ageDays: number): number {
  return 0.5 ** (Math.max(0, ageDays) / HALF_LIFE_DAYS);
}

const normCache = new Map<number, number>();

function batchMeanRawPropensity(batchSize: number): number {
  const n = Math.max(1, Math.floor(batchSize));
  const cached = normCache.get(n);
  if (cached !== undefined) return cached;
  let sum = 0;
  for (let i = 0; i < n; i += 1) sum += 1 / Math.log2(2 + i);
  const mean = sum / n;
  if (normCache.size < 256) normCache.set(n, mean);
  return mean;
}

/**
 * PBM 归一化位置曝光倾向（position 从 0 起；默认按 18 条批长归一化）。
 *
 * 任意批长 N 下均值恒为 1.0，使曝光分母与正证据分子保持同一量纲：
 *   - 靠前位置（如第 1 位）倾向值高，分母曝光成本更大；
 *   - 靠后位置（如第 12/18 位）倾向值低，用户仍愿意点击/收藏说明真实兴趣更强，
 *     除以更小分母后获得合理的反偏抬升（与 P1 放大首位偏置的方向相反）。
 */
export function positionWeight(position: number, batchSize = 18): number {
  const p = Math.max(0, position);
  const raw = 1 / Math.log2(2 + p);
  return raw / batchMeanRawPropensity(batchSize);
}

/**
 * 一条状态行的行为权重：收藏 1.0 > 点赞 0.5 > 关闭 -0.5 > 点开原文(opened_at) 0.2。
 *
 * - 取最高优先级档位、不累加；
 * - 关闭(-0.5) 排在点开原文(+0.2) 之前作为否决位（先点开再关掉必须判负）；
 * - 仅认 `opened_at`（点击外链打开原文），不再认纯手动标已读 `read_at`（防止一键「全部标已读」污染正信号）。
 */
export function behaviorWeight(state: {
  starred: number;
  liked?: number;
  opened_at?: string | null;
  read_at?: string | null;
  hidden: number;
}): number {
  if (state.starred === 1) return STARRED_WEIGHT;
  if (state.liked === 1) return LIKED_WEIGHT;
  if (state.hidden === 1) return HIDDEN_WEIGHT;
  if (state.opened_at) return OPENED_WEIGHT;
  return 0;
}

type ExposureEntry = { itemId: number; feature: ItemFeatureRow | null };

/** 读取一条曝光快照的条目特征；分类必须是词表内的合法值，否则视为无快照（防直写脏快照）。 */
function snapshotFeatureOf(value: Record<string, unknown>, id: number): ItemFeatureRow | null {
  if (typeof value.category !== "string" || !CATEGORY_SET.has(value.category)) return null;
  const str = (v: unknown) => (typeof v === "string" ? v : null);
  return {
    id,
    category: value.category,
    kind: str(value.kind),
    obtain: str(value.obtain),
    source_id: str(value.source_id),
  };
}

/**
 * 解析一次曝光记录的条目（兼容旧数字数组与带特征快照的对象数组）。
 *
 * `user_exposures` 新行写 `[{id, category, kind, obtain, source_id}]` 快照，让 60 天曝光窗口
 * 不再依赖 items 在库（itemDays 调短、条目被 retention 清理后曝光与分类偏好仍完整计入）；
 * digests / push_log / user_push_logs 的历史格式仍是数字数组，读侧按 items 在库补齐特征。
 */
export function parseExposureEntries(raw: string): ExposureEntry[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const seen = new Set<number>();
  const entries: ExposureEntry[] = [];
  for (const value of parsed) {
    const isObj = typeof value === "object" && value !== null && !Array.isArray(value);
    const rawId = isObj ? (value as Record<string, unknown>).id : value;
    const id = typeof rawId === "number" ? rawId : Number(rawId);
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    entries.push({
      itemId: id,
      feature: isObj ? snapshotFeatureOf(value as Record<string, unknown>, id) : null,
    });
  }
  return entries;
}

/** 解析一次推送/日报的 item_ids（只取条目 ID；快照特征用 parseExposureEntries）。 */
export function parseExposureIds(raw: string): number[] {
  return parseExposureEntries(raw).map((entry) => entry.itemId);
}

/** "unbound" 只用于 GET /api/bot/preferences 的未绑定 Bot 响应，不会由画像计算产出。 */
export type PreferenceProfileReason = "ok" | "manual_only" | "cold_start" | "no_activity" | "no_spread" | "unbound";

export type PreferenceProfileMeta = {
  /** 近 60 天去重曝光条目数 */
  exposureCount: number;
  /** 冷启动所需去重曝光门槛 */
  minExposures: number;
  /** 衰减后有效互动权重总和 */
  totalActivity: number;
  /** 激活所需有效互动门槛 */
  minActivity: number;
  /** 当前状态说明 */
  reason: PreferenceProfileReason;
};

export type PreferenceProfile = {
  /** 是否存在可生效的个人偏好（自动画像激活或存在手动微调）；false 时调用方原样返回 */
  active: boolean;
  /** 自动贝叶斯模型是否已激活 */
  bayesianActive: boolean;
  /** 每个细分类的最终生效类别倍率（自动 × 手动；无手动微调时为 [0.85, 1.15]，恰好 1.0 不写入） */
  categoryMultipliers: Map<string, number>;
  /** 每个细分类的纯自动贝叶斯倍率（[0.85, 1.15]，恰好 1.0 不写入） */
  autoCategoryMultipliers: Map<string, number>;
  /** 用户可选手动分类微调倍率（[0.70, 1.30]，恰好 1.0 不写入） */
  manualOverrides: Map<string, number>;
  /** 每个达标细分类的对数偏好比（含低曝光 UCB 温和加成） */
  categoryLogRatio: Map<string, number>;
  /** 每个达标同质兴趣簇的对数偏好比（供极低曝光/未见细分类继承簇偏好） */
  clusterLogRatio: Map<string, number>;
  /** 内容形态 (kind) 对数偏好比 */
  kindLogRatio: Map<string, number>;
  /** 获取方式 (obtain) 对数偏好比 */
  obtainLogRatio: Map<string, number>;
  /** `(source_id, cluster)` 连续门控系数（仅存 < 1.0 的条目，区间 [0.80, 1.0)） */
  sourceClusterGates: Map<string, number>;
  /** 诊断元数据：供前端与 Bot 展示冷启动进度与激活原因 */
  meta: PreferenceProfileMeta;
};

function makeInactiveProfile(
  manualOverrides: Map<string, number>,
  meta: Omit<PreferenceProfileMeta, "minExposures" | "minActivity" | "reason">,
  inactiveReason: "cold_start" | "no_activity" | "no_spread",
): PreferenceProfile {
  const hasManual = manualOverrides.size > 0;
  const categoryMultipliers = new Map<string, number>();
  if (hasManual) {
    for (const [cat, mult] of manualOverrides) {
      if (Math.abs(mult - 1) > 1e-6) categoryMultipliers.set(cat, mult);
    }
  }
  return {
    active: hasManual,
    bayesianActive: false,
    categoryMultipliers,
    autoCategoryMultipliers: new Map(),
    manualOverrides,
    categoryLogRatio: new Map(),
    clusterLogRatio: new Map(),
    kindLogRatio: new Map(),
    obtainLogRatio: new Map(),
    sourceClusterGates: new Map(),
    meta: {
      exposureCount: meta.exposureCount,
      minExposures: MIN_EXPOSURE_ITEMS,
      totalActivity: Math.round(meta.totalActivity * 100) / 100,
      minActivity: MIN_TOTAL_ACTIVITY,
      reason: hasManual ? "manual_only" : inactiveReason,
    },
  };
}

/** 规范化并钳制手动分类倍率到 [0.70, 1.30]（保留两位小数）。 */
export function clampManualMultiplier(value: number): number {
  const clamped = Math.min(MANUAL_MAX_MULTIPLIER, Math.max(MANUAL_MIN_MULTIPLIER, value));
  return Math.round(clamped * 100) / 100;
}

/**
 * 读取用户的可选手动分类微调倍率（按 user_id 严格隔离：自建未登录为 0，已登录为真实 userId）。
 */
export function loadManualOverrides(userId: number): Map<string, number> {
  const result = new Map<string, number>();
  const rows = all<{ category: string; multiplier: number }>(
    "SELECT category, multiplier FROM user_preference_overrides WHERE user_id = ?",
    userId,
  );
  for (const row of rows) {
    if (!CATEGORY_SET.has(row.category) || !Number.isFinite(row.multiplier)) continue;
    const clamped = clampManualMultiplier(row.multiplier);
    if (Math.abs(clamped - 1) > 1e-4) result.set(row.category, clamped);
  }
  return result;
}

/**
 * 保存用户的可选手动分类微调倍率：
 * - 值为 null 或等于 1.00 时移除该分类的手动干预（回落纯自动）；
 * - replaceAll=true 时整份替换（未列出的分类恢复 1.00）。
 */
export function saveManualOverrides(
  userId: number,
  patch: Record<string, number | null>,
  options: { replaceAll?: boolean } = {},
): Map<string, number> {
  const entries = Object.entries(patch);
  for (const [category, raw] of entries) {
    if (!CATEGORY_SET.has(category)) {
      throw new Error(`未知分类：${category}`);
    }
    if (raw !== null && (typeof raw !== "number" || !Number.isFinite(raw))) {
      throw new Error(`分类 ${category} 的倍率无效`);
    }
  }
  const now = new Date().toISOString();
  tx(() => {
    if (options.replaceAll) {
      run("DELETE FROM user_preference_overrides WHERE user_id = ?", userId);
    }
    for (const [category, raw] of entries) {
      if (raw === null) {
        run("DELETE FROM user_preference_overrides WHERE user_id = ? AND category = ?", userId, category);
        continue;
      }
      const value = clampManualMultiplier(raw);
      if (Math.abs(value - 1) <= 1e-4) {
        run("DELETE FROM user_preference_overrides WHERE user_id = ? AND category = ?", userId, category);
      } else {
        run(
          `INSERT INTO user_preference_overrides (user_id, category, multiplier, updated_at)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(user_id, category) DO UPDATE SET multiplier = excluded.multiplier, updated_at = excluded.updated_at`,
          userId,
          category,
          value,
          now,
        );
      }
    }
  });
  return loadManualOverrides(userId);
}

/** 清空某用户的全部手动分类微调（恢复纯贝叶斯自动）。 */
export function resetManualOverrides(userId: number): void {
  run("DELETE FROM user_preference_overrides WHERE user_id = ?", userId);
}

const AUTO_RESET_SETTING_PREFIX = "personalize_reset_at:";

function autoResetSettingKey(userId: number): string {
  return `${AUTO_RESET_SETTING_PREFIX}${userId}`;
}

/** 读取用户最近一次「重置自动学习」的水位线（ISO 时间戳），无记录返回 null。 */
export function loadAutoResetAt(userId: number): string | null {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key = ?", autoResetSettingKey(userId));
  return row?.value || null;
}

/** 删号时顺手清理自动学习重置水位线（不抬高 dbRevision）。 */
export function clearAutoResetWatermark(userId: number): void {
  const beforeChanges = totalChanges();
  run("DELETE FROM settings WHERE key = ?", autoResetSettingKey(userId));
  excludeWritesFromRevision(Math.max(0, totalChanges() - beforeChanges));
  clearPersonalizeCacheForUser(userId);
}

/**
 * 重置用户自动学习画像：
 * - 清空该用户在 `user_exposures` 中的个人曝光记录；
 * - 记下重置水位线 `personalize_reset_at:<userId>`，让历史日报/推送日志不再参与自动画像计算（且不删除历史日报与推送归档）；
 * - 完整保留 `user_preference_overrides` 手动分类微调；
 * - 不递增 `dbRevision()`，不击穿公共读缓存，只失效当前用户内存缓存。
 */
export function resetAutoLearning(userId: number, now = Date.now()): { deletedExposures: number; resetAt: string } {
  const resetAt = new Date(now).toISOString();
  const beforeChanges = totalChanges();
  let deletedExposures = 0;
  tx(() => {
    const res = run("DELETE FROM user_exposures WHERE user_id = ?", userId);
    deletedExposures = Number(res.changes ?? 0);
    run(
      `INSERT INTO settings (key, value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      autoResetSettingKey(userId),
      resetAt,
      resetAt,
    );
  });
  excludeWritesFromRevision(Math.max(0, totalChanges() - beforeChanges));
  clearPersonalizeCacheForUser(userId);
  return { deletedExposures, resetAt };
}

/** 偏好倍率边界常量：供偏好画像与未绑定 Bot 响应共享，避免前后字段漂移。 */
export const PERSONALIZE_BOUNDS = {
  autoMin: MIN_MULTIPLIER,
  autoMax: MAX_MULTIPLIER,
  manualMin: MANUAL_MIN_MULTIPLIER,
  manualMax: MANUAL_MAX_MULTIPLIER,
  combinedMin: COMBINED_MIN_MULTIPLIER,
  combinedMax: COMBINED_MAX_MULTIPLIER,
} as const;

export type RecordExposureOptions = {
  createdAt?: string;
  /** 仅允许 status='active' 的条目（公开站曝光口径；自建站可允许人工关闭但绝不允许 AI 关闭 / 软删 / 不存在） */
  activeOnly?: boolean;
};

/**
 * 写入一条独立曝光记录（Web 浏览 / 外部 Bot 日报与即时推送）。
 *
 * - 落到独立表 `user_exposures`，绝不污染 `user_push_logs` 与每小时推送配额统计；
 * - 写入前按真实在库且可见的 `items` 校验过滤，剔除不存在、已软删、待审核或 AI 判噪关闭的伪造/失效 ID，
 *   保留入参顺序（供 PBM 位置去偏使用），避免伪造 ID 刷满冷启动门槛。
 */
export function recordUserExposure(
  userId: number,
  source: ExposureSource,
  itemIds: readonly number[],
  createdAtOrOpts: string | RecordExposureOptions = new Date().toISOString(),
): { recorded: number; skipped: number } {
  const opts: RecordExposureOptions =
    typeof createdAtOrOpts === "string" ? { createdAt: createdAtOrOpts } : createdAtOrOpts;
  const createdAt = opts.createdAt ?? new Date().toISOString();
  const safeSource: ExposureSource = (EXPOSURE_SOURCES as readonly string[]).includes(source) ? source : "bot";
  const seen = new Set<number>();
  const clean: number[] = [];
  for (const value of itemIds) {
    const id = typeof value === "number" ? value : Number(value);
    if (!Number.isSafeInteger(id) || id <= 0 || seen.has(id)) continue;
    seen.add(id);
    clean.push(id);
    if (clean.length >= 200) break;
  }
  if (!clean.length) return { recorded: 0, skipped: 0 };

  const visibilitySql = opts.activeOnly
    ? "status = 'active'"
    : "(status = 'active' OR (status = 'ignored' AND ignored_by IS NOT 'ai'))";
  const existing = new Map<number, ItemFeatureRow>();
  for (const chunk of chunks(clean)) {
    const rows = all<ItemFeatureRow>(
      `SELECT id, category, kind, obtain, source_id FROM items WHERE deleted_at IS NULL AND ${visibilitySql} AND id IN (${chunk.map(() => "?").join(",")})`,
      ...chunk,
    );
    for (const r of rows) existing.set(r.id, r);
  }
  const valid = clean.filter((id) => existing.has(id));
  const skipped = clean.length - valid.length;
  if (!valid.length) return { recorded: 0, skipped };

  // 快照条目特征（分类/形态/获取方式/来源）：60 天曝光窗口从此不依赖 items 在库，
  // itemDays 调短、条目被 retention 清理后，曝光计数与分类偏好仍按原口径计算。
  const snapshot = valid.map((id) => {
    const row = existing.get(id)!;
    return { id, category: row.category, kind: row.kind, obtain: row.obtain, source_id: row.source_id };
  });
  const beforeChanges = totalChanges();
  run(
    "INSERT INTO user_exposures (user_id, source, item_ids, count, created_at) VALUES (?, ?, ?, ?, ?)",
    userId,
    safeSource,
    JSON.stringify(snapshot),
    valid.length,
    createdAt,
  );
  // 曝光是高频个人写入：从 dbRevision() 中扣除本次写入，避免匿名公开读缓存（/api/items 等按
  // dbRevision 失效）被每一次曝光上报整表打穿；只清该用户的偏好缓存让新曝光对本人立即可见。
  excludeWritesFromRevision(Math.max(0, totalChanges() - beforeChanges));
  clearPersonalizeCacheForUser(userId);
  return { recorded: valid.length, skipped };
}

export type PreferenceSnapshot = {
  active: boolean;
  bayesianActive: boolean;
  reason: PreferenceProfileReason;
  exposureCount: number;
  minExposures: number;
  totalActivity: number;
  minActivity: number;
  bounds: {
    autoMin: number;
    autoMax: number;
    manualMin: number;
    manualMax: number;
    combinedMin: number;
    combinedMax: number;
  };
  categories: Array<{
    category: string;
    auto: number;
    manual: number | null;
    effective: number;
  }>;
  manualOverrides: Record<string, number>;
  sourceClusterGates: Array<{
    sourceId: string;
    cluster: string;
    gate: number;
  }>;
};

/** 序列化偏好档案供 HTTP API（Web / Bot）直接消费。 */
export function serializePreferenceProfile(profile: PreferenceProfile): PreferenceSnapshot {
  const keys = new Set<string>([
    ...profile.autoCategoryMultipliers.keys(),
    ...profile.manualOverrides.keys(),
  ]);
  const categories = [...keys]
    .map((category) => {
      const auto = formatPersonalMultiplier(profile.autoCategoryMultipliers.get(category) ?? 1);
      const manualRaw = profile.manualOverrides.get(category);
      const manual = manualRaw === undefined ? null : formatPersonalMultiplier(manualRaw);
      const effective = formatPersonalMultiplier(profile.categoryMultipliers.get(category) ?? 1);
      return { category, auto, manual, effective };
    })
    .filter((entry) => entry.manual !== null || Math.abs(entry.effective - 1) >= 0.005 || Math.abs(entry.auto - 1) >= 0.005)
    .sort((a, b) => b.effective - a.effective || a.category.localeCompare(b.category));

  const manualOverrides: Record<string, number> = {};
  for (const [category, value] of [...profile.manualOverrides.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    manualOverrides[category] = formatPersonalMultiplier(value);
  }

  const sourceClusterGates = [...profile.sourceClusterGates.entries()]
    .filter(([, gate]) => gate < 0.995)
    .map(([key, gate]) => {
      const sep = key.indexOf("\u0000");
      return {
        sourceId: sep >= 0 ? key.slice(0, sep) : key,
        cluster: sep >= 0 ? key.slice(sep + 1) : "",
        gate: formatPersonalMultiplier(gate),
      };
    })
    .sort((a, b) => a.gate - b.gate || a.sourceId.localeCompare(b.sourceId));

  return {
    active: profile.active,
    bayesianActive: profile.bayesianActive,
    reason: profile.meta.reason,
    exposureCount: profile.meta.exposureCount,
    minExposures: profile.meta.minExposures,
    totalActivity: profile.meta.totalActivity,
    minActivity: profile.meta.minActivity,
    bounds: { ...PERSONALIZE_BOUNDS },
    categories,
    manualOverrides,
    sourceClusterGates,
  };
}

type CacheEntry = { revision: string; at: number; profile: PreferenceProfile };

const MAX_CACHE_ENTRIES = 1000;
const cache = new Map<string, CacheEntry>();

export function personalizeCacheSizeForTests(): number {
  return cache.size;
}

function buildCacheKey(userId: number, allowDigestFallback: boolean): string {
  return JSON.stringify([userId, allowDigestFallback] satisfies [number, boolean]);
}

function gateMapKey(sourceId: string, cluster: string): string {
  return `${sourceId}\u0000${cluster}`;
}

/** 测试与排查用：正常请求靠 dbRevision + TTL 自动失效。 */
export function clearPersonalizeCache(): void {
  cache.clear();
}

/** 只清某个用户的偏好缓存（曝光写入被排除出 dbRevision 后，靠它让新曝光对本人立即可见）。 */
function clearPersonalizeCacheForUser(userId: number): void {
  for (const key of [...cache.keys()]) {
    try {
      const parsed = JSON.parse(key) as [number, boolean];
      if (Array.isArray(parsed) && parsed[0] === userId) cache.delete(key);
    } catch {
      cache.delete(key);
    }
  }
}

/**
 * 构建用户完整多因子偏好档案（带 dbRevision + 60s TTL 缓存）。
 *
 * @param allowDigestFallback 个人推送日志为空时，是否回落到全局日报（自建站传 true，公开站传 false）。
 */
export function buildPreferenceProfile(
  userId: number,
  now = Date.now(),
  allowDigestFallback = isSelfhost(userId),
): PreferenceProfile {
  const revision = dbRevision();
  const key = buildCacheKey(userId, allowDigestFallback);
  const hit = cache.get(key);
  if (hit && hit.revision === revision && Date.now() - hit.at < CACHE_TTL_MS) {
    // Map 迭代序即插入序：命中后删了重插，把最近使用的 key 挪到队尾（LRU）
    cache.delete(key);
    cache.set(key, hit);
    return hit.profile;
  }
  const profile = computePreferenceProfile(userId, now, allowDigestFallback);
  const storedAt = Date.now();
  cache.delete(key);
  cache.set(key, { revision, at: storedAt, profile });
  // 只淘汰最久未使用的条目（Map 队首），不再每次插入整表扫过期
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldest = cache.keys().next();
    if (oldest.done) break;
    cache.delete(oldest.value);
  }
  return profile;
}

/**
 * 每个 category 的偏好倍数（0.85 ~ 1.15）。
 * 返回空 Map 表示「没有可用偏好」，调用方必须保持原顺序。
 */
export function buildCategoryMultipliers(
  userId: number,
  now = Date.now(),
  allowDigestFallback = isSelfhost(userId),
): Map<string, number> {
  return buildPreferenceProfile(userId, now, allowDigestFallback).categoryMultipliers;
}

type BucketAcc = { pos: number; neg: number; exp: number; items: Set<number> };
type GateUnitAcc = { dayDecay: number; items: Set<number>; negDecayByItem: Map<number, number> };

function ensureAcc(map: Map<string, BucketAcc>, key: string): BucketAcc {
  let acc = map.get(key);
  if (!acc) {
    acc = { pos: 0, neg: 0, exp: 0, items: new Set<number>() };
    map.set(key, acc);
  }
  return acc;
}

function addEvidence(acc: BucketAcc, itemId: number, pos: number, neg: number, exp: number): void {
  acc.pos += pos;
  acc.neg += neg;
  acc.exp += exp;
  acc.items.add(itemId);
}

/**
 * C¹ 平滑有界偏好比映射：
 *   - r ≥ 1：log₂(r)（2x 对应 +1.0，对数压缩防热门类虚高）；
 *   - 0 ≤ r < 1：(r - 1) / ln(2)（在 r = 1 处与 log₂(r) 共享值 0 与导数 1/ln(2)，且下界有界为 -1.4427，
 *     避免 15–20 条未碰分类直接砸穿 0.85 地板而与主动关闭的分类混成同一端点）。
 */
function ratioToLogScore(ratio: number): number {
  const x = Math.max(ratio, 1e-4);
  return x >= 1 ? Math.log2(x) : (x - 1) / Math.LN2;
}

/** 单维度（kind / obtain）对称经验贝叶斯偏好比（与分类维共享同一套正负基线口径）。 */
function computeFlatDimensionLogRatios(
  stats: Map<string, BucketAcc>,
  minItems: number,
  alpha: number,
  posRamp: number,
  muPos: number,
  qBase: number,
  hasPos: boolean,
  hasNeg: boolean,
): Map<string, number> {
  const raw = new Map<string, number>();
  let lowest = Number.POSITIVE_INFINITY;
  let highest = Number.NEGATIVE_INFINITY;
  for (const [key, acc] of stats) {
    if (acc.items.size < minItems || acc.exp <= 0) continue;
    let ellPos = 0;
    if (hasPos && muPos > 0) {
      const rate = (acc.pos + alpha * muPos) / (acc.exp + alpha);
      ellPos = posRamp * ratioToLogScore(rate / muPos);
    }
    let ellNeg = 0;
    if (hasNeg) {
      const q = (acc.neg + alpha * qBase) / (acc.exp + alpha);
      ellNeg = Math.log2(1 + NEG_GAIN * Math.max(0, q - qBase));
    }
    const delta = ellPos - ellNeg;
    if (!Number.isFinite(delta)) continue;
    raw.set(key, delta);
    lowest = Math.min(lowest, delta);
    highest = Math.max(highest, delta);
  }
  // 单一值或全部相同时无区分度，返回空 Map 避免稀释其他维度权重
  if (raw.size < 2 || highest - lowest < 1e-6) return new Map();
  const out = new Map<string, number>();
  for (const [key, delta] of raw) {
    if (Math.abs(delta) > 1e-6) out.set(key, delta);
  }
  return out;
}

function computePreferenceProfile(userId: number, now: number, allowDigestFallback: boolean): PreferenceProfile {
  const manualOverrides = loadManualOverrides(userId);
  const since = new Date(now - WINDOW_DAYS * DAY_MS).toISOString();
  const resetAt = loadAutoResetAt(userId);
  // 若用户执行过「重置自动学习」且水位线落在近 60 天窗内，历史日报 / 推送日志 / 哨兵回落曝光须严格晚于 resetAt
  const useResetCutoff = Boolean(resetAt && resetAt >= since);
  const sharedCutoff = useResetCutoff ? resetAt! : since;
  const sharedCmp = useResetCutoff ? ">" : ">=";
  const recentDigests = () =>
    all<{ item_ids: string; created_at: string }>(
      `SELECT item_ids, created_at FROM digests WHERE (kind IS NULL OR kind = 'daily') AND created_at ${sharedCmp} ? ORDER BY created_at DESC`,
      sharedCutoff,
    );
  const recentGlobalPushLogs = () =>
    all<{ item_ids: string; created_at: string }>(
      `SELECT item_ids, created_at FROM push_log WHERE ok = 1 AND created_at ${sharedCmp} ? ORDER BY created_at DESC`,
      sharedCutoff,
    );
  const recentUserExposures = (uid: number, applyResetCutoff = false) =>
    all<{ item_ids: string; created_at: string }>(
      `SELECT item_ids, created_at FROM user_exposures WHERE user_id = ? AND created_at ${applyResetCutoff && useResetCutoff ? ">" : ">="} ? ORDER BY created_at DESC`,
      uid,
      applyResetCutoff && useResetCutoff ? sharedCutoff : since,
    );
  const recentUserPushLogs = (uid: number) =>
    all<{ item_ids: string; created_at: string }>(
      // 仅统计实际投递成功（ok = 1）的推送日志，失败推送用户并未真正看到，不得稀释冷启动与曝光分母
      `SELECT item_ids, created_at FROM user_push_logs WHERE user_id = ? AND ok = 1 AND created_at ${sharedCmp} ? ORDER BY created_at DESC`,
      uid,
      sharedCutoff,
    );

  // 合并全部属于该身份的曝光源（不再「有 1 条 user_push_logs 就切断历史 digests 回落」）：
  // - 自建站哨兵 (userId=0)：digests ∪ push_log(ok=1) ∪ user_exposures(0)（不读其他用户的 user_push_logs）；
  // - 公开站登录用户：user_push_logs(userId, ok=1) ∪ user_exposures(userId)；
  // - 自建站登录用户 (allowDigestFallback=true)：在上述个人曝光基础上并入全站 digests / push_log / user_exposures(0)。
  const logs = isSelfhost(userId)
    ? [...recentDigests(), ...recentGlobalPushLogs(), ...recentUserExposures(SELFHOST_USER_ID)]
    : [
        ...recentUserPushLogs(userId),
        ...recentUserExposures(userId),
        ...(allowDigestFallback ? [...recentDigests(), ...recentGlobalPushLogs(), ...recentUserExposures(SELFHOST_USER_ID, true)] : []),
      ];
  if (logs.length > 1) {
    logs.sort((a, b) => (b.created_at || "").localeCompare(a.created_at || ""));
  }

  // 按条目去重曝光：同一条目同时进入 instant + daily 等多次推送时，用户行为表仅存 1 份状态，
  // 若逐条重复累加会把单次行为放大成 2×/3×；同日优先保留批长更大的记录（如日报位置分布），跨日保留较新记录（logs 已倒序）。
  const exposureByItem = new Map<
    number,
    { itemId: number; wPos: number; dExp: number; day: string; batchSize: number; feature: ItemFeatureRow | null }
  >();
  for (const log of logs) {
    const entries = parseExposureEntries(log.item_ids);
    if (!entries.length) continue;
    const at = Date.parse(log.created_at);
    const dExp = timeDecay(Number.isFinite(at) ? (now - at) / DAY_MS : 0);
    const day = (log.created_at || "").slice(0, 10) || "unknown";
    const batchSize = entries.length;
    entries.forEach((entry, position) => {
      const existing = exposureByItem.get(entry.itemId);
      if (!existing || (existing.day === day && batchSize > existing.batchSize)) {
        exposureByItem.set(entry.itemId, {
          itemId: entry.itemId,
          wPos: positionWeight(position, batchSize),
          dExp,
          day,
          batchSize,
          // 同一条目跨日志合并时保留已有的特征快照（user_exposures 快照优先于旧数字数组）
          feature: entry.feature ?? existing?.feature ?? null,
        });
      } else if (entry.feature && !existing.feature) {
        existing.feature = entry.feature;
      }
    });
  }
  // 曝光特征优先用 user_exposures 写入时的快照（60 天窗口不依赖 items 在库，itemDays 调短后
  // 曝光计数与分类偏好仍一致）；digests / push_log / user_push_logs 的数字数组没有快照，
  // 仍要求 items 在库且带有效分类，挡住不存在/已清理的历史 ID 击穿 20 条冷启动门槛。
  const rawIds = [...exposureByItem.keys()];
  const features = loadItemFeatures(rawIds.filter((id) => !exposureByItem.get(id)?.feature));
  const featureOf = (exposure: { itemId: number; feature: ItemFeatureRow | null }) =>
    exposure.feature ?? features.get(exposure.itemId) ?? null;
  const exposures = [...exposureByItem.values()].filter((e) => Boolean(featureOf(e)?.category));
  const exposureCount = exposures.length;
  if (exposureCount < MIN_EXPOSURE_ITEMS) {
    // 冷启动阶段仍统计已曝光条目的真实有效互动权重，避免面板与 /prefs 误显示 0.00 / 0.5
    let totalActivity = 0;
    if (exposureCount > 0) {
      const coldIds = exposures.map((e) => e.itemId);
      const coldBehaviors = loadBehaviorEvidence(userId, coldIds, now, isSelfhost(userId) || allowDigestFallback);
      for (const exposure of exposures) {
        const ev = coldBehaviors.get(exposure.itemId);
        if (ev) totalActivity += ev.pos + ev.neg;
      }
    }
    return makeInactiveProfile(manualOverrides, { exposureCount, totalActivity }, "cold_start");
  }

  const ids = exposures.map((e) => e.itemId);
  const behaviors = loadBehaviorEvidence(userId, ids, now, isSelfhost(userId) || allowDigestFallback);

  const catStats = new Map<string, BucketAcc>();
  const clusterStats = new Map<string, BucketAcc>();
  const kindStats = new Map<string, BucketAcc>();
  const obtainStats = new Map<string, BucketAcc>();
  const gateUnits = new Map<string, GateUnitAcc>();

  let totalPos = 0;
  let totalNeg = 0;
  let totalExp = 0;

  for (const exposure of exposures) {
    const feat = featureOf(exposure);
    if (!feat?.category) continue;
    const cluster = clusterOfCategory(feat.category)!;
    const ev = behaviors.get(exposure.itemId);
    // 若用户近期与较早曝光的条目产生了新交互，按较晚时间算其有效曝光衰减，避免 s/e 超过 1/w_norm 虚高
    const dEff = ev?.hasAction ? Math.max(exposure.dExp, ev.decay) : exposure.dExp;
    const exp = exposure.wPos * dEff;
    const pos = ev ? ev.pos : 0;
    const neg = ev ? ev.neg : 0;

    totalPos += pos;
    totalNeg += neg;
    totalExp += exp;

    addEvidence(ensureAcc(catStats, feat.category), exposure.itemId, pos, neg, exp);
    addEvidence(ensureAcc(clusterStats, cluster), exposure.itemId, pos, neg, exp);
    if (feat.kind && feat.kind !== "noise") {
      addEvidence(ensureAcc(kindStats, feat.kind), exposure.itemId, pos, neg, exp);
    }
    if (feat.obtain) {
      addEvidence(ensureAcc(obtainStats, feat.obtain), exposure.itemId, pos, neg, exp);
    }

    if (feat.source_id) {
      const uKey = `${feat.source_id}\u0000${cluster}\u0000${exposure.day}`;
      // 单位衰减取 max(曝光衰减, 关闭衰减)，严格保证 0 <= unitDislike / k <= unit.dayDecay，避免延迟关闭让分子超过分母
      const unitDecay = neg > 0 ? Math.max(exposure.dExp, neg) : exposure.dExp;
      let unit = gateUnits.get(uKey);
      if (!unit) {
        unit = { dayDecay: unitDecay, items: new Set<number>(), negDecayByItem: new Map<number, number>() };
        gateUnits.set(uKey, unit);
      } else {
        unit.dayDecay = Math.max(unit.dayDecay, unitDecay);
      }
      unit.items.add(exposure.itemId);
      if (neg > 0) {
        unit.negDecayByItem.set(exposure.itemId, Math.max(unit.negDecayByItem.get(exposure.itemId) ?? 0, neg));
      }
    }
  }

  const totalActivity = totalPos + totalNeg;
  if (totalExp <= 0 || totalActivity < MIN_TOTAL_ACTIVITY) {
    return makeInactiveProfile(manualOverrides, { exposureCount, totalActivity }, "no_activity");
  }

  const hasPos = totalPos > 1e-9;
  const hasNeg = totalNeg > 1e-9;
  const muPos = hasPos ? totalPos / totalExp : 0;
  const posRamp = hasPos ? totalPos / (totalPos + POS_ACTIVITY_PRIOR) : 0;
  // 负通道经验贝叶斯先验基线：
  //   - 纯负反馈（posRamp = 0）时 qBase = 0 → 未关闭分类严格停在 1.000；
  //   - 混合正负反馈（posRamp → 1）时 qBase → 用户自身平均关闭率 → 仅惩罚「高于本人常规关闭习惯的超额关闭」，
  //     避免把日常关闭习惯当成全域降权而使活跃用户因子中位数下沉到 0.88。
  const qBase = hasNeg ? posRamp * (totalNeg / totalExp) : 0;

  // 1) 同质兴趣簇级对数偏好比（供未独立估计的细分类继承所属簇偏好）
  const clusterLogRatio = new Map<string, number>();
  for (const [cluster, acc] of clusterStats) {
    if (acc.items.size < MIN_CATEGORY_ITEMS || acc.exp <= 0) continue;
    let ellPos = 0;
    if (hasPos && muPos > 0) {
      const rate = (acc.pos + ALPHA_CLUSTER * muPos) / (acc.exp + ALPHA_CLUSTER);
      ellPos = posRamp * ratioToLogScore(rate / muPos);
    }
    let ellNeg = 0;
    if (hasNeg) {
      const q = (acc.neg + ALPHA_CLUSTER * qBase) / (acc.exp + ALPHA_CLUSTER);
      ellNeg = Math.log2(1 + NEG_GAIN * Math.max(0, q - qBase));
    }
    const delta = ellPos - ellNeg;
    if (Number.isFinite(delta) && Math.abs(delta) > 1e-6) clusterLogRatio.set(cluster, delta);
  }

  // 2) 细分类两级 Leave-One-Out 分层经验贝叶斯（兄弟先验 → 细分类，避免双重计数）
  type CatEstimate = { baseDelta: number; ucbBonus: number; mult: number };
  const catEstimates = new Map<string, CatEstimate>();

  for (const [category, acc] of catStats) {
    const cluster = clusterOfCategory(category)!;
    const cl = clusterStats.get(cluster)!;
    // 细分类自身达标，或所属同质簇达标（允许同簇低曝光细分类借力兄弟偏好）
    if (acc.items.size < MIN_CATEGORY_ITEMS && cl.items.size < MIN_CATEGORY_ITEMS) continue;
    if (acc.exp <= 0) continue;

    const sibPos = Math.max(0, cl.pos - acc.pos);
    const sibNeg = Math.max(0, cl.neg - acc.neg);
    const sibExp = Math.max(0, cl.exp - acc.exp);

    let ellPos = 0;
    let parentPos = muPos;
    if (hasPos && muPos > 0) {
      parentPos = (sibPos + ALPHA_CLUSTER * muPos) / (sibExp + ALPHA_CLUSTER);
      const pCat = (acc.pos + ALPHA_CAT * parentPos) / (acc.exp + ALPHA_CAT);
      ellPos = posRamp * ratioToLogScore(pCat / muPos);
    }

    let ellNeg = 0;
    if (hasNeg) {
      const parentNeg = (sibNeg + ALPHA_CLUSTER * qBase) / (sibExp + ALPHA_CLUSTER);
      const qCat = (acc.neg + ALPHA_CAT * parentNeg) / (acc.exp + ALPHA_CAT);
      ellNeg = Math.log2(1 + NEG_GAIN * Math.max(0, qCat - qBase));
    }

    const baseDelta = ellPos - ellNeg;
    if (!Number.isFinite(baseDelta)) continue;

    // Gamma-Poisson UCB 轻量探索：仅针对低有效曝光且无负反馈的细分类
    let ucbBonus = 0;
    if (hasPos && acc.neg <= 1e-9 && acc.exp < UCB_EXPOSURE_THRESHOLD) {
      const aCat = acc.pos + ALPHA_CAT * parentPos;
      const sigmaCat = Math.sqrt(Math.max(aCat, 0)) / (acc.exp + ALPHA_CAT);
      const sigmaRef = Math.sqrt(Math.max(aCat, 0)) / (UCB_EXPOSURE_THRESHOLD + ALPHA_CAT);
      const rawBonus = (UCB_BETA * Math.max(0, sigmaCat - sigmaRef)) / Math.max(muPos, 0.05);
      ucbBonus = Math.min(MAX_UCB_LOG_BONUS, rawBonus * posRamp);
    }

    catEstimates.set(category, {
      baseDelta,
      ucbBonus,
      mult: clampMultiplier(1 + FACTOR_SLOPE * (baseDelta + ucbBonus)),
    });
  }

  // 3) 低基数多因子（kind / obtain）
  const kindLogRatio = computeFlatDimensionLogRatios(kindStats, MIN_CATEGORY_ITEMS, ALPHA_FACTOR, posRamp, muPos, qBase, hasPos, hasNeg);
  const obtainLogRatio = computeFlatDimensionLogRatios(obtainStats, MIN_CATEGORY_ITEMS, ALPHA_FACTOR, posRamp, muPos, qBase, hasPos, hasNeg);

  // 4) `(source_id, cluster, day)` 无状态连续门控
  const gateAgg = new Map<string, { num: number; den: number }>();
  for (const [uKey, unit] of gateUnits) {
    const k = unit.items.size;
    if (k <= 0) continue;
    const sep1 = uKey.indexOf("\u0000");
    const sep2 = uKey.indexOf("\u0000", sep1 + 1);
    const scKey = uKey.slice(0, sep2);
    let unitDislike = 0;
    for (const negDecay of unit.negDecayByItem.values()) unitDislike += negDecay;
    const agg = gateAgg.get(scKey) ?? { num: 0, den: 0 };
    agg.num += unitDislike / k;
    agg.den += unit.dayDecay;
    gateAgg.set(scKey, agg);
  }
  const sourceClusterGates = new Map<string, number>();
  for (const [scKey, agg] of gateAgg) {
    const rate = (agg.num + GATE_PRIOR_NUM) / (agg.den + GATE_PRIOR_DEN);
    const ratio = Math.max(0, Math.min(1, (rate - GATE_LOW_RATE) / GATE_RATE_SPAN));
    const gate = 1 - GATE_MAX_DROP * ratio;
    if (gate < 1 - 1e-6) sourceClusterGates.set(scKey, gate);
  }

  // 区分度守卫：仅看分类维自身基础差值（排除 ucbBonus 与全员等值负反馈对 kind/obtain 的误稀释）
  let minBaseDelta = Number.POSITIVE_INFINITY;
  let maxBaseDelta = Number.NEGATIVE_INFINITY;
  for (const est of catEstimates.values()) {
    minBaseDelta = Math.min(minBaseDelta, est.baseDelta);
    maxBaseDelta = Math.max(maxBaseDelta, est.baseDelta);
  }
  const hasUnestimatedCats = catStats.size > catEstimates.size;
  const hasCatSpread = catEstimates.size >= 2 && maxBaseDelta - minBaseDelta > 1e-6;
  const hasCatVsUnestimated =
    hasUnestimatedCats && catEstimates.size >= 1 && (Math.abs(maxBaseDelta) > 1e-6 || Math.abs(minBaseDelta) > 1e-6);
  const hasSolePureNegCat =
    !hasPos &&
    hasNeg &&
    catEstimates.size >= 1 &&
    kindLogRatio.size === 0 &&
    obtainLogRatio.size === 0 &&
    minBaseDelta < -1e-6;
  const hasCatDiff = hasCatSpread || hasCatVsUnestimated || hasSolePureNegCat;
  const hasAnySignal = hasCatDiff || kindLogRatio.size > 0 || obtainLogRatio.size > 0 || sourceClusterGates.size > 0;
  if (!hasAnySignal) {
    return makeInactiveProfile(manualOverrides, { exposureCount, totalActivity }, "no_spread");
  }

  const autoCategoryMultipliers = new Map<string, number>();
  const categoryLogRatio = new Map<string, number>();
  if (hasCatDiff) {
    for (const [category, est] of catEstimates) {
      const totalDelta = est.baseDelta + est.ucbBonus;
      // 已独立估计的细分类必须保留键（含 0 值），防止 scoreItemMultiplier 在 |totalDelta| <= 1e-6 时静默回落到 clusterLogRatio
      categoryLogRatio.set(category, Math.abs(totalDelta) > 1e-6 ? totalDelta : 0);
      if (Math.abs(est.mult - 1) > 1e-6) autoCategoryMultipliers.set(category, est.mult);
    }
  } else {
    // 分类维无基础区分度时清空簇偏好，避免单类 UCB 或全员等值负项把 kind/obtain 权重稀释 75%
    clusterLogRatio.clear();
  }

  // 合并自动分类倍率与可选手动分类微调：无手动干预时与纯自动逐位一致
  const categoryMultipliers = new Map<string, number>();
  for (const category of new Set([...autoCategoryMultipliers.keys(), ...manualOverrides.keys()])) {
    const auto = autoCategoryMultipliers.get(category) ?? 1;
    const manual = manualOverrides.get(category);
    const effective =
      manual === undefined
        ? auto
        : Math.min(COMBINED_MAX_MULTIPLIER, Math.max(COMBINED_MIN_MULTIPLIER, auto * manual));
    if (Math.abs(effective - 1) > 1e-6) categoryMultipliers.set(category, effective);
  }

  return {
    active: true,
    bayesianActive: true,
    categoryMultipliers,
    autoCategoryMultipliers,
    manualOverrides,
    categoryLogRatio,
    clusterLogRatio,
    kindLogRatio,
    obtainLogRatio,
    sourceClusterGates,
    meta: {
      exposureCount,
      minExposures: MIN_EXPOSURE_ITEMS,
      totalActivity: Math.round(totalActivity * 100) / 100,
      minActivity: MIN_TOTAL_ACTIVITY,
      reason: "ok",
    },
  };
}

function clampMultiplier(value: number, floor = MIN_MULTIPLIER): number {
  return Math.min(MAX_MULTIPLIER, Math.max(floor, value));
}

type BehaviorRow = {
  item_id: number;
  starred: number;
  liked: number;
  opened_at: string | null;
  hidden: number;
  starred_at: string | null;
  liked_at: string | null;
  hidden_at: string | null;
  fallback_at: string | null;
};

type BehaviorEvidence = {
  pos: number;
  neg: number;
  decay: number;
  hasAction: boolean;
};

/**
 * items 全局列上的「个人状态」——自建站未登录时的唯一行为源，登录后仍要按字段并进来。
 *
 * - hidden 必须同时满足 status='ignored' 与 ignored_at 非空：AI 审核队列置 ignored 不写 ignored_at（P1-5）。
 * - status='ignored' 时 opened_at 一律投影为 NULL，防止老库历史关闭（ignored_at NULL）借点开时间反转成 +0.2 正反馈（P0-A）。
 * - 收藏/点赞档在 *_at 缺失时保留对 opened_at / read_at / first_seen_at 的正反馈兜底，
 *   关闭档只认 ignored_at，绝不借用 read_at 或 first_seen_at（P1-6）。
 */
const ITEM_BEHAVIOR_SQL = `SELECT id AS item_id, starred, liked,
        CASE WHEN status = 'ignored' THEN NULL ELSE opened_at END AS opened_at,
        CASE WHEN status = 'ignored' AND ignored_at IS NOT NULL AND ignored_by IS NOT 'ai' THEN 1 ELSE 0 END AS hidden,
        CASE WHEN starred = 1 THEN COALESCE(starred_at, opened_at, read_at, first_seen_at) ELSE NULL END AS starred_at,
        CASE WHEN liked = 1 THEN COALESCE(liked_at, opened_at, read_at, first_seen_at) ELSE NULL END AS liked_at,
        CASE WHEN status = 'ignored' AND ignored_by IS NOT 'ai' THEN ignored_at ELSE NULL END AS hidden_at,
        NULL AS fallback_at
   FROM items WHERE id IN`;

/** user_item_states 的分字段行为列（v54 起每档独立时间戳，老行用 updated_at 兜底）。 */
const STATE_BEHAVIOR_SQL = `SELECT item_id, starred, liked,
        CASE WHEN hidden = 1 THEN NULL ELSE opened_at END AS opened_at,
        hidden, starred_at, liked_at, hidden_at, updated_at AS fallback_at
   FROM user_item_states`;

function actionTimestampOf(row: BehaviorRow): string | null {
  if (row.starred === 1) return row.starred_at ?? row.fallback_at;
  if (row.liked === 1) return row.liked_at ?? row.fallback_at;
  if (row.hidden === 1) return row.hidden_at ?? row.fallback_at;
  if (row.opened_at) return row.opened_at;
  return null;
}

function evidenceOf(row: BehaviorRow, now: number): BehaviorEvidence {
  const weight = behaviorWeight(row);
  if (weight === 0) return { pos: 0, neg: 0, decay: 0, hasAction: false };
  const at = Date.parse(actionTimestampOf(row) ?? "");
  const decay = Number.isFinite(at) ? timeDecay((now - at) / DAY_MS) : 1;
  if (weight > 0) return { pos: weight * decay, neg: 0, decay, hasAction: true };
  return { pos: 0, neg: decay, decay, hasAction: true };
}

function loadBehaviorEvidence(
  userId: number,
  ids: number[],
  now: number,
  selfhost: boolean,
): Map<number, BehaviorEvidence> {
  const readItems = isSelfhost(userId) || selfhost;
  const readStates = !isSelfhost(userId);
  const itemsRows = new Map<number, BehaviorRow>();
  const stateRows = new Map<number, BehaviorRow>();
  for (const chunk of chunks(ids)) {
    const marks = chunk.map(() => "?").join(",");
    if (readItems) {
      for (const row of all<BehaviorRow>(`${ITEM_BEHAVIOR_SQL} (${marks})`, ...chunk)) itemsRows.set(row.item_id, row);
    }
    if (readStates) {
      for (const row of all<BehaviorRow>(`${STATE_BEHAVIOR_SQL} WHERE user_id = ? AND item_id IN (${marks})`, userId, ...chunk)) {
        stateRows.set(row.item_id, row);
      }
    }
  }
  const map = new Map<number, BehaviorEvidence>();
  for (const itemId of new Set([...itemsRows.keys(), ...stateRows.keys()])) {
    map.set(itemId, evidenceOf(mergeBehaviorRows(itemsRows.get(itemId), stateRows.get(itemId)), now));
  }
  return map;
}

function hasExplicitAction(row: BehaviorRow): boolean {
  return row.starred === 1 || row.liked === 1 || row.hidden === 1;
}

/**
 * 并集裁决 —— 自建站已登录用户合并匿名期 items 全局列与登录后 user_item_states（P0-B / P1-4）。
 *
 * 1. 用户侧有明确动作证据（starred / liked / hidden）→ 整行以用户侧为准（sh-union-conflict）。
 * 2. 用户侧只有标已读 / 点开原文（或全 0 默认值）→ 按字段保留有证据的那一侧，
 *    且每个档位保留对应侧的分字段时间戳，避免「全部标已读」清零匿名期收藏/点赞。
 */
function mergeBehaviorRows(itemRow: BehaviorRow | undefined, userRow: BehaviorRow | undefined): BehaviorRow {
  if (!userRow) return itemRow!;
  if (!itemRow) return userRow;
  if (hasExplicitAction(userRow)) return userRow;

  return {
    item_id: itemRow.item_id,
    starred: itemRow.starred === 1 || userRow.starred === 1 ? 1 : 0,
    liked: itemRow.liked === 1 || userRow.liked === 1 ? 1 : 0,
    hidden: itemRow.hidden === 1 || userRow.hidden === 1 ? 1 : 0,
    opened_at: laterTimestamp(itemRow.opened_at, userRow.opened_at),
    starred_at: laterTimestamp(
      itemRow.starred === 1 ? itemRow.starred_at : null,
      userRow.starred === 1 ? (userRow.starred_at ?? userRow.fallback_at) : null,
    ),
    liked_at: laterTimestamp(
      itemRow.liked === 1 ? itemRow.liked_at : null,
      userRow.liked === 1 ? (userRow.liked_at ?? userRow.fallback_at) : null,
    ),
    hidden_at: laterTimestamp(
      itemRow.hidden === 1 ? itemRow.hidden_at : null,
      userRow.hidden === 1 ? (userRow.hidden_at ?? userRow.fallback_at) : null,
    ),
    fallback_at: null,
  };
}

function laterTimestamp(...values: (string | null | undefined)[]): string | null {
  let best: string | null = null;
  let bestAt = Number.NEGATIVE_INFINITY;
  for (const value of values) {
    if (!value) continue;
    const at = Date.parse(value);
    if (!Number.isFinite(at) || at <= bestAt) continue;
    best = value;
    bestAt = at;
  }
  return best;
}

type ItemFeatureRow = {
  id: number;
  category: string | null;
  kind: string | null;
  obtain: string | null;
  source_id: string | null;
};

function loadItemFeatures(ids: number[]): Map<number, ItemFeatureRow> {
  const map = new Map<number, ItemFeatureRow>();
  for (const chunk of chunks(ids)) {
    const rows = all<ItemFeatureRow>(
      `SELECT id, category, kind, obtain, source_id FROM items WHERE id IN (${chunk.map(() => "?").join(",")})`,
      ...chunk,
    );
    for (const row of rows) map.set(row.id, row);
  }
  return map;
}

function* chunks<T>(items: readonly T[], size = MAX_IN_PARAMS): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

export type PersonalizeKey = {
  category?: string | null;
  kind?: string | null;
  obtain?: string | null;
  source_id?: string | null;
  score: number;
};

/** 供 scoreItemMultiplier / reorder* 接收的兼容类型（允许测试构造不含新扩展字段的精简 Profile）。 */
export type PreferenceProfileInput = Omit<
  PreferenceProfile,
  "bayesianActive" | "autoCategoryMultipliers" | "manualOverrides" | "meta"
> &
  Partial<Pick<PreferenceProfile, "bayesianActive" | "autoCategoryMultipliers" | "manualOverrides" | "meta">>;

function isPreferenceProfile(
  input: ReadonlyMap<string, number> | PreferenceProfileInput,
): input is PreferenceProfileInput {
  return !(input instanceof Map);
}

/**
 * 计算单条候选在用户 PreferenceProfile 下的综合倍率：
 * - 无手动分类微调时：纯自动多因子融合 + 来源×簇门控，区间 [0.80, 1.15]；
 * - 存在手动分类微调时：在自动倍率上叠乘手动微调并钳制在 [0.65, 1.35]。
 */
export function scoreItemMultiplier(
  profile: PreferenceProfileInput,
  item: Omit<PersonalizeKey, "score">,
): number {
  if (!profile.active) return 1;
  let autoMult = 1;
  const useBayesian = profile.bayesianActive ?? profile.active;
  if (useBayesian) {
    const cluster = clusterOfCategory(item.category);

    const hasCatDim = profile.categoryLogRatio.size > 0 || profile.clusterLogRatio.size > 0;
    const hasKindDim = profile.kindLogRatio.size > 0;
    const hasObtainDim = profile.obtainLogRatio.size > 0;

    let weightSum = 0;
    let deltaSum = 0;

    // 同一次请求内所有候选必须共享同一套活跃维度分母，避免缺失 category/kind 的条目在剩余维度上被放大权重
    if (hasCatDim) {
      weightSum += WEIGHT_CATEGORY;
      let catEll = 0;
      if (item.category) {
        // 显式用 has() 区分「已独立估计且净偏好为 0」与「未在历史曝光中估计，需继承同簇偏好」
        if (profile.categoryLogRatio.has(item.category)) {
          catEll = profile.categoryLogRatio.get(item.category)!;
        } else if (cluster && profile.clusterLogRatio.has(cluster)) {
          catEll = profile.clusterLogRatio.get(cluster)!;
        }
      }
      deltaSum += WEIGHT_CATEGORY * catEll;
    }
    if (hasKindDim) {
      weightSum += WEIGHT_KIND;
      deltaSum += WEIGHT_KIND * (item.kind ? (profile.kindLogRatio.get(item.kind) ?? 0) : 0);
    }
    if (hasObtainDim) {
      weightSum += WEIGHT_OBTAIN;
      deltaSum += WEIGHT_OBTAIN * (item.obtain ? (profile.obtainLogRatio.get(item.obtain) ?? 0) : 0);
    }

    const blendedDelta = weightSum > 0 ? deltaSum / weightSum : 0;
    const factor = clampMultiplier(1 + FACTOR_SLOPE * blendedDelta, MIN_MULTIPLIER);
    const gate = item.source_id && cluster ? (profile.sourceClusterGates.get(gateMapKey(item.source_id, cluster)) ?? 1) : 1;
    autoMult = clampMultiplier(factor * gate, MIN_TOTAL_MULTIPLIER);
  }

  const manual = item.category ? profile.manualOverrides?.get(item.category) : undefined;
  if (manual === undefined) return autoMult;
  return Math.min(COMBINED_MAX_MULTIPLIER, Math.max(COMBINED_MIN_MULTIPLIER, autoMult * manual));
}

/** 展示用倍率（保留两位小数，如 1.08）。 */
export function formatPersonalMultiplier(multiplier: number): number {
  return Math.round(multiplier * 100) / 100;
}

/** 展示用个性化加权分（保留一位小数，如 91.8；排序与前端展示取整均以此为统一口径）。 */
export function formatPersonalScore(score: number, multiplier: number): number {
  return Math.round(score * multiplier * 10) / 10;
}

export type PersonalizedEntry<T> = {
  item: T;
  personalScore: number;
  personalMultiplier: number;
};

/**
 * 按 score × 偏好倍率稳定重排，并返回每条的个性化分与倍率。
 *
 * - 即使单页内所有候选拿到同一倍率（或只有 1 条）不触发顺序变化，仍会忠实回传每条的
 *   `personalMultiplier` 与 `personalScore`（例如按单一分类筛选时仍显示加权分）；
 * - Profile 非激活时原样返回且倍率为 1。
 */
export function reorderWithPreference<T>(
  items: readonly T[],
  preference: ReadonlyMap<string, number> | PreferenceProfileInput,
  key: (item: T) => PersonalizeKey,
  options: { diversity?: boolean } = {},
): PersonalizedEntry<T>[] {
  const profile = isPreferenceProfile(preference) ? preference : null;
  const legacyMap = isPreferenceProfile(preference) ? null : preference;
  const inactive = (profile && !profile.active) || (legacyMap !== null && legacyMap.size === 0);
  if (inactive || items.length === 0) {
    return items.map((item) => {
      const info = key(item);
      return { item, personalScore: formatPersonalScore(info.score, 1), personalMultiplier: 1 };
    });
  }

  const distinctCategories = new Set<string>();
  let minMult = Number.POSITIVE_INFINITY;
  let maxMult = Number.NEGATIVE_INFINITY;
  const weighted = items.map((item, index) => {
    const info = key(item);
    if (info.category) distinctCategories.add(info.category);
    const multiplier = profile
      ? scoreItemMultiplier(profile, info)
      : (info.category ? legacyMap!.get(info.category) : undefined) ?? 1;
    minMult = Math.min(minMult, multiplier);
    maxMult = Math.max(maxMult, multiplier);
    return {
      item,
      index,
      category: info.category ?? null,
      sourceId: info.source_id ?? null,
      multiplier,
      value: info.score * multiplier,
      personalScore: formatPersonalScore(info.score, multiplier),
      personalMultiplier: formatPersonalMultiplier(multiplier),
    };
  });

  // 少于 2 条或全部候选拿到同一倍率时无区分度，保持原顺序也不触发多样性打散，但保留真实加权分
  if (items.length < 2 || maxMult - minMult <= 1e-9) {
    return weighted.map(({ item, personalScore, personalMultiplier }) => ({ item, personalScore, personalMultiplier }));
  }

  const applyDiversity = Boolean(profile) && options.diversity !== false && distinctCategories.size >= DIVERSITY_MIN_CATEGORIES;
  if (!applyDiversity) {
    weighted.sort((a, b) => b.value - a.value || a.index - b.index);
    return weighted.map(({ item, personalScore, personalMultiplier }) => ({ item, personalScore, personalMultiplier }));
  }

  // 贪心多样性重排：每选入一条，同细分类/同来源后续候选施加有上限温和衰减，防热点刷屏
  const remaining = weighted.slice();
  const result: PersonalizedEntry<T>[] = [];
  const catCounts = new Map<string, number>();
  const srcCounts = new Map<string, number>();

  while (remaining.length > 0) {
    let bestIdx = 0;
    let bestEffective = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < remaining.length; i += 1) {
      const cand = remaining[i]!;
      const cCount = cand.category ? (catCounts.get(cand.category) ?? 0) : 0;
      const sCount = cand.sourceId ? (srcCounts.get(cand.sourceId) ?? 0) : 0;
      const penalty =
        DIVERSITY_CAT_DECAY ** Math.min(cCount, DIVERSITY_MAX_STEPS) *
        DIVERSITY_SRC_DECAY ** Math.min(sCount, DIVERSITY_MAX_STEPS);
      const effective = cand.value * penalty;
      const best = remaining[bestIdx]!;
      if (
        effective > bestEffective + 1e-12 ||
        (Math.abs(effective - bestEffective) <= 1e-12 &&
          (cand.value > best.value + 1e-12 || (Math.abs(cand.value - best.value) <= 1e-12 && cand.index < best.index)))
      ) {
        bestIdx = i;
        bestEffective = effective;
      }
    }
    const chosen = remaining.splice(bestIdx, 1)[0]!;
    result.push({
      item: chosen.item,
      personalScore: chosen.personalScore,
      personalMultiplier: chosen.personalMultiplier,
    });
    if (chosen.category) catCounts.set(chosen.category, (catCounts.get(chosen.category) ?? 0) + 1);
    if (chosen.sourceId) srcCounts.set(chosen.sourceId, (srcCounts.get(chosen.sourceId) ?? 0) + 1);
  }

  return result;
}

/**
 * 按 score × 偏好倍率稳定重排，并在候选类别丰富时做温和贪心多样性打散。
 *
 * - 兼容传入旧版 `ReadonlyMap<string, number>` 或完整 `PreferenceProfile`；
 * - 没有任何条目拿到 ≠ 1 的倍率时原样返回：守住「默认关闭 / 未登录 / 无行为逐条一致」红线；
 * - 多样性打散仅在传入 `PreferenceProfile`、`options.diversity !== false` 且候选包含 ≥ 3 个细分类时启用。
 */
export function reorderByPreference<T>(
  items: readonly T[],
  preference: ReadonlyMap<string, number> | PreferenceProfileInput,
  key: (item: T) => PersonalizeKey,
  options: { diversity?: boolean } = {},
): T[] {
  return reorderWithPreference(items, preference, key, options).map((entry) => entry.item);
}
