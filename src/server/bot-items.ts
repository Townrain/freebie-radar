import { all, type SqlValue } from "./db.ts";
import { getPushSettings, parseAiMeta, passesPushFilters } from "./push.ts";
import { isBlocked, loadActiveBlockRules } from "./enrich/blocklist.ts";
import { getAiSettings } from "./enrich/ai-settings.ts";
import { dedupeByTitle, type DedupeEntry } from "./enrich/dedup.ts";
import type { FreshItem } from "./collectors/index.ts";
import {
  buildPreferenceProfile,
  formatPersonalMultiplier,
  formatPersonalScore,
  reorderWithPreference,
  scoreItemMultiplier,
} from "./personalize.ts";

/**
 * 机器可读的条目投影：只给 bot 真正需要的字段。
 *
 * 这里**刻意不**返回 summary / tags / raw / status / starred / liked / read / ai 原对象
 * 等网页专用字段 —— 那既是无用带宽，也会把站点内部状态暴露给一个只读凭证。
 * 字段顺序即文档 docs/bot-integration.md 的字段表顺序。
 */
export type BotItem = {
  id: number;
  title: string;
  url: string;
  category: string | null;
  obtain: string | null;
  score: number;
  expires_at: string | null;
  image_url: string | null;
  codes: string[];
  ai_reason: string | null;
  source: string;
  published_at: string | null;
  /** 仅在请求带 personal=1 时返回：个性化加权分（保留一位小数），原始 score 保持不变 */
  personal_score?: number;
  /** 仅在请求带 personal=1 时返回：综合偏好倍率（保留两位小数） */
  personal_multiplier?: number;
};

export type BotItemsQuery = {
  /** 本页最多几条，默认 20，上限 100 */
  limit?: number;
  /** 有效时间下限（ISO）；按 COALESCE(published_at, first_seen_at) 比较，增量拉取用 */
  since?: string;
  /** 游标：仅 sort=id 时有效，只返回 id 小于它的条目，按 id 倒序分页；与 since 可叠加 */
  after?: number;
  /** 偏移量：仅 sort=score 时有效（0–500，默认 0），按排序后的候选池稳定翻页 */
  offset?: number;
  /** 排序方式：id（默认，按 id 倒序做游标增量拉取）/ score（按评分降序，适合日报选条） */
  sort?: "id" | "score";
  /** 是否开启个性化加权（默认 false；开启后附加 personal_score / personal_multiplier，sort=score 时一并重排） */
  personal?: boolean;
  /** 目标个性化用户 ID（0 = 自建站长，>0 = 绑定用户，null = 未绑定） */
  personalUserId?: number | null;
  /** 是否允许并入自建站全局曝光源（SITE_MODE=selfhost 时传 true） */
  allowDigestFallback?: boolean;
};

export type BotItemsResult = {
  items: BotItem[];
  /** sort=id 时的下一页游标（锚定本页最后一条 id）；sort=score 时恒为 null（请用 next_offset） */
  next_cursor: number | null;
  /** 仅 sort=score 时返回：下一页偏移量（无更多时为 null） */
  next_offset?: number | null;
  has_more: boolean;
  /** 仅在请求带 personal=1 时返回：本次个性化偏好是否处于激活状态 */
  personal_active?: boolean;
};

type BotItemRow = {
  id: number;
  source_id: string;
  title: string;
  summary: string | null;
  url: string;
  category: string | null;
  kind: string | null;
  score: number;
  codes: string;
  price: number | null;
  is_free: number;
  obtain: string | null;
  expires_at: string | null;
  published_at: string | null;
  first_seen_at: string;
  image_url: string | null;
  ai: string | null;
  canonical_id: number | null;
};

type Candidate = DedupeEntry & { row: BotItemRow; fresh: FreshItem };

const SELECT_COLUMNS =
  "id, source_id, title, summary, url, category, kind, score, codes, price, is_free, obtain, expires_at, published_at, first_seen_at, image_url, ai, canonical_id";

function parseCodes(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}

/**
 * 列出符合**站点推送口径**的条目。
 *
 * 筛选全部复用既有函数，不另起一套：
 * - `loadActiveBlockRules()` + `isBlocked()`：全局屏蔽词 / 正则；
 * - `passesPushFilters()`：时效 / 来源 / 语言 / 形态(kinds) / 分类 / 最高价格 / AI 验真 / 获取方式 / 多路由关键词；
 * - `dedupeByTitle()`：与推送同一个 `TitleDeduper`（同标题 / 同 canonical_id / 同 URL 只留一条）。
 *
 * 注意扫描粒度：SQL 先按时间/游标召回一批（最多 500 行），JS 过滤后再截到 limit。
 * 游标锚定本页实际返回的最后一条 id，截断时下一页从其后继续，被过滤掉的行不会卡住翻页；
 * kept 为空时回退到本批扫描到的最小 id，跳过空批继续推进。
 */
export function listBotItems(query: BotItemsQuery = {}): BotItemsResult {
  const limit = Math.min(Math.max(Math.floor(Number(query.limit) || 20), 1), 100);
  const sort = query.sort === "score" ? "score" : "id";
  const offset = sort === "score" ? Math.min(Math.max(Math.floor(Number(query.offset) || 0), 0), 500) : 0;
  const wantPersonal = query.personal === true;
  const scanLimit = sort === "score" ? 500 : Math.min(Math.max(limit * 4, 100), 500);
  const where = ["status = 'active'", "deleted_at IS NULL"];
  const params: SqlValue[] = [];

  if (sort === "id" && Number.isFinite(query.after) && Number(query.after) > 0) {
    where.push("id < ?");
    params.push(Math.floor(Number(query.after)));
  }
  if (typeof query.since === "string" && query.since.trim()) {
    const ts = Date.parse(query.since);
    if (Number.isFinite(ts)) {
      where.push("COALESCE(published_at, first_seen_at) >= ?");
      params.push(new Date(ts).toISOString());
    }
  }
  params.push(scanLimit);

  const orderSql = sort === "score" ? "score DESC, id DESC" : "id DESC";
  const rows = all<BotItemRow>(
    `SELECT ${SELECT_COLUMNS} FROM items WHERE ${where.join(" AND ")} ORDER BY ${orderSql} LIMIT ?`,
    ...params,
  );
  const profile =
    wantPersonal && query.personalUserId !== null && query.personalUserId !== undefined
      ? buildPreferenceProfile(query.personalUserId, Date.now(), Boolean(query.allowDigestFallback))
      : null;

  if (!rows.length) {
    return {
      items: [],
      next_cursor: null,
      ...(sort === "score" ? { next_offset: null } : {}),
      has_more: false,
      ...(wantPersonal ? { personal_active: Boolean(profile?.active) } : {}),
    };
  }

  const settings = getPushSettings();
  const rules = loadActiveBlockRules();
  // 事件级快照：整批候选共用一份 AI 设置，不每行读一次库
  const aiSettings = getAiSettings();

  const candidates: Candidate[] = [];
  for (const row of rows) {
    if (isBlocked(row, rules)) continue;
    const ai = parseAiMeta(row.ai);
    const fresh: FreshItem = {
      id: row.id,
      title: row.title,
      url: row.url,
      score: row.score,
      codes: parseCodes(row.codes),
      expiresAt: row.expires_at,
      publishedAt: row.published_at,
      price: row.price,
      isFree: row.is_free === 1,
      aiKeep: ai.aiKeep,
      aiReason: ai.aiReason,
      kind: row.kind,
      category: row.category,
      obtain: row.obtain,
      summary: row.summary,
      canonicalId: row.canonical_id,
    };
    if (!passesPushFilters({ ...fresh, sourceId: row.source_id }, settings, aiSettings)) continue;
    candidates.push({
      row,
      fresh,
      title: row.title,
      canonicalId: row.canonical_id ?? null,
      category: row.category ?? null,
      publishedAt: row.published_at ?? row.first_seen_at,
    });
  }

  const deduped = dedupeByTitle(candidates, []);
  const toBotItem = (
    { row, fresh }: Candidate,
    extra?: { personalScore: number; personalMultiplier: number },
  ): BotItem => ({
    id: row.id,
    title: row.title,
    url: row.url,
    category: row.category,
    obtain: row.obtain,
    score: row.score,
    expires_at: row.expires_at,
    image_url: row.image_url,
    codes: fresh.codes,
    ai_reason: fresh.aiReason ?? null,
    source: row.source_id,
    published_at: row.published_at,
    ...(extra ? { personal_score: extra.personalScore, personal_multiplier: extra.personalMultiplier } : {}),
  });

  // sort=score：按评分（及可选个性化）对去重候选池排序后走 offset / next_offset 翻页，
  // 不再用 id < after（高分低 id 时 after 会返回重复旧项并漏掉高 id 候选）。
  if (sort === "score") {
    if (!wantPersonal) {
      const kept = deduped.slice(offset, offset + limit);
      const hasMore = offset + kept.length < deduped.length;
      return {
        items: kept.map((entry) => toBotItem(entry)),
        next_cursor: null,
        next_offset: hasMore ? offset + kept.length : null,
        has_more: hasMore,
      };
    }
    const ranked = profile
      ? reorderWithPreference(deduped, profile, (entry) => entry.row)
      : deduped.map((entry) => ({
          item: entry,
          personalScore: formatPersonalScore(entry.row.score, 1),
          personalMultiplier: 1,
        }));
    const kept = ranked.slice(offset, offset + limit);
    const hasMore = offset + kept.length < ranked.length;
    return {
      items: kept.map(({ item, personalScore, personalMultiplier }) =>
        toBotItem(item, { personalScore, personalMultiplier }),
      ),
      next_cursor: null,
      next_offset: hasMore ? offset + kept.length : null,
      has_more: hasMore,
      personal_active: Boolean(profile?.active),
    };
  }

  // sort=id：按 id 倒序游标分页（增量拉取语义不变）
  const kept = deduped.slice(0, limit);
  const nextCursor = kept.length > 0 ? kept[kept.length - 1]!.row.id : rows[rows.length - 1]!.id;
  const hasMore = deduped.length > limit || rows.length === scanLimit;
  if (!wantPersonal) {
    return {
      items: kept.map((entry) => toBotItem(entry)),
      next_cursor: nextCursor,
      has_more: hasMore,
    };
  }

  const items = kept.map((entry) => {
    const mult = profile ? scoreItemMultiplier(profile, entry.row) : 1;
    return toBotItem(entry, {
      personalScore: formatPersonalScore(entry.row.score, mult),
      personalMultiplier: formatPersonalMultiplier(mult),
    });
  });
  return {
    items,
    next_cursor: nextCursor,
    has_more: hasMore,
    personal_active: Boolean(profile?.active),
  };
}
