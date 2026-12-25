import type { Context, Handler, Hono } from "hono";
import type { UpgradeWebSocket } from "hono/ws";
import { streamSSE } from "hono/streaming";
import { catalogWithStatus, deleteProvider, exportAllProviders, exportProvider, importProviders, installCatalogEntry, listProviderRows, saveProvider, searchExternal, testProvider } from "../external/index.ts";
import {
  all,
  get,
  run,
  tx,
  dbRevision,
  totalChanges,
  excludeWritesFromRevision,
  DEDUP_BUCKET_EXPR,
  type SqlValue,
} from "../db.ts";
import { randomToken, timingSafeEqualStr } from "../crypto.ts";
import {
  authenticateBot,
  createBotToken,
  listBotTokens,
  resolveBotTargetUserId,
  revokeBotToken,
  rotateBotToken,
  updateBotTokenUser,
  listUserBotTokens,
  createUserBotToken,
  revokeUserBotToken,
  rotateUserBotToken,
  type BotTargetResolution,
} from "../bot-token.ts";
import { listBotItems } from "../bot-items.ts";
import { registerSecurity, registerPublicCache, limitUserAction, adminHostAllowed, clientAddress } from "../security.ts";
import { generateInitialPassword, hashPassword, validateLocalUsername, validatePassword } from "../password.ts";
import { reconcileSourceCategory, getSourceHints, getManualClassification } from "../source-settings.ts";
import { getClassificationSettings, readClassificationAudit, saveClassificationSettings } from "../classification-settings.ts";
import {
  buildPreferenceProfile,
  formatPersonalMultiplier,
  formatPersonalScore,
  MIN_EXPOSURE_ITEMS,
  MIN_TOTAL_ACTIVITY,
  PERSONALIZE_BOUNDS,
  recordUserExposure,
  reorderWithPreference,
  resetAutoLearning,
  resetManualOverrides,
  saveManualOverrides,
  scoreItemMultiplier,
  SELFHOST_USER_ID,
  serializePreferenceProfile,
  type ExposureSource,
} from "../personalize.ts";
import { getChannels, getChannelsSnapshot, resetChannels, saveChannels } from "../channels.ts";
import { DEFAULT_CHANNELS } from "../../shared/channels.ts";
import { contentSignals } from "../enrich/evidence.ts";
import { enrichItem, resolveKind } from "../enrich/index.ts";
import { resolveItemFriction } from "../enrich/friction.ts";
import { guessObtain } from "../enrich/obtain.ts";
import { applyChannelQuery } from "../../shared/channel-query.ts";
import { TitleDeduper } from "../enrich/dedup.ts";
import { aiEnabled, config, pushEnabled } from "../config.ts";
import { getCookieSettings, toPublicCookieStatus, updateCookieSettings, type CookieSiteKey } from "../cookie-store.ts";
import { identityOf, loadUserStates, registerAuthRoutes, resolveIdentity, userByRssToken } from "../auth.ts";
import { PUSH_WS_PATH, broadcastNoticeToUser, registerPushWebSocket } from "../push-ws.ts";
import {
  createInviteCodes,
  deleteInviteCode,
  deleteUser,
  getAccessControl,
  getOnboarding,
  listInviteCodes,
  listUsers,
  saveAccessControl,
  saveOnboarding,
  revokeUserSessions,
  setUserDisabled,
  toggleInviteCode,
  countUsers,
  createLocalUser,
  isPasswordUsernameConflict,
  PASSWORD_USERNAME_CONFLICT,
  setUserPassword,
  usernameTaken,
} from "../access.ts";
import {
  detectTelegramChatIds,
  dispatchUserPush,
  flushUserBatches,
  getUserPushConfig,
  previewUserPush,
  CHANNEL_LOCKED_CODE,
  ChannelLockedError,
  ruleSetOf,
  saveUserPushConfigWithReceipt,
  userPushLogs,
  userPushStats,
  loadUserBlockRules,
  loadUserSubscriptions,
  resolveUserBotToken,
  sendTelegramToUser,
} from "../user-push.ts";
import { buildRssXml, rssEtag, type RssItem } from "../rss.ts";
import { checkForUpdate, getBuildInfo, getUpdateJob, hostUpdateCommand, runUpdate } from "../updater.ts";
import { isPublicSite, siteMode } from "../config.ts";
import { feedTokenAccepted, getSiteFeedToken, loginWallActive, loginWallReject, resetSiteFeedToken, siteFeedTokenSource } from "../login-wall.ts";
import {
  addCustomRssSource,
  BACKOFF_THRESHOLD_FAILS,
  BUILTIN_SOURCE_IDS,
  deleteCustomSource,
  effectiveIntervalSec,
  getAllSourceHealth,
  ingestItems,
  markSourceFailure,
  resetSourceBackoff,
  runSource,
  SOURCE_REGION_BY_ID,
  type RunDrops,
} from "../collectors/index.ts";
import type { RawItem } from "../collectors/types.ts";
import { formatDigestText, lastDigests, runDaily, runWeekly } from "../digest.ts";
import { buildHotReport, sourceQuality } from "../hot.ts";
import { sendTelegram } from "../telegram.ts";
import {
  DEFAULT_SETTINGS,
  passesPushFilters,
  flushBatch,
  getPushSettings,
  isQuietNow,
  previewPush,
  pushStats,
  queueSize,
  recentPushLog,
  savePushSettings,
  type PushSettings,
} from "../push.ts";
import {
  aiStats,
  backfillAi,
  feedbackStats,
  getAiSettings,
  publicAiSettings,
  saveAiSettings,
  testAiConnection,
  reclassifyStoredItems,
  classificationAuditState,
  runClassificationAudit,
  listAvailableModels,
  type AiSettings,
  type BackfillMode,
  aiDedupClusterStats,
  runAiDedupBackfill,
} from "../ai-admin.ts";
import { promptSyncConfigured, readSyncState, syncPromptsNow } from "../enrich/prompt-sync.ts";
import {
  getRetention,
  itemCounts,
  runCleanup,
  saveRetention,
  type RetentionSettings,
} from "../retention.ts";
import {
  compileRule,
  safeRegex,
  loadActiveBlockRules,
  matchBlockRules,
  PRESET_NOISE_PATTERNS,
  type BlockRule,
} from "../enrich/blocklist.ts";
import { blockRebuildInFlight, blockedItemCount, rebuildRegexBlocked, syncBlockedForItems } from "../enrich/blocked-store.ts";
import {
  CATEGORY_DESC,
  CATEGORY_GROUPS,
  CATEGORY_KEYS,
  CATEGORY_LABEL,
  FRICTION_KEYS,
  FRICTION_LABEL,
  KIND_LABEL,
  KIND_ORDER,
  OBTAIN_KEYS,
  OBTAIN_LABEL,
  isCategory,
  isContentKind,
  isFrictionTag,
} from "../../shared/taxonomy.ts";

/**
 * 读一个 JSON 对象请求体。
 *
 * 这些接口的 body 是可选的（不传就用已保存的配置），但传了就必须是对象：
 * JSON `null`、字符串、数组都是调用方写错了，回 400 比「当成空配置去真跑一次
 * AI 请求」诚实，否则会悄悄消耗真实 token 或直接 500。
 * @param c - Hono 上下文。
 * @returns 解析出的对象；请求体不是对象时返回 `null`。
 */
export async function readJsonObject(
  c: { req: { text: () => Promise<string> } },
  options: { allowEmpty?: boolean } = {},
): Promise<Record<string, unknown> | null> {
  const raw = await c.req.text().catch(() => "");
  // 不带 body 的语义由路由自己定：有的接口「用已保存配置跑」是合法调用，
  // 有的接口（探测）必须由调用方显式给出目标地址。
  if (raw.trim() === "") return options.allowEmpty === false ? null : {};
  let body: unknown;
  try {
    body = JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
  // JSON null、字符串、数字、数组都是调用方写错了：回 400 比当成空配置去真跑一次 AI 请求诚实。
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

/**
 * 校验数据源上的分类/形态兜底提示。
 * 以前这里是自由字符串，手写错一个字就会被静默忽略，主页与数据源口径逐渐漂移。
 */
export function checkSourceHints(kindHint: unknown, categoryHint: unknown, fixedCategory?: unknown): string | null {
  if (fixedCategory !== undefined && fixedCategory !== null && (typeof fixedCategory !== "string" || (fixedCategory.trim() && !isCategory(fixedCategory.trim())))) {
    return "固定分类必须是合法的小类 key；留空恢复自动分类";
  }
  if (typeof kindHint === "string" && kindHint.trim()) {
    const v = kindHint.trim();
    if (!isContentKind(v) || v === "noise") return `kindHint 只能是 ${KIND_ORDER.join("/")}`;
  }
  if (typeof categoryHint === "string" && categoryHint.trim()) {
    const v = categoryHint.trim();
    if (!isCategory(v)) return `categoryHint 必须是小类 key（${CATEGORY_KEYS.join("/")}）`;
  }
  return null;
}

export type ItemRow = {
  id: number;
  source_id: string;
  external_id: string;
  url: string;
  url_key: string;
  title_key?: string | null;
  title: string;
  summary: string | null;
  author: string | null;
  category: string | null;
  image_url?: string | null;
  kind?: string | null;
  ai_quality?: number | null;
  tags: string;
  codes?: string;
  price?: number | null;
  is_free?: number;
  score: number;
  expires_at: string | null;
  published_at: string | null;
  raw: string;
  content?: string | null;
  status: string;
  starred: number;
  /** 自建模式的点赞信号；公开站该列由 user_item_states 覆盖 */
  liked?: number;
  ai: string | null;
  read_at?: string | null;
  opened_at?: string | null;
  /** 自建模式的行为时间戳（v42/v54）：个性化按「命中哪一档」取对应时间做衰减 */
  starred_at?: string | null;
  liked_at?: string | null;
  ignored_at?: string | null;
  pushed_at?: string | null;
  /** 获取方式：LIST_COLUMNS 选了这一列，日报正文重拼时要用 */
  obtain?: string | null;
  first_seen_at: string;
  last_seen_at: string;
  canonical_id?: number | null;
  /** SQL 投影基于全量 summary + ai 预计算的逗号分隔领取门槛，避免列表 200 字截断造成徽章与筛选口径漂移 */
  friction_csv?: string | null;
};

// List payloads never select full snapshots. The drawer fetches content on demand.
// liked 也必须在列表里：自建模式的点赞状态就存在 items 上，没有 applyUserStates 覆盖层，
// 少了这一列前端永远显示「未赞」，从列表点一次也取消不掉。
export const LIST_COLUMNS = "id, source_id, external_id, url, url_key, title_key, title, SUBSTR(summary, 1, 1200) AS summary, author, category, image_url, kind, ai_quality, tags, codes, price, is_free, obtain, score, expires_at, published_at, status, starred, liked, ai, read_at, opened_at, pushed_at, first_seen_at, last_seen_at, canonical_id, friction_csv(ai, title, summary, kind, category) AS friction_csv";
/**
 * `/api/items` 的**列表投影**：和 LIST_COLUMNS 逐列相同，只有摘要截 200 而不是 1200。
 *
 * 生产实测主列表 SELECT 271ms（240 行 × 30 列 × 1200 字符摘要 ≈ 288KB），且摘要只是卡片上
 * 两行预览。导出/日报正文那条路仍用 LIST_COLUMNS —— 它们真的会用到更长的摘要。
 */
export const FEED_COLUMNS = LIST_COLUMNS.replace("SUBSTR(summary, 1, 1200)", "SUBSTR(summary, 1, 200)");

/**
 * `/api/items` 的分段计时（`FEED_TIMING=1` 打开，默认关）。
 *
 * 生产现场有两段说不清的开销：「第一击 294ms 通过，常态 #1 346ms、#2 298ms、#3 起 3.7ms」。
 * 光看总耗时只能猜，所以把一次请求切成四段，加起来的差值是「其它」，不硬凑：
 *
 *   sql    取数（reps 物化 / 计数 / 候选 SELECT）
 *   dedupe 聚类折叠（createClusterScope + 代表条目挑选）
 *   map    shape() + matchKeywords + applyUserStates
 *   json   JSON.stringify 本身（240 行 × 30 列，摘要缩到 200 字也未必便宜）
 */
export const FEED_TIMING_ENABLED = Number(process.env.FEED_TIMING ?? 0) > 0;

export type FeedTiming = {
  start: number;
  sqlMs: number;
  dedupeMs: number;
  mapMs: number;
  revBefore: string;
  changesBefore: number;
  rows: number;
};

export function feedTimingStart(): FeedTiming | null {
  if (!FEED_TIMING_ENABLED) return null;
  return {
    start: performance.now(),
    sqlMs: 0,
    dedupeMs: 0,
    mapMs: 0,
    revBefore: dbRevision(),
    changesBefore: totalChanges(),
    rows: 0,
  };
}

/** 序列化 + 打日志。关闭时走原来的 `c.json`，逐字节一致。 */
export function feedJson(c: Context, timing: FeedTiming | null, payload: unknown) {
  if (!timing) return c.json(payload as Record<string, unknown>);
  const t0 = performance.now();
  const body = JSON.stringify(payload);
  const t1 = performance.now();
  const total = t1 - timing.start;
  const jsonMs = t1 - t0;
  const other = total - timing.sqlMs - timing.dedupeMs - timing.mapMs - jsonMs;
  // rev_* 用来判断「这次请求自己有没有写库」：写了 → 响应缓存的 revision 变了 → 下一次请求必然不命中
  console.log(
    `[feed] sql_ms=${timing.sqlMs.toFixed(0)} map_ms=${timing.mapMs.toFixed(0)} ` +
      `dedupe_ms=${timing.dedupeMs.toFixed(0)} json_ms=${jsonMs.toFixed(0)} ` +
      `other_ms=${other.toFixed(0)} total_ms=${total.toFixed(0)} rows=${timing.rows} bytes=${Buffer.byteLength(body)} ` +
      `rev_changed=${dbRevision() !== timing.revBefore ? 1 : 0} changes=${totalChanges() - timing.changesBefore}`,
  );
  return c.body(body, 200, { "Content-Type": "application/json; charset=utf-8" });
}

/** 订阅命中的关键词（都转小写比较），用于前端高亮与筛选。 */
export function matchKeywords(row: ItemRow, keywords: string[]): string[] {
  if (!keywords.length) return [];
  const text = (row.title + " " + (row.summary ?? "")).toLowerCase();
  return keywords.filter((k) => text.includes(k.toLowerCase()));
}

/**
 * 当前临时表 `radar_list_reps` 里装的是哪一组代表（`dbRevision|分组表达式|过滤条件|参数`）。
 * 同一 revision 内的重复请求直接复用，不必每次重建 1.4-1.7 万行。
 * `dbRevision()` 里带连接代数，所以重开库（临时表随之消失）时签名必然变化。
 */
export let repsSignature: string | null = null;
/** 写入列表代表集签名（跨模块只能通过 setter 改 let 绑定）。 */
export function setRepsSignature(value: string | null): void {
  repsSignature = value;
}
/**
 * 列表外查询的 WHERE。合并视图只写 `id IN (…)` 时最左前缀 `status` 没有等值条件，
 * 部分索引 `idx_items_active_time(status, COALESCE(published_at, first_seen_at) DESC) WHERE deleted_at IS NULL`
 * 就用不上，规划器只能取全表、算表达式、全排序（实测 47ms，计划里带 `USE TEMP B-TREE FOR ORDER BY`）。
 *
 * 代表集本来就是「active + 未软删」的子集，所以补上同样的两个谓词**语义完全等价**，
 * 规划器改成顺着索引扫到 `LIMIT` 就停（实测 0.8ms，无临时 B 树）。
 *
 * 只在「内层确实只装 active + 未软删」时补：`status=all` 与管理员的待复核/已关闭视图里
 * 代表集含非 active 行，那时补上会把它们错杀。
 */
export function feedOuterWhere(where: string[], merge: boolean): string {
  if (!merge) return where.length ? `WHERE ${where.join(" AND ")}` : "";
  const innerIsActiveOnly = where.includes("status = 'active'") && where.includes("items.deleted_at IS NULL");
  return innerIsActiveOnly
    ? "WHERE status = 'active' AND deleted_at IS NULL AND id IN (SELECT id FROM radar_list_reps)"
    : "WHERE id IN (SELECT id FROM radar_list_reps)";
}

/** 测试用：清掉「临时表里装的是哪一组代表」的签名（换库或手工动过 items 之后）。 */
export function resetFeedRepsCacheForTests(): void {
  repsSignature = null;
}


export const likePattern = (text: string) => `%${text.replace(/[\\%_]/g, "\\$&")}%`;

/**
 * 请求方视角：决定 items 上的全局个人状态「属于谁」。
 *
 * isPublic 只看站点形态，userId 是当前登录用户（游客 / 没开登录时是 null）。
 * 之所以要两者而不是只看站点形态：自建站一旦开了登录，items 这几列仍然是站长的，
 * 登录用户自己的状态在 user_item_states —— 判据必须是「状态属于谁」，不是「站点是什么」。
 */
export type Viewer = {
  isPublic: boolean;
  userId: number | null;
  /** items 上的全局个人列**不属于**当前访问者，必须清零（见 globalStateHidden）。 */
  hideGlobalState: boolean;
};

/**
 * items 上的全局个人列（starred / liked / read_at / *_at / ignored_at）属于谁。
 *
 * - 公开站：属于站长（管理员写、或从自建站切过来时带的历史数据）——任何人都不该在这里看到；
 * - 有登录用户：属于该用户自己的状态在 user_item_states，items 这几列仍是站长的；
 * - 自建站未登录：默认是**访问者本人**（单用户设定，没有账号体系）；
 * - **自建站开了登录但访问者未登录**：访问者是外人，不是站长——清零（审查 R3-P2-1）。
 *   以前只判「有没有 user」，于是开了登录的自建站上匿名访客能看到站长什么时候收藏/点赞/读过
 *   哪些条目，并拿到按站长口味重排的列表。
 * - 例外只给**通过管理凭据认证**的站长（adminVerified）——复验第 6 条：`isAdmin` 里有一支是
 *   「无密码开发模式的隐式管理员」（selfhost 没配 ADMIN_TOKEN 时向后兼容旧部署），
 *   它不证明请求方就是站长本人。开了登录之后隐式管理员同样算外人，否则
 *   `development + ADMIN_TOKEN 为空 + loginEnabled=true` 的部署会让任何匿名访客读写站长状态。
 */
export function globalStateHidden(id: ReturnType<typeof identityOf>): boolean {
  if (id.siteMode === "public") return true;
  if (id.user) return true;
  if (!id.access.loginEnabled) return false;
  return !id.adminVerified;
}

/** 从中间件已解析的身份取 viewer（identityOf 读 context 缓存，不重复解析）。 */
export function viewerOf(c: Parameters<typeof identityOf>[0]): Viewer {
  const id = identityOf(c);
  return { isPublic: id.siteMode === "public", userId: id.user?.id ?? null, hideGlobalState: globalStateHidden(id) };
}

/**
 * 请求体解析：只接受 JSON 对象，其余（解析失败 / 字面量 null / 数组 / 字符串）一律归一成 {}。
 *
 * `c.req.json().catch(() => ({}))` 只兜「解析失败」，兜不住 `JSON.parse("null")`——
 * 它**解析成功**并返回 null，紧接着 `body.status` 就是 TypeError → 500（审查 R2-P2-2）。
 * 写成 `body.ids.filter` 的地方同理：ids 不是数组时不该 500，该按「必填字段缺失」400。
 */
export async function jsonObject<T extends object = Record<string, unknown>>(c: Context): Promise<T> {
  try {
    const value = (await c.req.json()) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return {} as T;
    return value as T;
  } catch {
    return {} as T;
  }
}

/**
 * items 上的全局个人状态位。
 *
 * 判据只有一个：**这一行是不是当前访问者本人的状态**（viewer.hideGlobalState，见 globalStateHidden）。
 *   自建站未登录（且没开登录）→ 是本人，直接映射（含 4 个行为时间戳）；
 *   公开站 / 有登录用户 / 自建站开了登录的匿名访客 → 不是本人，全部清零。
 *   applyUserStates 只覆盖布尔量，时间戳必须在这里连根清零，否则就是
 *   「布尔修好了、站长什么时候看过/赞过这条还是漏出去」（审查 P1-1）。
 * 两个分支必须返回同一组键：早退分支少返回一个键，shape() 的 ...row 就会把它原样透传出去。
 */
export function itemStateFlags(row: ItemRow, viewer: Viewer) {
  if (viewer.hideGlobalState) {
    return {
      starred: false,
      liked: false,
      read: false,
      opened: false,
      starred_at: null,
      liked_at: null,
      ignored_at: null,
      read_at: null,
      opened_at: null,
    };
  }
  return {
    starred: row.starred === 1,
    liked: row.liked === 1,
    read: Boolean(row.read_at),
    opened: Boolean(row.opened_at),
    starred_at: row.starred_at ?? null,
    liked_at: row.liked_at ?? null,
    ignored_at: row.ignored_at ?? null,
    read_at: row.read_at ?? null,
    opened_at: row.opened_at ?? null,
  };
}

/** 个人状态写入口的请求体：/api/items/:id、/api/self/items/:id、/api/me/items/:id 共用同一口径。 */
export type ItemStateBody = { starred?: boolean; liked?: boolean; status?: string; read?: boolean; opened?: boolean };

/**
 * /api/self/* 的写集合：**只有纯个人列**。
 *
 * status 不是个人列：它同时是站点内容列（expired 到期下线、review 待复核、ignored 对访客隐藏），
 * 而且 retention 对 status='ignored' 走 ignoredDays（默认 14 天）物理删除。
 * 把它放进「匿名也能写」的通道 = 匿名者能把任意条目提前 46~166 天删掉（审查 R2-P0-1 实测）。
 * 所以它不是「可直接执行的列」：/api/self 的 status 走 writePersonalVisibility 的受限转移，
 * 个人列写入前也必须先剔除 status（pickPersonalColumns），否则共用片段会绕过受限校验。
 */
export const SELF_WRITABLE_KEYS = ["starred", "liked", "read", "opened"] as const;

/** 请求体里出现了 status（哪怕值非法）——用于给 /api/self 一个能看懂的 400，而不是静默丢弃。 */
export function hasStatusField(body: ItemStateBody): boolean {
  return (body as Record<string, unknown>).status !== undefined;
}

/**
 * 只保留**纯个人列**（starred / liked / read）的请求体副本。
 *
 * /api/self/* 的个人列写入必须走这个函数，不能把原始 body 直接交给 writeItemsState：
 * writeItemsState 与 /api/items（管理写入口）共用 itemsStateAssignments，那份片段**含 status 分支**。
 * 先写个人列时若把 status 一并带进去，就会在 writePersonalVisibility 校验之前
 * 把 expired / review 先改成 active / ignored —— 「当前状态必须是 active/ignored」这条
 * 转移限制会被自己的前置写入绕开（审查 R3-P0-1；实测 {status:"active", read:false}
 * 能在 production 无 ADMIN_TOKEN 的自建站上复活 expired 条目）。
 * 白名单是「按允许的键挑」而不是「按禁止的键删」：将来 itemsStateAssignments 再加列时，
 * 默认不会漏进个人通道。
 */
export function pickPersonalColumns(body: ItemStateBody): ItemStateBody {
  const picked: ItemStateBody = {};
  for (const key of SELF_WRITABLE_KEYS) {
    if (key === "opened") {
      // opened 只支持 true（单向记录首次打开时间）；传 false 与 /api/items、/api/me 同口径返回 400
      if (body.opened === true) picked.opened = true;
    } else if (typeof body[key] === "boolean") {
      picked[key] = body[key];
    }
  }
  return picked;
}

/**
 * 「不想看 / 恢复到列表」在自建站个人通道上的**受限**写法（审查 R2-P0-1 的收口）。
 *
 * 为什么不能直接复用 itemsStateAssignments 的 status 分支：
 * 那条分支能写任意「active / ignored / expired」，而这条通道对匿名者开放（未设密码的自建站）——
 * 匿名者就能把 expired 复活、把 review 放出来、把整站标成 ignored 让 retention 按 14 天物理删除。
 *
 * 这里只允许一种状态转移：`active <-> ignored`，且**只对当前状态本来就是 active 或 ignored 的条目生效**。
 *   - expired（到期下线）与 review（待复核）一律拒绝：那是站点内容状态，不是用户的「不想看」；
 *   - 转移方向也被限定，不能借 ignored 当跳板把 expired 变成 active。
 * 恢复方向还多一条限制（审查必改第 7 条）：**AI 判噪关闭的条目不能从个人通道恢复**。
 * 判据只认显式溯源（ignored_by='ai'）——**绝不用 ai_keep 反推关闭者**（复验第 1 条）：
 * 老库历史行的 ignored_by 是 NULL，按约定「来源不明 = 人工」必须可恢复；用 ai_keep=0 反推
 * 会把「AI 曾判噪、但用户自己关掉」的老记录也挡在外面。
 *
 * 返回值是拒绝原因（以前是布尔 + 一句笼统的 400 文案）：调用方据此区分
 * 「当前状态是 expired/review」与「这是 AI 关闭项」，给出可读提示。
 */
export type PersonalVisibilityResult = "ok" | "not-allowed-status" | "ai-closed";

export function writePersonalVisibility(
  itemId: number,
  next: "active" | "ignored",
  now = new Date().toISOString(),
): PersonalVisibilityResult {
  const row = get<{ status: string; ignored_by: string | null }>(
    "SELECT status, ignored_by FROM items WHERE id = ?",
    itemId,
  );
  if (!row) return "not-allowed-status";
  if (row.status !== "active" && row.status !== "ignored") return "not-allowed-status";
  // 恢复方向：只有能证明是 AI 关的才拒绝；来源不明（老库 NULL）就是人工关闭，必须能恢复。
  if (next === "active" && row.ignored_by === "ai") return "ai-closed";
  if (next === "active") {
    // 恢复要一并清软删标记：retention 软删过的条目只改 status 仍然不在任何列表里（R3-P1-1）。
    // ignored_by 也清空 —— 来源只在关闭态有意义。
    run("UPDATE items SET status = 'active', ignored_at = NULL, ignored_by = NULL, deleted_at = NULL WHERE id = ?", itemId);
    return "ok";
  }
  // 关闭方向：只有 active → ignored 这一跳才算「用户亲手关的」（复验第 7 条）。
  // 对已经 ignored 的条目再关一次（重试 / 双击 / Bot 重复 hide）直接幂等返回，绝不写 ignored_at
  // 也不改写 ignored_by —— 否则既会把 AI 判噪关闭项污染成带 ignored_at 的用户负反馈，
  // 也会把人工已关闭项的衰减时间刷新成当前时刻。
  if (row.status === "ignored") return "ok";
  run(
    "UPDATE items SET status = 'ignored', ignored_at = ?, ignored_by = 'user' WHERE id = ?",
    now,
    itemId,
  );
  return "ok";
}

/**
 * 拼「items 全局个人状态」的 UPDATE 片段 —— 自建站未登录时的唯一实现。
 *
 * PATCH /api/items/:id（管理写入口）与 PATCH /api/self/items/:id（个人状态写入口）
 * 必须共用这一份：复制两份后只要一边多写一列，两条路径的状态就会永久分叉。
 * 这里只许出现个人状态列。title / url / category / score / ai 这些条目内容**绝不能**进来。
 * status 只认 active / ignored / expired（「待复核」之类的编辑动作是管理动作，只走管理接口）；
 * ignored 同时落 ignored_at，个性化负反馈按这个时间做衰减；
 * 恢复 active 时把 ignored_at 清成 NULL —— 不清的话，「关闭 → 恢复 → AI 复核再置 ignored」
 * 会继承用户上一次关闭的时间戳，个性化把 AI 判定当成用户负反馈（审查 R2-P1-3 / F2 P1-E）。
 */
export function itemsStateAssignments(body: ItemStateBody, now: string): { sets: string[]; params: SqlValue[] } {
  const sets: string[] = [];
  const params: SqlValue[] = [];
  if (typeof body.starred === "boolean") {
    sets.push("starred = ?", "starred_at = ?");
    params.push(body.starred ? 1 : 0, body.starred ? now : null);
  }
  // 点赞：自建模式的个人信号落在 items 全局列，与公开站的 user_item_states.liked 对应。
  // 时间戳一起写：个性化按行为发生时间做 30 天半衰期衰减，不能拿条目入库时间顶替。
  if (typeof body.liked === "boolean") {
    sets.push("liked = ?", "liked_at = ?");
    params.push(body.liked ? 1 : 0, body.liked ? now : null);
  }
  if (body.status && ["active", "ignored", "expired"].includes(body.status)) {
    sets.push("status = ?");
    params.push(body.status);
    if (body.status === "ignored") {
      // 幂等关闭（终轮复验）：只有 **active → ignored** 这一跳才写「人工关闭」的行为时间与来源。
      // 对已经 ignored 的条目再关一次（重复点击 / 批量重放 / 管理员接管后重试）必须原样保留：
      // 以前无条件写 'user'，把 AI 判噪的 'ai' 洗成人工来源 → 清理预演从「硬删」变成「软删」→
      // 公开站的「清理全局个人状态」随即把它恢复成 active 上线，AI 判定要丢的内容反而被放出来。
      // SQLite 的 SET 表达式读到的是**更新前**的旧行，所以 CASE 判的就是原状态。
      sets.push("ignored_at = CASE WHEN status = 'ignored' THEN ignored_at ELSE ? END");
      params.push(now);
      sets.push("ignored_by = CASE WHEN status = 'ignored' THEN ignored_by ELSE 'user' END");
    } else {
      // 恢复 / 下线：清行为时间与来源（溯源只在关闭态有意义）。
      // 恢复必须一并清软删标记：retention 把「用户关闭」的条目软删（deleted_at 非空）后，
      // 只改 status 而不清它，条目仍然不在任何列表里（审查 R3-P1-1）。
      sets.push("ignored_at = ?", "ignored_by = ?");
      params.push(null, null);
      if (body.status === "active") sets.push("deleted_at = NULL");
    }
  }
  if (typeof body.read === "boolean") {
    sets.push("read_at = ?");
    params.push(body.read ? now : null);
  }
  if (body.opened === true) {
    // 点开原文：首次记录 opened_at，重复点击不覆盖；与手动标已读 (read_at) 彻底拆开
    sets.push("opened_at = COALESCE(opened_at, ?)");
    params.push(now);
  }
  return { sets, params };
}

/** 把个人状态写进 items 全局列；返回 false 表示请求体没有任何可写字段（调用方回 400）。 */
export function writeItemsState(itemId: number, body: ItemStateBody, now = new Date().toISOString()): boolean {
  const { sets, params } = itemsStateAssignments(body, now);
  if (!sets.length) return false;
  run(`UPDATE items SET ${sets.join(", ")} WHERE id = ?`, ...params, itemId);
  return true;
}

/**
 * 批量动作 → items 全局个人状态的 UPDATE 片段；返回 null 表示不支持的动作。
 *
 * /api/items/batch（管理写入口）与 /api/self/items/batch（个人状态写入口）共用这一份。
 * restore 要重判屏蔽命中（条目在过期期间可能新增命中规则），所以单独标出来交给调用方做，
 * 这里不直接引 registerApi 内部的 resyncBlockedForItem。
 */
export function itemsBatchAssignments(action: string, now: string): { sets: string[]; params: SqlValue[]; resync: boolean } | null {
  switch (action) {
    case "read":
      return { sets: ["read_at = ?"], params: [now], resync: false };
    case "unread":
      return { sets: ["read_at = NULL"], params: [], resync: false };
    case "ignore":
      // ignored_at 是「关闭」这一行为的发生时间，个性化负反馈按它做衰减；
      // ignored_by='user' 是关闭来源（审查必改第 1 条）：保留策略只对 'ai' 硬删。
      // 幂等关闭（终轮复验）：对已经是 ignored 的行必须原样保留这两列 —— 单条入口
      // （itemsStateAssignments）用同一套 CASE，两条通道的语义不能分叉：
      // 覆盖成 'user' 会让 AI 判噪的条目从「硬删」掉进「软删」，随后被 purge-global-state 恢复上线。
      return {
        sets: [
          "status = 'ignored'",
          "ignored_at = CASE WHEN status = 'ignored' THEN ignored_at ELSE ? END",
          "ignored_by = CASE WHEN status = 'ignored' THEN ignored_by ELSE 'user' END",
        ],
        params: [now],
        resync: false,
      };
    case "restore":
      // 恢复必须连带清掉 ignored_at：只写 status='active' 会把「用户关闭」的时间戳留在行上，
      // 之后 AI 复核把同一条改回 ignored（不写 ignored_at）就被个性化误判成用户负反馈，
      // 关闭方向整体反转（审查 R2-P1-3 证据、F2 的 P1-E）。
      // deleted_at 同理：retention 软删过的条目不清它，恢复等于没恢复（审查 R3-P1-1）。
      // ignored_by 一起清：来源只在「关闭」态有意义，恢复后残留会让下一次 AI 关闭继承旧来源。
      return { sets: ["status = 'active'", "ignored_at = NULL", "ignored_by = NULL", "deleted_at = NULL"], params: [], resync: true };
    case "like":
      return { sets: ["liked = 1", "liked_at = ?"], params: [now], resync: false };
    case "unlike":
      return { sets: ["liked = 0", "liked_at = NULL"], params: [], resync: false };
    default:
      return null;
  }
}

/** 批量写 items 全局个人状态；返回 false 表示动作不支持。`resync` 用于 restore 后重判屏蔽命中。 */
export function writeItemsStateBatch(
  ids: number[],
  action: string,
  resync: (itemId: number) => void,
  now = new Date().toISOString(),
): boolean {
  const plan = itemsBatchAssignments(action, now);
  if (!plan) return false;
  run(
    `UPDATE items SET ${plan.sets.join(", ")} WHERE id IN (${ids.map(() => "?").join(",")})`,
    ...plan.params,
    ...ids,
  );
  if (plan.resync) for (const itemId of ids) resync(itemId);
  return true;
}

export function shape(row: ItemRow, keywords: string[] = [], blockedBy: string | null = null, viewer: Viewer) {
  let tags: string[] = [];
  try {
    tags = JSON.parse(row.tags) as string[];
  } catch {
    tags = [];
  }
  let codes: string[] = [];
  try {
    codes = JSON.parse(row.codes ?? "[]") as string[];
    if (!Array.isArray(codes)) codes = [];
  } catch {
    codes = [];
  }
  let ai: unknown = null;
  if (row.ai) {
    try {
      ai = JSON.parse(row.ai);
    } catch {
      ai = null;
    }
  }
  const friction =
    typeof row.friction_csv === "string"
      ? (row.friction_csv ? row.friction_csv.split(",").filter(isFrictionTag) : [])
      : resolveItemFriction({
          ai,
          title: row.title,
          summary: row.summary,
          kind: row.kind,
          category: row.category,
        });
  return {
    ...row,
    friction_csv: undefined,
    tags,
    codes,
    friction,
    ai,
    ...itemStateFlags(row, viewer),
    raw: undefined,
    matched: matchKeywords(row, keywords),
    blockedBy,
  };
}

/**
 * 公开站：把「个人收藏 / 已读」覆盖到列表结果上。
 * items 表里的 starred / read_at 是自建站的全局状态，公开站不能拿来给用户看，
 * 否则 A 的收藏会显示成 B 的收藏。
 */
export function applyUserStates<T extends { id: number; starred: boolean; liked: boolean; read: boolean; opened?: boolean }>(list: T[], userId: number | null): T[] {
  if (!list.length) return list;
  if (!userId) return isPublicSite ? list.map((item) => ({ ...item, starred: false, liked: false, read: false, opened: false })) : list;
  const states = loadUserStates(
    userId,
    list.map((x) => x.id),
  );
  for (const it of list) {
    const s = states.get(it.id);
    it.starred = s?.starred ?? false;
    it.read = s?.read ?? false;
    it.liked = s?.liked ?? false;
    it.opened = s?.opened ?? false;
    if (s?.hidden) Object.assign(it, { status: "ignored" });
  }
  return list;
}

export const SORTS: Record<string, string> = {
  score: "score DESC, COALESCE(published_at, first_seen_at) DESC",
  newest: "COALESCE(published_at, first_seen_at) DESC",
  oldest: "COALESCE(published_at, first_seen_at) ASC",
  expiring: "CASE WHEN expires_at IS NULL THEN 1 ELSE 0 END ASC, expires_at ASC, score DESC",
  price_asc: "CASE WHEN is_free = 1 THEN 0 WHEN price IS NOT NULL THEN price ELSE 999999 END ASC, score DESC",
};
/**
 * 跨源聚类的唯一入口：「N 个来源」徽标和展开列表必须用同一个候选池。
 * 池子 = 同一 (kind, category) 分组，与当前筛选条件无关：
 *   - game 类不设时间下限（喜加一活动寿命长，旧帖仍是同一福利）
 *   - 其它类只看近 CLUSTER_WINDOW_DAYS 天（更早的靠 TitleDeduper 的 48h 窗口也合不到一起）
 * 以前列表按「当前筛选结果的前 300 条」聚类、/related 按「全局 score 前 300 条」再聚一次，
 * 两个池子不同，于是出现「35 个来源、点开 0 条」。
 */
export const CLUSTER_WINDOW_DAYS = 3;
// 900 条池子 × 每次请求命中的几十个 (kind,category) 组合 = 单次请求要建几十个聚类索引，
// 2 核机器上直接把 /api/items 拖到 6-9 秒。降到 300 后徽标精度基本不变（同组内 300 条已够数来源），
// 但索引构造成本降到三分之一。
export const CLUSTER_POOL_LIMIT = 150;

/** 聚类只需要这几列：items.content / raw 是整篇正文，整池 900 行一起取会把单次请求拖到几百毫秒。 */
export type ClusterPoolRow = {
  id: number;
  title: string;
  title_key: string | null;
  url_key: string | null;
  canonical_id: number | null;
  category: string | null;
  kind: string | null;
  published_at: string | null;
  first_seen_at: string;
};

/**
 * 聚类候选池的 WHERE 片段（唯一入口，测试直接钉它）。
 *
 * 为什么不是 `kind IS ?` / `category IS ?`：
 * SQLite **无法**用索引处理「`列 IS 绑定参数`」这种形态（参数可能为 NULL，规划期定不下来），
 * 于是每次取一组候选池都要从 `idx_items_status_time` 顺着时间轴把**全部** active 条目扫一遍、
 * 逐行判 kind/category —— 单组实测 63ms（本机 2 万行）。一次列表请求要取几十组，
 * 130 组全量冷建实测 514ms；而 200k 行时它只会更长。
 *
 * 拆成「值是 NULL 就用 `IS NULL`，否则用 `=`」之后，规划器能吃到
 * `idx_items_active_group_time(status, kind, category, 时间)`，130 组全量冷建 8ms（64x）。
 * 语义完全等价：`x IS ?` 在 ? 为 NULL 时等于 `x IS NULL`，非 NULL 时等于 `x = ?`。
 */
/**
 * 聚类的分组列：v49 起是物化列 `dedup_bucket`（虚拟生成列 + 索引），老库退回原表达式。
 *
 * 为什么要物化：`PARTITION BY title_key, <CASE WHEN … julianday(…) …> END>` 里带表达式，
 * 索引完全用不上，规划器只能全表扫 + 全量排序。生产实测那条窗口 1604ms / 1354ms。
 * 物化之后 `(status, title_key, dedup_bucket, score DESC, id)` 这个索引能同时喂饱
 * 「分区」和「组内排序」，窗口顺着索引流式跑完，不需要临时 B-Tree。
 */
export let dedupBucketReady: boolean | null = null;
export function dedupBucketSql(): string {
  if (dedupBucketReady === null) {
    dedupBucketReady = Boolean(
      get<{ one: number }>("SELECT 1 AS one FROM pragma_table_xinfo('items') WHERE name = 'dedup_bucket'"),
    );
  }
  return dedupBucketReady ? "dedup_bucket" : DEDUP_BUCKET_EXPR;
}
export function clusterPoolPredicate(
  kind: string | null | undefined,
  category: string | null | undefined,
): { where: string; params: string[] } {
  const kindNull = kind === null || kind === undefined;
  const categoryNull = category === null || category === undefined;
  return {
    where: `status = 'active' AND deleted_at IS NULL AND ${kindNull ? "kind IS NULL" : "kind = ?"} AND ${categoryNull ? "category IS NULL" : "category = ?"}`,
    params: [...(kindNull ? [] : [kind as string]), ...(categoryNull ? [] : [category as string])],
  };
}

/** 候选池专用索引（v48 建的）：`(status, kind, category, COALESCE(时间) DESC) WHERE deleted_at IS NULL`。 */
export const CLUSTER_POOL_INDEX = "idx_items_active_group_time";

/**
 * 候选池查询的索引提示。
 *
 * 为什么不靠规划器自己选：谓词改对之后，本地（没有任何 `sqlite_stat1`）规划器确实会选
 * `idx_items_active_group_time`，但**真实库上不会** —— 线上实测 `EXPLAIN QUERY PLAN` 对
 * `kind = ?` 与 `kind IS ?` 都给出 `SEARCH TABLE items USING INDEX idx_items_kind (kind=?)`。
 * `idx_items_kind` 只有一列，`kind='deal'` 有 3284 行：等于每组池子都要回表把这 3284 行
 * 按 category / status / 时间逐行过滤再排序，单池 30ms 量级、108 池 3.6 秒 —— 和改之前一个量级。
 *
 * 规划器选哪个索引取决于它对「顺着时间轴扫多久能凑够 150 条」的估计，而那个估计随分布漂移；
 * 这条查询的形状（四个前缀等值 + 表达式排序 + LIMIT）和这个索引是严丝合缝的，没有别的合理解。
 * 所以这里用 `INDEXED BY` 钉死，让修复不依赖统计信息碰运气。`ANALYZE` 仍然在迁移收尾跑一次
 * （见 db.ts 的 refreshPlannerStats），只是别让正确性压在它身上。
 *
 * 索引不存在时（老库还没跑到 v48、或测试里只建了表）退回不带提示的 SQL：
 * `INDEXED BY` 在索引缺失时是**硬报错**，不能无条件加。
 */
export let poolIndexPresent: boolean | null = null;
export function poolIndexHint(): string {
  if (poolIndexPresent === null) {
    poolIndexPresent = Boolean(
      get<{ one: number }>("SELECT 1 AS one FROM sqlite_master WHERE type = 'index' AND name = ?", CLUSTER_POOL_INDEX),
    );
  }
  return poolIndexPresent ? `INDEXED BY ${CLUSTER_POOL_INDEX}` : "";
}

/** 测试用：清掉索引存在性缓存（重建库之后重新探测）。 */
/** 测试用：清空聚类索引缓存（warmClusterCache 的「已建过就不建」需要）。 */
export function resetClusterIndexCacheForTests(): void {
  clusterIndexCache.clear();
  lastFingerprintsRev = "";
  lastFingerprintsMap = null;
}

export function resetClusterPoolIndexCache(): void {
  poolIndexPresent = null;
}

/**
 * 候选池的 SQL 与参数：`loadClusterPool` 与测试共用同一份，避免测试钉的 SQL 和生产跑的不是一条。
 * `hint` 传 `INDEXED BY …` 或空串（空串 = 让规划器自己选）。
 */
export function clusterPoolQuery(
  kind: string | null | undefined,
  category: string | null | undefined,
  since: string,
  hint: string,
): { sql: string; params: SqlValue[] } {
  // game 类不设时间下限（喜加一活动寿命长）；bankcard 同理（bc: 周期键需覆盖完整自然月，非周期条目由 buildClusterIndex 按 2 天桶隔离）。
  const bounded = category !== "game" && category !== "bankcard";
  const pred = clusterPoolPredicate(kind, category);
  return {
    sql: `SELECT id, title, title_key, url_key, canonical_id, category, kind, published_at, first_seen_at
       FROM items ${hint}
      WHERE ${pred.where}
        ${bounded ? "AND COALESCE(published_at, first_seen_at) >= ?" : ""}
      ORDER BY COALESCE(published_at, first_seen_at) DESC LIMIT ?`,
    params: [...pred.params, ...(bounded ? [since] : []), CLUSTER_POOL_LIMIT],
  };
}

export function loadClusterPool(
  kind: string | null | undefined,
  category: string | null | undefined,
  since: string,
): ClusterPoolRow[] {
  const hint = poolIndexHint();
  const query = clusterPoolQuery(kind, category, since, hint);
  try {
    return all<ClusterPoolRow>(query.sql, ...query.params);
  } catch (err) {
    // 钉死索引是「性能偏好」，不能变成「单点故障」：这条 SQLite 用不了这个索引（老版本、
    // 索引被手工删掉、或者部分索引 + 表达式组合不被支持）时，退回让规划器自己选，并留一条 error。
    if (!hint) throw err;
    console.error(
      `[cluster] 候选池索引提示 ${CLUSTER_POOL_INDEX} 无法使用，已退回默认计划（会变慢，但不影响正确性）：` +
        `${err instanceof Error ? err.message : String(err)}`,
    );
    poolIndexPresent = false;
    const fallback = clusterPoolQuery(kind, category, since, "");
    return all<ClusterPoolRow>(fallback.sql, ...fallback.params);
  }
}
export type ClusterIndex = { rootOf: (id: number) => number; sizeOf: (root: number) => number };

export function buildClusterIndex(rows: readonly ClusterPoolRow[]): ClusterIndex {
  const entries = rows.map((r) => ({
    row: r,
    title: r.title,
    urlKey: r.url_key,
    canonicalId: r.canonical_id ?? null,
    category: r.category,
    kind: r.kind,
    publishedAt: r.published_at ?? r.first_seen_at,
  }));
  const deduper = new TitleDeduper(entries, [], { maxGapHours: 48 });

  // TitleDeduper 只认标题文本，不认落库的 title_key；而 SQL 折叠是按 title_key 做的。
  // 这里再按 title_key 补一次并查集，保证「列表折成一条」和「徽标算几个来源」用的是同一套分组。
  const parent = new Map<number, number>();
  const find = (x: number): number => {
    let cur = x;
    while (parent.get(cur) !== cur) {
      const up = parent.get(cur)!;
      parent.set(cur, parent.get(up) ?? up);
      cur = parent.get(cur)!;
    }
    return cur;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const e of entries) parent.set(e.row.id, e.row.id);
  const byDeduperRoot = new Map<number, number>();
  for (const e of entries) {
    const root = deduper.rootOf(e);
    const prev = byDeduperRoot.get(root);
    if (prev === undefined) byDeduperRoot.set(root, e.row.id);
    else union(prev, e.row.id);
  }
  const byTitleKey = new Map<string, number>();
  for (const e of entries) {
    const key = e.row.title_key;
    if (!key) continue;
    let mapKey = key;
    if (e.row.category === "bankcard" && !key.startsWith("bc:")) {
      const ts = e.row.published_at ?? e.row.first_seen_at;
      const ms = Date.parse(ts);
      const bucket = Number.isFinite(ms) ? Math.floor((ms / 86_400_000 + 2440587.5) / 2) : 0;
      mapKey = `${key}|${bucket}`;
    }
    const prev = byTitleKey.get(mapKey);
    if (prev === undefined) byTitleKey.set(mapKey, e.row.id);
    else union(prev, e.row.id);
  }

  const sizeByRoot = new Map<number, number>();
  for (const e of entries) {
    const root = find(e.row.id);
    sizeByRoot.set(root, (sizeByRoot.get(root) ?? 0) + 1);
  }
  return {
    rootOf: (id) => (parent.has(id) ? find(id) : id),
    sizeOf: (root) => sizeByRoot.get(root) ?? 1,
  };
}

export function clusterSince(): string {
  return new Date(Date.now() - CLUSTER_WINDOW_DAYS * 86_400_000).toISOString();
}

/**
 * 分组聚类索引带缓存：同一 (kind, category) 的池子在一次请求里被复用，跨请求也不必重算。
 * 用「条目数 + 最大 id + 最近一次 AI 审核时间」当版本号，入库或补审写入 canonical 后自动失效。
 */
/**
 * 聚类索引缓存：按 (kind, category) 分组缓存，5 分钟 TTL。
 *
 * 之前用 dbRevision() 当失效信号——采集进程每秒都在写库，导致缓存几乎每个请求都被全清，
 * 而全部频道一次要重建几十个分组的索引（每个 300 条跑 TitleDeduper），冷启动单次 5-6 秒。
 * 现在改成 TTL：一次重建后 5 分钟内都命中，实测同一请求从 5.5s 降到 4ms。
 * 「N 个来源」徽标最多延迟 5 分钟，对展示无影响。
 *
 * 2026-12 起 TTL 到期不再全量重建：见下面的 clusterFingerprints —— 只重算指纹变了的组合。
 */
export const CLUSTER_CACHE_TTL_MS = Number(process.env.CLUSTER_CACHE_TTL_MS ?? 5 * 60_000);
export type ClusterCacheEntry = { index: ClusterIndex; builtAt: number; fingerprint: string };
export const clusterIndexCache = new Map<string, ClusterCacheEntry>();

/** 重建次数与「这一轮重建了哪些组合」：给测试断言「只有变化的那个组合失效」用。 */
export let clusterBuildCount = 0;
export let lastScopeRebuilt: string[] = [];
let fingerprintScanCount = 0;
export function clusterBuildStats(): { builds: number; lastRebuilt: string[]; fingerprintScans: number } {
  return { builds: clusterBuildCount, lastRebuilt: [...lastScopeRebuilt], fingerprintScans: fingerprintScanCount };
}

/**
 * 全部 `(kind, category)` 组合的指纹：一条 `GROUP BY` 拿完，用来判断「这个池子要不要重算」。
 *
 * 为什么需要：TTL 到期时原来把 107 个组合**全部**重算一遍（本机 350ms、2 核 VPS 约 600ms），
 * 但两次重建之间通常只有一两个组合真的变了（采集 3 小时一轮、AI 审核分批）。
 *
 * 指纹要能捕捉到「新增 / 删除 / 改分数 / 改标题 / 重新分配到别的聚类」：
 *   n        条目数        → 新增、关闭、软删
 *   maxId    最大 id        → 新增（n 相同也可能换了一批）
 *   maxSeen  最近一次见到   → 重采/改标题（采集会推进 last_seen_at）
 *   scoreSum 分数总和       → 改分数（只改分数不动其它列）
 *   canonSum 聚类归属总和   → AI 审核写入 canonical_id
 * 任一列变了就重算这个组合 —— 方向是「宁可多算一个组合，也不能返回旧结果」。
 */
export function clusterFingerprints(): Map<string, string> {
  const rows = all<{
    k: string | null;
    c: string | null;
    n: number;
    maxId: number | null;
    maxSeen: string | null;
    scoreSum: number | null;
    canonSum: number | null;
  }>(
    `SELECT kind AS k, category AS c, COUNT(*) AS n, MAX(id) AS maxId, MAX(last_seen_at) AS maxSeen,
            COALESCE(SUM(score), 0) AS scoreSum, COALESCE(SUM(COALESCE(canonical_id, 0)), 0) AS canonSum
       FROM items WHERE status = 'active' AND deleted_at IS NULL
      GROUP BY kind, category`,
  );
  const map = new Map<string, string>();
  for (const r of rows) {
    map.set(
      `${r.k ?? ""}::${r.c ?? ""}`,
      `${r.n}:${r.maxId ?? 0}:${r.maxSeen ?? ""}:${r.scoreSum ?? 0}:${r.canonSum ?? 0}`,
    );
  }
  return map;
}
/**
 * 预热聚类缓存：把库里所有 (kind, category) 组合的索引先建好，**在 listen 之前跑完**（见 index.ts）。
 *
 * 以前是 `setTimeout(..., 2000)` 的纯后台任务，结果是容器起来后的第一个请求自己触发全量构建
 * （生产实测 1.13s），日志里也看不出预热到底跑没跑。现在改成阻塞式 + 明确日志：
 * 「启动慢 300ms」远好过「第一击慢 1.1s」，容器 healthcheck 有宽限期，等得起。
 *
 * 返回这次真正建了几个组合、用了多久，给启动日志用。
 */
let lastFingerprintsRev = "";
let lastFingerprintsMap: Map<string, string> | null = null;

/**
 * 按 dbRevision() 记忆化 clusterFingerprints()：两次扫描间 items 无写行变更时指纹结果必然相同，
 * TTL 到期直接拿上次指纹续期，跳过全表 SUM/MAX 扫描（8.4 万条库实测 0.2–0.9s，跨 TTL 首请求主因）。
 * items 任何真实写入都会推高 dbRevision()（本连接 total_changes 或其他连接 PRAGMA data_version），届时重算指纹差分。
 */
function cachedClusterFingerprints(): Map<string, string> {
  const rev = dbRevision();
  if (lastFingerprintsMap && lastFingerprintsRev === rev) return lastFingerprintsMap;
  const map = clusterFingerprints();
  lastFingerprintsMap = map;
  lastFingerprintsRev = dbRevision();
  fingerprintScanCount += 1;
  return map;
}

export async function warmClusterCache(
  log: (msg: string) => void = console.log,
): Promise<{ combos: number; built: number; reused: number; ms: number }> {
  const started = Date.now();
  const combos = all<{ kind: string | null; category: string | null }>(
    "SELECT DISTINCT kind, category FROM items WHERE status = 'active' AND deleted_at IS NULL",
  );
  const now = Date.now();
  const fingerprints = cachedClusterFingerprints();
  let built = 0;
  let reused = 0;
  for (const { kind, category } of combos) {
    const key = `${kind ?? ""}::${category ?? ""}`;
    const entry = clusterIndexCache.get(key);
    if (entry && now - entry.builtAt < CLUSTER_CACHE_TTL_MS) {
      reused += 1;
      continue;
    }
    const fingerprint = fingerprints.get(key) ?? "0:0::0:0";
    // 和请求路径同一套规则：指纹没变就只续期，不重算
    if (entry && entry.fingerprint === fingerprint) {
      entry.builtAt = Date.now();
      reused += 1;
      continue;
    }
    try {
      clusterIndexCache.set(key, {
        index: buildClusterIndex(loadClusterPool(kind, category, clusterSince())),
        builtAt: Date.now(),
        fingerprint,
      });
      built += 1;
    } catch { /* 单个分组失败不影响其它 */ }
    // 启动期这里不 sleep：现在是在 listen 之前同步跑完，没有「饿死用户请求」的问题
  }
  const ms = Date.now() - started;
  log(`[warm] cluster cache ${combos.length} combos, built ${built}, reused ${reused}, ${ms}ms`);
  return { combos: combos.length, built, reused, ms };
}

/**
 * 一次请求内复用的分组聚类入口：同一请求里同一个分组只算一次。
 *
 * TTL 到期不再「全量重建」：先用一条 `GROUP BY` 拿到全部组合的指纹，**只有指纹变了的组合才重算**，
 * 没变就直接续期复用。采集是 3 小时一轮、AI 审核分批，两次 TTL 之间通常只有一两个组合真的变了。
 */
export function createClusterScope(): (kind: string | null | undefined, category: string | null | undefined) => ClusterIndex {
  const now = Date.now();
  const local = new Map<string, ClusterIndex>();
  // 指纹查询本身要扫一遍 items：只有真的遇到过期条目时才去取，全命中的请求是零成本
  let fingerprints: Map<string, string> | null = null;
  const fingerprintOf = (key: string): string => {
    if (!fingerprints) fingerprints = cachedClusterFingerprints();
    return fingerprints.get(key) ?? "0:0::0:0";
  };
  lastScopeRebuilt = [];
  return (kind, category) => {
    const key = `${kind ?? ""}::${category ?? ""}`;
    const cached = local.get(key);
    if (cached) return cached;
    const entry = clusterIndexCache.get(key);
    let index: ClusterIndex;
    if (entry && now - entry.builtAt < CLUSTER_CACHE_TTL_MS) {
      index = entry.index;
    } else {
      const fingerprint = fingerprintOf(key);
      if (entry && entry.fingerprint === fingerprint) {
        // 内容没变：只续期，不重算（这就是「TTL 到期 = 检查指纹」）
        entry.builtAt = now;
        index = entry.index;
      } else {
        index = buildClusterIndex(loadClusterPool(kind, category, clusterSince()));
        clusterIndexCache.set(key, { index, builtAt: now, fingerprint });
        clusterBuildCount += 1;
        lastScopeRebuilt.push(key);
      }
    }
    local.set(key, index);
    return index;
  };
}
/**
 * 屏蔽规则命中统计（`GET /api/block-rules` 的数据源）。
 *
 * 以前这个接口在请求体里跑两遍 R×I 匹配：一遍算每条规则的 hits，一遍算「被任意启用规则挡掉多少条」。
 * 现在合并成一遍——每个条目的 text 只拼一次、每条规则只编译一次，两处统计在同一次匹配里累加。
 *
 * 结果按 `dbRevision()` 缓存：规则、条目、状态任何写入都会让 revision 变化，所以永远不会显示旧数据；
 * 没有写入时重复打开面板是零成本。这里特意不用「固定 30 秒 TTL」——TTL 期间可能返回过期命中数，
 * 而 revision 方案既简单（一次字符串比较）又不会。
 */
export type BlockRuleStats = {
  rules: Array<Omit<BlockRule, "enabled"> & { enabled: boolean; hits: number }>;
  totalBlocked: number;
  presets: typeof PRESET_NOISE_PATTERNS;
};

export const blockRuleStatsCache: Map<string, BlockRuleStats> = new Map();
export let blockRuleStatsComputations = 0;

/** 测试用：命中缓存时不重复计算，据此断言缓存真的生效。 */
export function blockRuleStatsComputationCount(): number {
  return blockRuleStatsComputations;
}

export function blockRuleStats(): BlockRuleStats {
  const revision = dbRevision();
  const cached = blockRuleStatsCache.get(revision);
  if (cached) return cached;

  const rules = all<BlockRule>("SELECT id, pattern, mode, scope, enabled, created_at FROM block_rules ORDER BY id DESC");
  const activeItems = all<{ id: number; source_id: string; title: string; summary: string | null }>(
    "SELECT id, source_id, title, summary FROM items WHERE status = 'active'",
  );
  const matchers = rules.map((rule) => compileRule(rule));
  const hits = new Array<number>(rules.length).fill(0);
  let totalBlocked = 0;
  for (const item of activeItems) {
    const text = item.title + " " + (item.summary ?? "");
    let blocked = false;
    for (let index = 0; index < matchers.length; index += 1) {
      if (!matchers[index]!(text, item.source_id)) continue;
      hits[index] = (hits[index] ?? 0) + 1;
      // 只算一次：被任意一条启用规则命中即计入 totalBlocked（原逻辑是 matchers.some）
      if (!blocked && rules[index]!.enabled === 1) blocked = true;
    }
    if (blocked) totalBlocked += 1;
  }

  const value: BlockRuleStats = {
    rules: rules.map((rule, index) => ({ ...rule, enabled: rule.enabled === 1, hits: hits[index] ?? 0 })),
    totalBlocked,
    presets: PRESET_NOISE_PATTERNS,
  };
  blockRuleStatsComputations += 1;
  // 只留最新一份：revision 变了旧结果就没用了
  blockRuleStatsCache.clear();
  blockRuleStatsCache.set(revision, value);
  return value;
}
/**
 * scope 用于公开站：个人状态（关闭/收藏/已读）存在 user_item_states 里，
 * 必须用自包含 EXISTS 子查询过滤 —— merge=1 时的窗口函数子查询只查 items 单表，
 * 拿不到外层 JOIN 别名，写成 JOIN 会在 merge 模式下直接报错。
 */
export type QueryScope = {
  userId: number | null;
  publicMode: boolean;
  /** 管理员可在公开站查看 review/ignored 等非 active 状态 */
  adminView?: boolean;
  /**
   * items 全局个人状态**不属于**当前访问者（见 globalStateHidden）。
   * 省略时按 publicMode 推断：公开站任何人的个人状态都在自己身上，自建站默认就是站长本人。
   */
  hideGlobalState?: boolean;
};

/**
 * 游客口径的唯一入口：公开站未登录访客看不到 `GUEST_HIDDEN_CATEGORIES`（默认 pan/course，版权敏感）。
 * 这条规则只写在 `buildItemsQuery` 里时，RSS / 日报 / 详情 / 相关条目就是后门——凡是「公开可取」的通道都必须经过这里。
 * 返回 null 表示不隐藏：自建站没有游客概念，已登录用户按账号语义（与 `/api/items` 一致），或没配隐藏分类。
 * `prefix` 用于带 JOIN 的查询（如 `items.`），避免列名有歧义。
 */
export function guestHiddenClause(scope: { publicMode: boolean; userId: number | null }, prefix = ""): { clause: string; params: string[] } | null {
  if (!scope.publicMode || scope.userId !== null || !config.guestHiddenCategories.length) return null;
  const hidden = config.guestHiddenCategories;
  return { clause: `COALESCE(${prefix}category, 'other') NOT IN (${hidden.map(() => "?").join(",")})`, params: [...hidden] };
}

/**
 * 「当前访问者能看到哪些条目」的唯一定义（审查必改第 4、5 条）。
 *
 * 列表 / 详情已经各自判过一遍可见性，但日报归档与统计又各写了一遍，于是出现了三处漂移：
 * 游客的日报归档直接给出未过滤的条目 ID、冻结的 `text` 里能读到已软删条目的标题与链接、
 * 统计把 ignored/expired/隐藏分类一并算进去（游客 last24h 比列表里看到的多两条）。
 * 凡是「聚合 / 归档 / 二次拼接」的地方都必须走这里，不要再手写一段 WHERE。
 *
 * 口径（与 buildItemsQuery 的默认视图逐条对齐，复验第 4、5 条）：
 *   - `deleted_at IS NULL`：软删的条目对任何人都不可见（管理员也只走 /api/retention/* 专用入口）；
 *   - **站长本人之外的人只能看到 `status='active'`**：ignored / expired / review 是站点内部状态。
 *     「站长本人」= hideGlobalState 为假（自建站未开登录，或用管理凭据认证过的站长）；
 *     公开站的普通成员、开了登录的自建站上任何人（含匿名与隐式管理员）都不是。
 *     这条以前只判 publicMode，于是开了登录的自建站上游客 / 成员的 last24h 与已读扣减
 *     都把 expired / ignored 算了进去（复验第 5 条实测 4 vs 2、unread 少算）。
 *   - 有登录用户时，排除他自己关掉的条目（user_item_states.hidden = 1），与列表的 q.status 判据一致；
 *   - 隐藏分类走 guestHiddenClause（唯一入口，不在各处复制）；
 *   - **已启用的屏蔽规则一并下推**（复验第 4 条：列表排除了，归档还在返回它的 ID）——
 *     与 buildItemsQuery 共用 blockRuleWhere，keyword 走 NOT LIKE、regex 走 blocked_items。
 *
 * 站长本人保留全状态视图：运维面板的「已过期 / AI 拒绝」计数才有意义。
 */
export function visibleItemsWhere(scope: QueryScope, rules: BlockRule[] = []): { where: string[]; params: SqlValue[] } {
  const where: string[] = ["items.deleted_at IS NULL"];
  const params: SqlValue[] = [];
  const hideGlobalState = scopeHideGlobalState(scope);
  const ownerView = !hideGlobalState && scope.userId === null;
  if (!ownerView && !scope.adminView) where.push("items.status = 'active'");
  if (scope.userId !== null) {
    where.push(
      "NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.hidden = 1)",
    );
    params.push(scope.userId);
  }
  const guestHidden = guestHiddenClause(scope, "items.");
  if (guestHidden) {
    where.push(guestHidden.clause);
    params.push(...guestHidden.params);
  }
  const blocked = blockRuleWhere(rules, "items.");
  where.push(...blocked.where);
  params.push(...blocked.params);
  return { where, params };
}

/** digests.item_ids 存的是 JSON 数组字符串；解析失败按空数组，别让一条坏数据把整个归档打成 500。 */
export function digestItemIds(raw: string): number[] {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed.filter((n): n is number => Number.isInteger(n)) : [];
  } catch {
    return [];
  }
}

/**
 * 「关注词」属于谁（审查必改第 4 条 / 复验第 4 条）。
 *
 * 判据只有一个：**那批词是不是当前访问者自己的**。
 *   - 有登录用户 → 他自己的个人关注词（user_subscriptions）；
 *   - 没有登录用户、且 items 全局状态不属于他（hideGlobalState）→ 一条都没有：
 *     公开站游客、以及**开了登录的自建站上任何人**（复验第 4 条：匿名和会员都收到了站长的关注词）；
 *   - 没有登录用户、全局状态就是他的（自建站未开登录的匿名访问者，或持凭据认证的站长）→ 全局关注词。
 * 列表 / 详情 / 日报必须共用这一份，否则同一份 items 在三个入口上的 matched 会不一样。
 */
export function subKeywordsFor(scope: { userId: number | null; hideGlobalState: boolean }): string[] {
  if (scope.userId !== null) return loadUserSubscriptions(scope.userId);
  if (scope.hideGlobalState) return [];
  return all<{ keyword: string }>("SELECT keyword FROM subscriptions ORDER BY keyword").map((r) => r.keyword);
}

/** 从 QueryScope 推 hideGlobalState（省略时与 publicMode 同义，见类型注释）。 */
export function scopeHideGlobalState(scope: QueryScope): boolean {
  return scope.hideGlobalState ?? scope.publicMode;
}

/**
 * 屏蔽规则 → WHERE 片段（keyword 走 SQL NOT LIKE，regex 走已持久化的 blocked_items）。
 *
 * 抽出来是因为「默认列表」与「聚合 / 归档的可见集合」必须**用同一份屏蔽口径**（复验第 4、5 条）：
 * 以前只有 buildItemsQuery 里下推这些规则，日报归档与统计各写一段 WHERE，于是
 * 「列表里已经被屏蔽词挡掉的条目」在归档 ID、归档正文、last24h 里照样存在。
 *
 * `prefix` 只在查询里用了别名/需要消歧时传（列表不用，保持 14 条出厂频道的 SQL 逐字节不变）。
 */
export function blockRuleWhere(rules: BlockRule[], prefix = ""): { where: string[]; params: SqlValue[] } {
  const where: string[] = [];
  const params: SqlValue[] = [];
  let globalKeywords = 0;
  const regexRules: BlockRule[] = [];
  for (const r of rules) {
    if (r.mode === "regex") {
      regexRules.push(r);
      continue;
    }
    // 全局关键词规则的命中已经在写入时算好并落库（blocked_keyword_items，v50），
    // 这里不再下推 NOT LIKE —— 那才是「每条规则 × 每一行」的那 1.5 秒。
    // 个人规则（origin='user'）永远走下面那条 NOT LIKE：进共享表等于广播个人偏好。
    const scopeAll = (r.scope || "all") === "all";
    if (scopeAll && (r.origin ?? "site") === "site") {
      globalKeywords += 1;
      continue;
    }
    // 走到这里的：scope=<source_id> 的站点规则，以及全部个人规则（origin='user'）。
    // 个人规则即使 scope='all' 也留在这里逐条判 —— 它只对当前用户生效，进共享表就是广播。
    const pat = likePattern(r.pattern.toLowerCase());
    if (scopeAll) {
      where.push(`LOWER(${prefix}title || ' ' || COALESCE(${prefix}summary,'')) NOT LIKE ? ESCAPE '\\'`);
      params.push(pat);
    } else {
      where.push(`(${prefix}source_id != ? OR LOWER(${prefix}title || ' ' || COALESCE(${prefix}summary,'')) NOT LIKE ? ESCAPE '\\')`);
      params.push(r.scope, pat);
    }
  }
  if (globalKeywords) {
    // 一次 NOT IN 取代 N 条 NOT LIKE。per-source 与 user_block_rules 不进这张表：前者会把
    // 「只屏蔽某来源」变成全站屏蔽，后者等于把个人偏好广播给所有访客。
    where.push(`${prefix}id NOT IN (SELECT item_id FROM blocked_keyword_items)`);
  }
  if (regexRules.length) {
    // 正则没法下推成 SQL，但命中结果已经持久化在 blocked_items（见 enrich/blocked-store.ts）：
    // 这里只做一次 NOT IN 子查询。以前是「拉全表跑 JS 正则 + 按 (规则签名, active 条数, maxId) 缓存」，
    // 插入任意一条 active 条目就让缓存失效，下一次请求要重算 5-6 秒。
    where.push(`${prefix}id NOT IN (SELECT item_id FROM blocked_items)`);
  }
  return { where, params };
}

/**
 * 「默认列表」用的屏蔽规则：登录用户取个人规则（是否叠加全局由他自己设置），其余取站点全局规则。
 * 列表、归档、统计必须共用这一份，否则「列表里被屏蔽词挡掉的条目」会从归档 / 统计漏出来（复验第 4、5 条）。
 */
export function blockRulesFor(id: ReturnType<typeof identityOf>): BlockRule[] {
  return id.siteMode === "public" && id.user
    ? loadUserBlockRules(id.user.id, getUserPushConfig(id.user.id).useGlobalBlocks)
    : loadActiveBlockRules();
}

export function buildItemsQuery(
  input: Record<string, string | undefined>,
  rules: BlockRule[],
  includeBlocked: boolean,
  scope: QueryScope = { userId: null, publicMode: false },
) {
  const q = applyChannelQuery(input, getChannels());
  const where: string[] = [];
  const params: SqlValue[] = [];

  const status = q.status ?? "active";
  // 软删（items.deleted_at 非空）的条目从**所有正常视图**消失：列表、统计、导出、RSS、日报。
  // 这是软删的核心不变量 —— 少了它，被 retention 软删的「用户关闭」条目会继续出现在列表里，
  // 软删就变成「既没删也没隐藏」（审查 R3-P1-1）。
  // 唯一例外是 status=ignored（「已关闭」视图）：那是用户找回并「恢复」的唯一入口，
  // 软删的条目必须还能在这里看到、还能点恢复；否则「软删可恢复」只是一句空话。
  if (status !== "ignored") where.push("items.deleted_at IS NULL");
  // 个人状态的落点只看「有没有登录用户」，不看站点形态：
  // 有登录用户 → user_item_states（与 /api/me/* 的写入、与 applyUserStates 的展示完全一致）；
  // 没登录的自建站 → items 全局列；公开站游客 → 状态在 localStorage，服务端不参与过滤。
  const userScoped = scope.userId !== null;
  // 待复核/已关闭这类状态只对管理员开放：公开站访客与普通用户永远只看 active
  const adminStatusView = Boolean(scope.adminView) && status !== "active";
  if ((scope.publicMode || userScoped) && !adminStatusView) {
    where.push("status = 'active'");
    // ignored 等价于「我关掉了这条」，active 等价于「我没关」
    if (userScoped) {
      const scopeId = scope.userId as number;
      if (status === "ignored") {
        where.push(
          "EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.hidden = 1)",
        );
        params.push(scopeId);
      } else if (status === "active") {
        where.push(
          "NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.hidden = 1)",
        );
        params.push(scopeId);
      }
      // status=all：不做个人过滤
    }
    // 未登录访客：隐藏/收藏状态在浏览器 localStorage 里，服务端不参与过滤
  } else if (status === "active") {
    // 字面量与部分索引 idx_items_active_time / feedOuterWhere 的 includes("status = 'active'") 对齐；
    // 写成 "status = ?" 会让 selfhost 未登录访客匹配不到部分索引（v48 存量问题）。
    where.push("status = 'active'");
  } else if (status !== "all") {
    where.push("status = ?");
    params.push(status);
  }
  if (q.source) {
    where.push("source_id = ?");
    params.push(q.source);
  }
  // 正向分类用 `category = ?` / `category IN (...)`，不要写成 COALESCE(category, 'other')：
  // NULL 不等于 other，把 NULL 并进来会让「选了 other」多出一批未分类条目（旧行为里没有）。
  // 14 条出厂查询的 SQL 与参数必须与改动前逐字节一致。
  if (q.category) {
    const cats = q.category.split(",").map((s) => s.trim()).filter(Boolean);
    if (cats.length === 1) {
      where.push("category = ?");
      params.push(cats[0]!);
    } else if (cats.length > 1) {
      where.push(`category IN (${cats.map(() => "?").join(",")})`);
      params.push(...cats);
    }
  }
  // 公开演示站对未登录访客隐藏版权敏感分类（默认 pan/course）。
  // 这两个分类聚合的是第三方网盘分享链接，公开展示等于向公众提供侵权作品指引。
  // 只在公开站生效：自部署（SITE_MODE=selfhost）没有游客概念，全部分类可见。
  // 这样「一键切换」只需改 SITE_MODE，不用再单独设 GUEST_HIDDEN_CATEGORIES。
  const guestHidden = guestHiddenClause(scope);
  if (guestHidden) {
    where.push(guestHidden.clause);
    params.push(...guestHidden.params);
  }
  // 反向排除分类：真福利频道要把「网盘资源 / 网课教程」这类长期资料型内容挡在外面
  if (q.excludeCategory) {
    const cats = q.excludeCategory.split(",").map((s) => s.trim()).filter(Boolean);
    if (cats.length) {
      where.push(`COALESCE(category, 'other') NOT IN (${cats.map(() => "?").join(",")})`);
      params.push(...cats);
    }
  }
  if (q.kind) {
    const kinds = q.kind.split(",").map((s) => s.trim()).filter(Boolean);
    if (kinds.length === 1) {
      where.push("kind = ?");
      params.push(kinds[0]!);
    } else if (kinds.length > 1) {
      where.push(`kind IN (${kinds.map(() => "?").join(",")})`);
      params.push(...kinds);
    }
  }
  if (q.lang === "zh") where.push("is_zh(title) = 1");
  else if (q.lang === "en") where.push("is_zh(title) = 0");
  if (q.starred === "1") {
    if (userScoped) {
      where.push(
        "EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.starred = 1)",
      );
      params.push(scope.userId as number);
    } else if (scope.publicMode) {
      // 公开站游客没有服务端个人状态：不能退化成读 items.starred（那是站长的收藏）
      where.push("1 = 0");
    } else {
      where.push("starred = 1");
    }
  }
  if (q.unread === "1") {
    if (userScoped) {
      where.push(
        "NOT EXISTS (SELECT 1 FROM user_item_states uis WHERE uis.user_id = ? AND uis.item_id = items.id AND uis.read_at IS NOT NULL)",
      );
      params.push(scope.userId as number);
    } else if (!scope.publicMode) {
      where.push("read_at IS NULL");
    }
  }
  if (q.hasCodes === "1") where.push("codes != '[]' AND codes != ''");
  if (q.aiOnly === "1") where.push("ai_keep = 1");
  // 用 IS NOT 而不是 (IS NULL OR != 0)：OR 会让索引失效，5671 行要 27 秒
  if (q.hideRejected === "1") where.push("ai_keep IS NOT 0");
  // 综合评分下限：走 idx_items_status_score，和 sort=score 同一个索引方向
  if (q.minScore) {
    const n = Math.min(Math.max(Number(q.minScore), 0), 100);
    if (Number.isFinite(n) && n > 0) {
      where.push("score >= ?");
      params.push(n);
    }
  }
  if (q.search) {
    where.push("(title LIKE ? ESCAPE '\\' OR COALESCE(summary,'') LIKE ? ESCAPE '\\')");
    params.push(likePattern(q.search), likePattern(q.search));
  }
  // 标签筛选：tags 是 JSON 数组，用 json_each 精确匹配，不做 LIKE（避免 STEAM 命中 STEAM_KEY 之类）
  if (q.tag) {
    where.push("EXISTS (SELECT 1 FROM json_each(items.tags) WHERE json_each.value = ?)");
    params.push(q.tag);
  }
  if (q.since) {
    where.push("COALESCE(published_at, first_seen_at) >= ?");
    params.push(q.since);
  }
  // 「未过期」拆成两个独立条件，避免 (A OR B) 这种写法让索引整体失效：
  //  1) 保鲜期：源没给截止时间时按发布时间算，否则 28 天前的老帖会被当成现役福利
  //  2) 截止时间：源给了就按它判断
  if (q.unexpired === "1") {
    if (q.maxAgeDays !== "all") {
      const maxAgeDays = Math.min(Math.max(Number(q.maxAgeDays ?? 14), 1), 365);
      where.push("COALESCE(published_at, first_seen_at) >= ?");
      params.push(new Date(Date.now() - maxAgeDays * 86_400_000).toISOString());
    }
    const now = new Date();
    where.push("(expires_at IS NULL OR expires_at > ?)");
    params.push(now.toISOString());
  }
  // 获取方式：用 IN 精确匹配（走 idx_items_obtain），不要用 COALESCE 包住列
  if (q.obtain) {
    const modes = q.obtain.split(",").filter(Boolean);
    if (modes.length) {
      where.push(`obtain IN (${modes.map(() => "?").join(",")})`);
      params.push(...modes);
    }
  }
  // 排除领取门槛：默认不传时零开销；传入时综合 AI 标签与规则兜底做排除，兼容存量老数据与无 AI 部署
  if (q.excludeFriction) {
    const excluded = [...new Set(q.excludeFriction.split(",").map((s) => s.trim()).filter(isFrictionTag))];
    if (excluded.length) {
      where.push("has_any_friction(ai, title, summary, kind, category, ?) = 0");
      params.push(excluded.join(","));
    }
  }

  // 价格筛选：完全白嫖 / 最高能付多少（未知价格视为不匹配）
  if (q.freeOnly === "1") where.push("(is_free = 1 OR price = 0)");
  if (q.maxPrice) {
    const cap = Number(q.maxPrice);
    if (Number.isFinite(cap) && cap >= 0) {
      where.push("((is_free = 1 OR price = 0) OR (price IS NOT NULL AND price <= ?))");
      params.push(cap);
    }
  }

  // 关注词按「是不是他自己的」取：登录用户取个人词，开了登录的自建站游客取不到站长的词（复验第 4 条）。
  const subKeywords = subKeywordsFor({ userId: scope.userId, hideGlobalState: scopeHideGlobalState(scope) });
  if (q.subscribed === "1") {
    if (subKeywords.length) {
      const likes = subKeywords.map(() => "(title LIKE ? ESCAPE '\\' OR COALESCE(summary,'') LIKE ? ESCAPE '\\')").join(" OR ");
      where.push("(" + likes + ")");
      for (const k of subKeywords) params.push(likePattern(k), likePattern(k));
    } else {
      where.push("1 = 0");
    }
  }
  if (q.expiring === "1") {
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
    where.push("expires_at IS NOT NULL AND expires_at > ? AND expires_at <= ?");
    params.push(new Date().toISOString(), soon);
  }

  // 屏蔽词下推：keyword 规则走 SQL NOT LIKE，regex 规则精确排除 id
  if (!includeBlocked && rules.length) {
    const blockedWhere = blockRuleWhere(rules);
    where.push(...blockedWhere.where);
    params.push(...blockedWhere.params);
  }

  return { where, params, subKeywords };
}


/**
 * 外部检索会外呼第三方，按客户端做滑动窗口硬上限：
 * 登录用户 20 次/分钟，访客 8 次/分钟（访客只能按 IP 归并，反代下可能共用，宁可紧一点）。
 */
export const externalQuota = new Map<string, number[]>();
/** 测试用：暴露配额表本身，验证 2000 硬上限下的 fail-closed 与过期清理 */
export const externalQuotaForTests = externalQuota;
export let lastExternalQuotaSweepAt = 0;
export let externalQuotaSweepCount = 0;
/** 测试用：清空配额表并复位清理节流状态 */
export function resetExternalQuotaForTests(): void {
  externalQuota.clear();
  lastExternalQuotaSweepAt = 0;
  externalQuotaSweepCount = 0;
}
/** 测试用：过期清理全扫次数，用于验证不是每请求固定 O(2000) */
export function externalQuotaSweepsForTests(): number {
  return externalQuotaSweepCount;
}
export function takeExternalQuota(key: string, limit: number, windowMs = 60_000): number {
  const now = Date.now();
  const isNewKey = !externalQuota.has(key);
  const hits = (externalQuota.get(key) ?? []).filter((t) => now - t < windowMs);
  if (hits.length >= limit) {
    externalQuota.set(key, hits);
    return Math.max(1, Math.ceil((windowMs - (now - (hits[0] ?? now))) / 1000));
  }
  // 满表 + 新 key：先按窗口节流全扫过期条目（size 不会再超过 2000，不能等 size>2000）。
  // 清完仍满则 fail closed：绝不淘汰别的活跃 key，否则伪造 x-forwarded-for 的 churn
  // 会把活跃登录用户/访客的计数洗掉，配额被无限重置。
  if (isNewKey && externalQuota.size >= 2000) {
    if (now - lastExternalQuotaSweepAt >= windowMs) {
      lastExternalQuotaSweepAt = now;
      externalQuotaSweepCount += 1;
      for (const [k, ts] of externalQuota) {
        if (!ts.some((t) => now - t < windowMs)) externalQuota.delete(k);
      }
    }
    if (externalQuota.size >= 2000) return Math.ceil(windowMs / 1000);
  }
  // 已存在的 key（含 hits 全部过期）：原地更新，不增长 size，也不触发满表拒绝。
  hits.push(now);
  externalQuota.set(key, hits);
  return 0;
}

/* ---- 原 registerApi 内部闭包：跨模块共用，抽出到 shared ---- */

/** 解析偏好微调更新载荷：供 /api/self/preferences 与 /api/me/preferences 共用。 */
export function applyPreferencePatch(
  userId: number,
  body: { overrides?: unknown; resetManual?: unknown; resetAuto?: unknown; replaceAll?: unknown },
  allowDigestFallback: boolean,
): { ok: true; data: ReturnType<typeof serializePreferenceProfile> } | { ok: false; error: string } {
  if (body.resetAuto === true) {
    resetAutoLearning(userId);
    return { ok: true, data: serializePreferenceProfile(buildPreferenceProfile(userId, Date.now(), allowDigestFallback)) };
  }
  if (body.resetManual === true) {
    resetManualOverrides(userId);
    return { ok: true, data: serializePreferenceProfile(buildPreferenceProfile(userId, Date.now(), allowDigestFallback)) };
  }
  if (!body.overrides || typeof body.overrides !== "object" || Array.isArray(body.overrides)) {
    return { ok: false, error: "overrides 必填（分类到倍率的键值对象）或传 resetManual / resetAuto: true" };
  }
  const clean: Record<string, number | null> = {};
  for (const [k, v] of Object.entries(body.overrides as Record<string, unknown>)) {
    if (v === null) clean[k] = null;
    else if (typeof v === "number" && Number.isFinite(v)) clean[k] = v;
    else return { ok: false, error: `分类 ${k} 的倍率必须是有限数字或 null` };
  }
  try {
    saveManualOverrides(userId, clean, { replaceAll: body.replaceAll === true });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "保存偏好失败" };
  }
  return { ok: true, data: serializePreferenceProfile(buildPreferenceProfile(userId, Date.now(), allowDigestFallback)) };
}

/** 解析曝光上报载荷：兼容 itemIds / item_ids 与 kind / source；未知非空来源直接 400 拒绝。 */
export function parseExposureRequest(
  body: { itemIds?: unknown; item_ids?: unknown; source?: unknown; kind?: unknown },
  defaultSource: ExposureSource,
): { ok: true; itemIds: number[]; source: ExposureSource } | { ok: false; error: string } {
  const rawIds = body.itemIds ?? body.item_ids;
  if (!Array.isArray(rawIds) || !rawIds.length) {
    return { ok: false, error: "itemIds 必须是非空数字数组" };
  }
  if (rawIds.length > 200) {
    return { ok: false, error: "单次最多上报 200 条曝光" };
  }
  const itemIds = rawIds.filter((n): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0);
  if (!itemIds.length) {
    return { ok: false, error: "itemIds 中没有有效的正整数条目 ID" };
  }
  const rawSourceField = body.source !== undefined ? body.source : body.kind;
  if (rawSourceField !== undefined && rawSourceField !== null && typeof rawSourceField !== "string") {
    return { ok: false, error: "source/kind 必须是字符串" };
  }
  const rawKind = typeof rawSourceField === "string" ? rawSourceField.trim() : "";
  let source: ExposureSource = defaultSource;
  if (rawKind === "") source = defaultSource;
  else if (rawKind === "web") source = "web";
  else if (rawKind === "daily" || rawKind === "bot_daily") source = "bot_daily";
  else if (rawKind === "instant" || rawKind === "bot_instant") source = "bot_instant";
  else if (rawKind === "bot" || rawKind === "batch") source = "bot";
  else return { ok: false, error: `不支持的曝光来源：${rawKind}（可选 web / daily / instant / batch / bot）` };
  return { ok: true, itemIds, source };
}

/** 单个条目状态变化（恢复 active）后重判一次屏蔽命中，避免「过期时删了行 → 恢复后漏拦」。 */
export const resyncBlockedForItem = (itemId: number) => {
  const row = get<{ id: number; source_id: string; title: string; summary: string | null }>(
    "SELECT id, source_id, title, summary FROM items WHERE id = ?",
    itemId,
  );
  if (!row) return;
  try {
    syncBlockedForItems([row]);
  } catch (err) {
    console.error("[blocklist] 状态变更后重判失败:", err instanceof Error ? err.message : String(err));
  }
};

export function upsertUserState(
  userId: number,
  itemId: number,
  patch: { hidden?: boolean; starred?: boolean; liked?: boolean; read?: boolean; opened?: boolean },
): void {
  const now = new Date().toISOString();
  const cur = get<{
    hidden: number;
    starred: number;
    liked: number;
    read_at: string | null;
    opened_at: string | null;
    starred_at: string | null;
    liked_at: string | null;
    hidden_at: string | null;
    updated_at: string;
  }>(
    "SELECT hidden, starred, liked, read_at, opened_at, starred_at, liked_at, hidden_at, updated_at FROM user_item_states WHERE user_id = ? AND item_id = ?",
    userId,
    itemId,
  );
  const hidden = patch.hidden ?? (cur?.hidden === 1);
  const starred = patch.starred ?? (cur?.starred === 1);
  const liked = patch.liked !== undefined ? patch.liked : cur?.liked === 1;
  const readAt = patch.read === undefined ? (cur?.read_at ?? null) : patch.read ? now : null;
  // opened_at 仅在首次打开原文时记录，重复点击不覆盖；与手动标已读 (read_at) 完全解耦
  const openedAt = patch.opened === true ? (cur?.opened_at ?? now) : (cur?.opened_at ?? null);
  // 分字段行为时间戳：标已读不会刷新收藏/点赞/关闭的衰减时间；
  // v54 升级前老行 *_at 为 NULL 时继承原 updated_at，防止首次标已读把历史收藏时间刷成「刚刚」
  const starredAt =
    patch.starred === undefined
      ? (cur?.starred === 1 ? (cur.starred_at ?? cur.updated_at) : (cur?.starred_at ?? null))
      : patch.starred
        ? (cur?.starred === 1 ? (cur.starred_at ?? cur.updated_at) : now)
        : null;
  const likedAt =
    patch.liked === undefined
      ? (cur?.liked === 1 ? (cur.liked_at ?? cur.updated_at) : (cur?.liked_at ?? null))
      : patch.liked
        ? (cur?.liked === 1 ? (cur.liked_at ?? cur.updated_at) : now)
        : null;
  const hiddenAt =
    patch.hidden === undefined
      ? (cur?.hidden === 1 ? (cur.hidden_at ?? cur.updated_at) : (cur?.hidden_at ?? null))
      : patch.hidden
        ? (cur?.hidden === 1 ? (cur.hidden_at ?? cur.updated_at) : now)
        : null;
  run(
    "INSERT INTO user_item_states (user_id, item_id, hidden, starred, liked, read_at, opened_at, starred_at, liked_at, hidden_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
      "ON CONFLICT(user_id, item_id) DO UPDATE SET " +
      "hidden = excluded.hidden, starred = excluded.starred, liked = excluded.liked, " +
      "read_at = excluded.read_at, opened_at = excluded.opened_at, " +
      "starred_at = excluded.starred_at, liked_at = excluded.liked_at, hidden_at = excluded.hidden_at, " +
      "updated_at = excluded.updated_at",
    userId,
    itemId,
    hidden ? 1 : 0,
    starred ? 1 : 0,
    liked ? 1 : 0,
    readAt,
    openedAt,
    starredAt,
    likedAt,
    hiddenAt,
    now,
  );
}

export type { Context, Hono } from "hono";
export type { UpgradeWebSocket } from "hono/ws";
export { streamSSE } from "hono/streaming";
export { catalogWithStatus, deleteProvider, exportAllProviders, exportProvider, importProviders, installCatalogEntry, listProviderRows, saveProvider, searchExternal, testProvider } from "../external/index.ts";
export { resolveRoute } from "./manifest.ts";
export { all, get, run, tx, dbRevision, totalChanges, excludeWritesFromRevision, DEDUP_BUCKET_EXPR } from "../db.ts";
export type { SqlValue } from "../db.ts";
export { randomToken, timingSafeEqualStr } from "../crypto.ts";
export { authenticateBot, createBotToken, listBotTokens, resolveBotTargetUserId, revokeBotToken, rotateBotToken, updateBotTokenUser, listUserBotTokens, createUserBotToken, revokeUserBotToken, rotateUserBotToken } from "../bot-token.ts";
export type { BotTargetResolution } from "../bot-token.ts";
export { listBotItems } from "../bot-items.ts";
export { registerSecurity, registerPublicCache, limitUserAction, adminHostAllowed, clientAddress } from "../security.ts";
export { generateInitialPassword, hashPassword, validateLocalUsername, validatePassword } from "../password.ts";
export { reconcileSourceCategory, getSourceHints, getManualClassification } from "../source-settings.ts";
export { getClassificationSettings, readClassificationAudit, saveClassificationSettings } from "../classification-settings.ts";
export { buildPreferenceProfile, formatPersonalMultiplier, formatPersonalScore, MIN_EXPOSURE_ITEMS, MIN_TOTAL_ACTIVITY, PERSONALIZE_BOUNDS, recordUserExposure, reorderWithPreference, resetAutoLearning, resetManualOverrides, saveManualOverrides, scoreItemMultiplier, SELFHOST_USER_ID, serializePreferenceProfile } from "../personalize.ts";
export type { ExposureSource } from "../personalize.ts";
export { getChannels, getChannelsSnapshot, resetChannels, saveChannels } from "../channels.ts";
export { DEFAULT_CHANNELS } from "../../shared/channels.ts";
export { contentSignals } from "../enrich/evidence.ts";
export { enrichItem, resolveKind } from "../enrich/index.ts";
export { guessObtain } from "../enrich/obtain.ts";
export { applyChannelQuery } from "../../shared/channel-query.ts";
export { TitleDeduper } from "../enrich/dedup.ts";
export { aiEnabled, config, pushEnabled } from "../config.ts";
export { getCookieSettings, toPublicCookieStatus, updateCookieSettings } from "../cookie-store.ts";
export type { CookieSiteKey } from "../cookie-store.ts";
export { identityOf, loadUserStates, registerAuthRoutes, resolveIdentity, userByRssToken } from "../auth.ts";
export { PUSH_WS_PATH, broadcastNoticeToUser, registerPushWebSocket } from "../push-ws.ts";
export { createInviteCodes, deleteInviteCode, deleteUser, getAccessControl, getOnboarding, listInviteCodes, listUsers, saveAccessControl, saveOnboarding, revokeUserSessions, setUserDisabled, toggleInviteCode, countUsers, createLocalUser, isPasswordUsernameConflict, PASSWORD_USERNAME_CONFLICT, setUserPassword, usernameTaken } from "../access.ts";
export { detectTelegramChatIds, dispatchUserPush, flushUserBatches, getUserPushConfig, previewUserPush, CHANNEL_LOCKED_CODE, ChannelLockedError, ruleSetOf, saveUserPushConfigWithReceipt, userPushLogs, userPushStats, loadUserBlockRules, loadUserSubscriptions, resolveUserBotToken, sendTelegramToUser } from "../user-push.ts";
export { buildRssXml, rssEtag } from "../rss.ts";
export type { RssItem } from "../rss.ts";
export { checkForUpdate, getBuildInfo, getUpdateJob, hostUpdateCommand, runUpdate } from "../updater.ts";
export { isPublicSite, siteMode } from "../config.ts";
export { feedTokenAccepted, getSiteFeedToken, loginWallActive, loginWallReject, resetSiteFeedToken, siteFeedTokenSource } from "../login-wall.ts";
export { addCustomRssSource, BACKOFF_THRESHOLD_FAILS, BUILTIN_SOURCE_IDS, deleteCustomSource, effectiveIntervalSec, getAllSourceHealth, ingestItems, markSourceFailure, resetSourceBackoff, runSource, SOURCE_REGION_BY_ID } from "../collectors/index.ts";
export type { RunDrops } from "../collectors/index.ts";
export type { RawItem } from "../collectors/types.ts";
export { formatDigestText, lastDigests, runDaily, runWeekly } from "../digest.ts";
export { buildHotReport, sourceQuality } from "../hot.ts";
export { sendTelegram } from "../telegram.ts";
export { DEFAULT_SETTINGS, passesPushFilters, flushBatch, getPushSettings, isQuietNow, previewPush, pushStats, queueSize, recentPushLog, savePushSettings } from "../push.ts";
export type { PushSettings } from "../push.ts";
export { aiStats, backfillAi, feedbackStats, getAiSettings, publicAiSettings, saveAiSettings, testAiConnection, reclassifyStoredItems, classificationAuditState, runClassificationAudit, listAvailableModels, aiDedupClusterStats, runAiDedupBackfill } from "../ai-admin.ts";
export type { AiSettings, BackfillMode } from "../ai-admin.ts";
export { promptSyncConfigured, readSyncState, syncPromptsNow } from "../enrich/prompt-sync.ts";
export { getRetention, itemCounts, runCleanup, saveRetention } from "../retention.ts";
export type { RetentionSettings } from "../retention.ts";
export { compileRule, safeRegex, loadActiveBlockRules, matchBlockRules, PRESET_NOISE_PATTERNS } from "../enrich/blocklist.ts";
export type { BlockRule } from "../enrich/blocklist.ts";
export { blockRebuildInFlight, blockedItemCount, rebuildRegexBlocked, syncBlockedForItems } from "../enrich/blocked-store.ts";
export { CATEGORY_DESC, CATEGORY_GROUPS, CATEGORY_KEYS, CATEGORY_LABEL, KIND_LABEL, KIND_ORDER, OBTAIN_KEYS, OBTAIN_LABEL, isCategory, isContentKind } from "../../shared/taxonomy.ts";

/* ---- 管理端点规范别名（/api/admin/*）---- */

export type AdminAliasMethod = "get" | "post" | "put" | "patch" | "delete";

/**
 * 管理端点：同一个 handler 同时挂在历史路径与 /api/admin/* 规范别名上。
 * 规范路径 = "/api/admin" + 去掉 "/api" 的旧路径（如 /api/ai/reclassify → /api/admin/ai/reclassify）。
 * 两条路径走同一份鉴权（manifest 中历史路径与 /api/admin/* 都归 admin），旧路径兼容期保留；
 * 反代建议只放行 /api/admin/* 到 admin.*（见 docs/security.md）。
 */
export function adminAlias<P extends string>(app: Hono, method: AdminAliasMethod, legacyPath: P, handler: Handler<any, P, any>): void {
  const canonical = "/api/admin" + legacyPath.slice("/api".length);
  app[method](legacyPath, handler as never);
  app[method](canonical, handler as never);
}
