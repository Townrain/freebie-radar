import { config } from "./config.ts";
import { all, get, run, tx } from "./db.ts";
import { decryptSecret, encryptSecret, maskBotToken } from "./crypto.ts";
import { detectTelegramChatIds, isPermanentTelegramError, sendTelegramWith, type DetectedChat } from "./telegram.ts";
import {
  DEFAULT_SETTINGS,
  MAX_MESSAGE_CHARS,
  canEnterBatch,
  checkPushFilter,
  decide,
  getPushSettings,
  itemBlock,
  isQuietNow,
  matchPushRoute,
  parseAiMeta,
  passesPushFilters,
  planInstant,
  normalizeSettings,
  sourceLabel,
  splitBatchIntoSegments,
  type BatchSegmentItem,
  type ForcedSettingsKey,
  type PushRoute,
  type PushSettings,
} from "./push.ts";
import { isBlocked, type BlockRule } from "./enrich/blocklist.ts";
import { TitleDeduper, type DedupeEntry } from "./enrich/index.ts";
import type { FreshItem } from "./collectors/index.ts";
import { postWebhook as sendWebhook, validateWebhookUrl } from "./webhook.ts";
import { buildPreferenceProfile, reorderByPreference } from "./personalize.ts";
import { getAiSettings } from "./enrich/ai-settings.ts";
import { broadcastPersonalPush, invalidatePersonalPushUserCache, pushSocketConnectionCount, toPushItemPayload } from "./push-ws.ts";

/* ------------------------------------------------------------------ *
 * 个人推送配置
 * ------------------------------------------------------------------ */

export type UserPushConfig = {
  enabled: boolean;
  hasToken: boolean;
  botTokenMask: string;
  chatId: string;
  settings: PushSettings;
  /** 是否继承全站基础噪音屏蔽词（默认开，用户可关） */
  useGlobalBlocks: boolean;
  dailyEnabled: boolean;
  consecutiveFails: number;
  lastError: string | null;
  lastFlushAt: string | null;
  lastPushedAt: string | null;
};

type ConfigRow = {
  user_id: number;
  enabled: number;
  bot_token_enc: string | null;
  bot_token_mask: string | null;
  chat_id: string;
  settings: string;
  use_global_blocks: number;
  daily_enabled: number;
  consecutive_fails: number;
  last_error: string | null;
  last_flush_at: string | null;
  last_pushed_at: string | null;
  updated_at: string;
};

function parseSettings(raw: string | null): PushSettings {
  if (!raw) return { ...DEFAULT_SETTINGS };
  try {
    return normalizeSettings(JSON.parse(raw) as Partial<PushSettings>);
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function rowToConfig(row: ConfigRow | undefined): UserPushConfig {
  if (!row) {
    return {
      enabled: false,
      hasToken: false,
      botTokenMask: "",
      chatId: "",
      settings: { ...DEFAULT_SETTINGS },
      useGlobalBlocks: true,
      dailyEnabled: false,
      consecutiveFails: 0,
      lastError: null,
      lastFlushAt: null,
      lastPushedAt: null,
    };
  }
  return {
    enabled: row.enabled === 1,
    hasToken: Boolean(row.bot_token_enc),
    botTokenMask: row.bot_token_mask ?? "",
    chatId: row.chat_id ?? "",
    settings: parseSettings(row.settings),
    useGlobalBlocks: row.use_global_blocks === 1,
    dailyEnabled: row.daily_enabled === 1,
    consecutiveFails: row.consecutive_fails,
    lastError: row.last_error,
    lastFlushAt: row.last_flush_at,
    lastPushedAt: row.last_pushed_at,
  };
}

export function getUserPushConfig(userId: number): UserPushConfig {
  const row = get<ConfigRow>("SELECT * FROM user_push_configs WHERE user_id = ?", userId);
  return rowToConfig(row);
}

/** 解密个人 Bot Token；失败视为未配置（密钥换过），不把错误抛给调用方 */
export function resolveUserBotToken(userId: number): string | null {
  const row = get<{ bot_token_enc: string | null }>("SELECT bot_token_enc FROM user_push_configs WHERE user_id = ?", userId);
  if (!row?.bot_token_enc) return null;
  try {
    return decryptSecret(row.bot_token_enc);
  } catch {
    console.warn("[user-push] 用户", userId, "的 Bot Token 无法解密，已视为未配置");
    return null;
  }
}

export type UserPushPatch = Partial<PushSettings> & {
  enabled?: boolean;
  botToken?: string;
  clearToken?: boolean;
  chatId?: string;
  useGlobalBlocks?: boolean;
  dailyEnabled?: boolean;
  /** 仅本次请求有效（不落库）：用全站规则整份覆盖五项筛选口径；与通道无关，也不会改通道 */
  copyFromGlobal?: boolean;
};

/**
 * 「通道在开启状态下被直接切换」的拒绝文案：写清可执行的三步，而不是含糊的「请先关闭推送」。
 * App 侧遇到 `code: "channel_locked"` 时会替用户把前两步做掉（关 → 切 → 再开）。
 */
export const CHANNEL_LOCKED_MESSAGE = "请先关闭推送 → 切换通道 → 再开启推送（通道在开启状态下不能直接切换）";
export const CHANNEL_LOCKED_CODE = "channel_locked";

/** 单独一个类型，路由才能把它翻译成带 `code` 的 400，App 不用靠猜文案。 */
export class ChannelLockedError extends Error {
  constructor() {
    super(CHANNEL_LOCKED_MESSAGE);
    this.name = "ChannelLockedError";
  }
}

/** 个人推送里「被全站规则整份覆盖」的五项筛选口径。 */
export type PushRuleSet = Pick<PushSettings, "kinds" | "obtainModes" | "categories" | "instantScore" | "batchScore">;

/**
 * 拷贝全站规则时实际被覆盖的五项（回执用，取自**落库后**的 settings，不用请求里的 raw）。
 *
 * 不再判断「用户此前有没有自定义过」：显式带 `copyFromGlobal` 就是「用全站覆盖我的设置」
 * 的同意 —— 一个 `instantScore = 80` 的老用户点「复制全站规则」必须真的变成全站值，
 * 否则这个按钮对老用户等于假的。安全性来自「没有任何自动路径会带这个 flag」：
 * `src/web`、`app/lib`、采集/调度/日报路径零调用点（证据见 docs/push.md 与本仓 PR 说明），
 * 谁以后给自动路径加上它，就等于把「静默覆盖用户规则」带了回来。
 */
export function ruleSetOf(settings: PushSettings): PushRuleSet {
  return {
    kinds: settings.kinds,
    obtainModes: settings.obtainModes,
    categories: settings.categories,
    instantScore: settings.instantScore,
    batchScore: settings.batchScore,
  };
}

/**
 * 全站规则的筛选口径（`copyFromGlobal` 的取值来源）。
 * 个人设置里没有单一的 `minScore`：阈值就是 `instantScore` / `batchScore`，两项一起复制，
 * 之后仍走既有的「batchScore 不得高于 instantScore」夹紧。
 */
/** copyFromGlobal 整份采纳的五项口径：客户端提交同名值时也以全站为准。 */
const FORCED_FROM_GLOBAL: ForcedSettingsKey[] = ["kinds", "obtainModes", "categories", "instantScore", "batchScore"];

function withGlobalRules(cur: PushSettings): PushSettings {
  const global = getPushSettings();
  return {
    ...cur,
    kinds: global.kinds,
    obtainModes: global.obtainModes,
    categories: global.categories,
    instantScore: global.instantScore,
    batchScore: global.batchScore,
  };
}

/** 保存结果 + 「本次请求是否真的从全站复制了规则」的回执：只给 HTTP 路由用。 */
export type SaveUserPushResult = { config: UserPushConfig; adopted: boolean };

/** 内部调用方只要配置；需要回执（`adopted`）走 `saveUserPushConfigWithReceipt`。 */
export function saveUserPushConfig(userId: number, patch: UserPushPatch): UserPushConfig {
  return saveUserPushConfigWithReceipt(userId, patch).config;
}

export function saveUserPushConfigWithReceipt(userId: number, patch: UserPushPatch): SaveUserPushResult {
  const cur = getUserPushConfig(userId);
  const now = new Date().toISOString();
  // copyFromGlobal：显式请求即「同意用全站覆盖我的设置」，**与通道无关**。
  //
  // - 复制只改五项筛选口径，绝不改通道：通道只由 `deliverVia` 字段决定，而「复制全站规则」
  //   这个动作不带它（App 的按钮只发 `{copyFromGlobal:true}`）。
  // - 通道切换必须走「先 enabled=false 再改通道」两步（见下面的通道护栏），复制不掺和这件事。
  // - 不再要求「此前没自定义过」，否则老用户点复制拿到的是假按钮；安全性来自「没有任何
  //   自动路径会带这个 flag」（全仓零调用点，见 docs/push.md）。
  const adoptGlobal = patch.copyFromGlobal === true;
  // adoptGlobal 时这五项必须整份取自全站：客户端若同时提交了全量 settings，
  // `"x" in raw` 的老规则会让 raw 全胜，把「采纳全站规则」悄悄覆盖掉。
  const nextSettings = normalizeSettings(patch, adoptGlobal ? withGlobalRules(cur.settings) : cur.settings, adoptGlobal ? FORCED_FROM_GLOBAL : []);
  if (nextSettings.webhookUrl) validateWebhookUrl(nextSettings.webhookUrl);
  if (!/^\d{2}:\d{2}-\d{2}:\d{2}$/.test(nextSettings.quietHours) ||
      nextSettings.quietHours.split("-").some((part) => Number(part.slice(0, 2)) > 23 || Number(part.slice(3)) > 59)) {
    throw new Error("免打扰时段格式应为 HH:MM-HH:MM");
  }
  try { new Intl.DateTimeFormat("en", { timeZone: nextSettings.timezone }); } catch { throw new Error("时区无效"); }
  // 阈值联动与上限夹紧，防止用户填出「攒批阈值 > 即时阈值」这种自相矛盾
  const instantScore = clampNum(nextSettings.instantScore, 0, 100, cur.settings.instantScore);
  // 只提交即时门槛、没提交攒批门槛时（App 的滑块就是这种调用），按**出厂默认的比例**重算攒批门槛。
  //
  // 直接 `min(rawBatch, instantScore)` 会把攒批门槛永久夹低：默认 70/60 的配置拖到 50 变成 50/50，
  // 再拖回 80 也还是 80/50 —— 用户只是调即时提醒，攒批门槛却被永久改掉了。
  // 比例从 DEFAULT_SETTINGS 推导（60/70），默认值以后变了这里自动跟。
  const keepsBatch = adoptGlobal || patch.instantScore === undefined || patch.batchScore !== undefined;
  const rawBatchScore = keepsBatch
    ? nextSettings.batchScore
    : Math.round((instantScore * DEFAULT_SETTINGS.batchScore) / DEFAULT_SETTINGS.instantScore);
  const batchScore = Math.min(clampNum(rawBatchScore, 0, 100, cur.settings.batchScore), instantScore);
  nextSettings.instantScore = instantScore;
  nextSettings.batchScore = batchScore;
  nextSettings.maxPerHour = clampNum(nextSettings.maxPerHour, 1, config.userPushMaxPerHour, cur.settings.maxPerHour);
  nextSettings.maxPerInstant = clampNum(nextSettings.maxPerInstant, 1, config.userPushMaxPerInstant, cur.settings.maxPerInstant);
  nextSettings.batchIntervalMin = clampNum(nextSettings.batchIntervalMin, 0, 720, cur.settings.batchIntervalMin);
  nextSettings.maxPerBatch = clampNum(nextSettings.maxPerBatch, 1, 20, cur.settings.maxPerBatch);

  let enc = get<{ bot_token_enc: string | null }>("SELECT bot_token_enc FROM user_push_configs WHERE user_id = ?", userId)?.bot_token_enc ?? null;
  let mask = cur.botTokenMask;
  if (patch.clearToken) {
    enc = null;
    mask = "";
  } else if (typeof patch.botToken === "string" && patch.botToken.trim()) {
    const token = patch.botToken.trim();
    if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) throw new Error("Bot Token 格式不对（形如 123456789:AAxxxx）");
    enc = encryptSecret(token);
    mask = maskBotToken(token);
  }

  const enabled = typeof patch.enabled === "boolean" ? patch.enabled : cur.enabled;
  // 任何方向改通道都必须先关推送：开着推送静默换通道，会让用户「原来的通道突然不再投递」
  // （app → 其他还额外掉出全站广播，双向失联；其他 → app 则让 Telegram 悄悄停推）。
  // 复制全站规则不会走到这里 —— 复制请求不带 deliverVia，通道只由显式的通道切换改。
  if (nextSettings.deliverVia !== cur.settings.deliverVia && enabled) {
    throw new ChannelLockedError();
  }
  const chatId = typeof patch.chatId === "string" ? patch.chatId.trim().slice(0, 64) : cur.chatId;
  const useGlobalBlocks = typeof patch.useGlobalBlocks === "boolean" ? patch.useGlobalBlocks : cur.useGlobalBlocks;
  const dailyEnabled = typeof patch.dailyEnabled === "boolean" ? patch.dailyEnabled : cur.dailyEnabled;
  // app 通道没有必填凭据：投递目标就是该用户的在线长连接
  const ready = nextSettings.deliverVia === "app"
    ? true
    : nextSettings.deliverVia === "webhook"
      ? Boolean(nextSettings.webhookUrl)
      : Boolean(enc) && Boolean(chatId);
  // ready 对 app 恒为 true，走到这里的只有 telegram / webhook 两种缺凭据的情况
  if (enabled && !ready) throw new Error(nextSettings.deliverVia === "webhook" ? "请先保存 Webhook 地址再开启推送" : "请先保存 Bot Token 与 Chat ID 再开启推送");
  nextSettings.enabled = enabled;

  run(
    `INSERT INTO user_push_configs
       (user_id, enabled, bot_token_enc, bot_token_mask, chat_id, settings, use_global_blocks, daily_enabled,
        consecutive_fails, last_error, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, NULL, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       enabled = excluded.enabled,
       bot_token_enc = excluded.bot_token_enc,
       bot_token_mask = excluded.bot_token_mask,
       chat_id = excluded.chat_id,
       settings = excluded.settings,
       use_global_blocks = excluded.use_global_blocks,
       daily_enabled = excluded.daily_enabled,
       consecutive_fails = CASE WHEN excluded.bot_token_enc IS NOT NULL THEN 0 ELSE user_push_configs.consecutive_fails END,
       updated_at = excluded.updated_at`,
    userId,
    enabled && ready ? 1 : 0,
    enc,
    mask,
    chatId,
    JSON.stringify(nextSettings),
    useGlobalBlocks ? 1 : 0,
    dailyEnabled ? 1 : 0,
    now,
  );
  // 全局群推的广播对象按「是否有 enabled 个人配置」筛选，保存后立即失效缓存
  invalidatePersonalPushUserCache();
  return { config: getUserPushConfig(userId), adopted: adoptGlobal };
}

function clampNum(v: unknown, min: number, max: number, fallback: number): number {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(Math.max(Math.round(n), min), max);
}

/* ------------------------------------------------------------------ *
 * 个人屏蔽词 / 关注词
 * ------------------------------------------------------------------ */

export function loadUserBlockRules(userId: number, includeGlobal: boolean): BlockRule[] {
  const own = all<BlockRule>(
    "SELECT id, pattern, mode, scope, enabled, created_at FROM user_block_rules WHERE user_id = ? AND enabled = 1 ORDER BY id",
    userId,
  )
    .filter((r) => r.mode !== "regex")
    // 标记出处：个人规则**不能**走「全局关键词命中表」（那等于把个人偏好广播给所有人），
    // blockRuleWhere 只对 origin='site' 的规则换成 id NOT IN (…)
    .map((r) => ({ ...r, origin: "user" as const }));
  if (!includeGlobal) return own;
  // 站点全局规则显式标 origin='site'：它们才可以直接用持久化的命中集合
  const global = all<BlockRule>(
    "SELECT id, pattern, mode, scope, enabled, created_at FROM block_rules WHERE enabled = 1 ORDER BY id",
  );
  // 全局规则的 id 可能与个人规则撞号，加偏移避免正则缓存/去重键串台
  return [...global.map((r) => ({ ...r, id: r.id + 1_000_000, origin: "site" as const })), ...own];
}

export function loadUserSubscriptions(userId: number): string[] {
  return all<{ keyword: string }>("SELECT keyword FROM user_subscriptions WHERE user_id = ? ORDER BY keyword", userId).map(
    (r) => r.keyword,
  );
}

/* ------------------------------------------------------------------ *
 * 送达记录
 * ------------------------------------------------------------------ */

/**
 * 个人投递行的状态机：queued →（认领）sending → sent / failed，失败可退回 queued。
 * `sending` 是认领态：行被这个状态占住，别的进程不会再选中它；进程崩溃留下的 `sending`
 * 由 resetStaleDeliveryClaims 按租期复位。schema 里 status 只是 `TEXT NOT NULL`，没有 CHECK，不用改约束。
 */
type DeliveryStatus = "queued" | "sending" | "sent" | "failed";

/** 认领租期：一次 sendMessage 有 15 秒超时，5 分钟足够兜住崩溃，又不至于卡住太久。 */
const DELIVERY_CLAIM_TTL_MS = 5 * 60_000;

/** 认领者标识：写进 user_push_delivery_claims 便于排查是谁拿着。 */
const DELIVERY_CLAIM_OWNER = `pid-${process.pid}`;

function recordDelivery(userId: number, itemId: number, status: DeliveryStatus, titleKey: string | null, reason: string, routeName: string | null): boolean {
  const now = new Date().toISOString();
  const res = run(
    `INSERT INTO user_push_deliveries (user_id, item_id, title_key, status, reason, route_name, queued_at, sent_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, item_id) DO NOTHING`,
    userId,
    itemId,
    titleKey,
    status,
    reason,
    routeName,
    now,
    status === "sent" ? now : null,
  );
  return Number(res.changes) > 0;
}

function markSent(userId: number, itemIds: readonly number[]): void {
  if (!itemIds.length) return;
  const now = new Date().toISOString();
  const ph = itemIds.map(() => "?").join(",");
  run(
    `UPDATE user_push_deliveries SET status = 'sent', sent_at = ? WHERE user_id = ? AND item_id IN (${ph})`,
    now,
    userId,
    ...itemIds,
  );
  run("UPDATE user_push_configs SET last_pushed_at = ? WHERE user_id = ?", now, userId);
}

/**
 * 认领用的条件 UPDATE：只有 `status` 还是 queued 时才把它改成 sending，`changes === 1` 才算拿到。
 * 导出是为了让测试能直接在同一张表上跑两条连接验证原子性（同 push.ts 的 PUSH_CLAIM_SQL）。
 */
export const DELIVERY_CLAIM_SQL = "UPDATE user_push_deliveries SET status = 'sending' WHERE id = ? AND status = 'queued'";

/**
 * 认领一批待投递行。返回真正拿到手的 delivery id。
 *
 * 为什么不能「SELECT 出来就直接发」：SELECT status='queued' 之后、发送之前没有任何中间态，
 * 两个进程共库会各发一次；发送成功后、写 status='sent' 之前进程被杀，行还停在 queued，
 * 下一轮整批重发。所以这里做两件事：
 *   1. 回查当前状态：不是 queued（可能已经被上一轮/别的进程发完写成 sent、或正在 sending、或已 failed）就跳过；
 *   2. 条件 UPDATE `WHERE id = ? AND status = 'queued'`，只有 changes === 1 才算拿到——
 *      这是原子判定，另一个连接同时抢同一行时只会有一个拿到。
 * 状态更新与认领时间写在同一事务里，外部要么看到「queued 且无认领」，要么看到「sending + 认领记录」。
 */
function claimDeliveries(rows: readonly { id: number }[]): number[] {
  const claimed: number[] = [];
  const now = new Date().toISOString();
  for (const row of rows) {
    const current = get<{ status: string }>("SELECT status FROM user_push_deliveries WHERE id = ?", row.id);
    if (!current || current.status !== "queued") continue;
    const won = tx(() => {
      const res = run(DELIVERY_CLAIM_SQL, row.id);
      if (Number(res.changes) !== 1) return false;
      run(
        `INSERT INTO user_push_delivery_claims (delivery_id, claimed_at, claimed_by) VALUES (?, ?, ?)
         ON CONFLICT(delivery_id) DO UPDATE SET claimed_at = excluded.claimed_at, claimed_by = excluded.claimed_by`,
        row.id,
        now,
        DELIVERY_CLAIM_OWNER,
      );
      return true;
    });
    if (won) claimed.push(row.id);
  }
  return claimed;
}

/** 放掉认领记录（发送成功 / 失败 / 被过滤掉之后都要放，否则要等租期）。 */
function releaseDeliveryClaims(deliveryIds: readonly number[]): void {
  if (!deliveryIds.length) return;
  const ph = deliveryIds.map(() => "?").join(",");
  run(`DELETE FROM user_push_delivery_claims WHERE delivery_id IN (${ph})`, ...deliveryIds);
}

/** 把认领过的行收敛到 queued / failed（成功走 markSent，顺带更新 last_pushed_at）。 */
function settleDeliveries(deliveryIds: readonly number[], status: "queued" | "failed"): void {
  if (!deliveryIds.length) return;
  const ph = deliveryIds.map(() => "?").join(",");
  run(`UPDATE user_push_deliveries SET status = ? WHERE id IN (${ph})`, status, ...deliveryIds);
}

/**
 * 卡住的 `sending` 复位：进程在「发送成功」与「写 status='sent'」之间被杀，行会一直停在 sending。
 * 超过租期的复位成 queued（推送语义 at-least-once：宁可重发一次也不静默丢）；没有认领记录的
 * sending 行属于异常残留，一并复位。启动时与每轮冲刷前都调一次，两个进程共库时也能互相兜底。
 */
export function resetStaleDeliveryClaims(maxAgeMs = DELIVERY_CLAIM_TTL_MS): number {
  const staleBefore = new Date(Date.now() - maxAgeMs).toISOString();
  const res = run(
    `UPDATE user_push_deliveries SET status = 'queued'
      WHERE status = 'sending'
        AND (id IN (SELECT delivery_id FROM user_push_delivery_claims WHERE claimed_at < ?)
             OR id NOT IN (SELECT delivery_id FROM user_push_delivery_claims))`,
    staleBefore,
  );
  run("DELETE FROM user_push_delivery_claims WHERE claimed_at < ?", staleBefore);
  return Number(res.changes);
}

function sentLastHour(userId: number): number {
  return (
    get<{ n: number }>(
      `SELECT
         (SELECT COUNT(*) FROM user_push_deliveries WHERE user_id = ? AND status = 'sent' AND sent_at >= ?) +
         COALESCE((SELECT SUM(count) FROM user_push_logs WHERE user_id = ? AND kind = 'daily' AND ok = 1 AND created_at >= ?), 0) AS n`,
      userId,
      new Date(Date.now() - 3_600_000).toISOString(),
      userId,
      new Date(Date.now() - 3_600_000).toISOString(),
    )?.n ?? 0
  );
}

function recentUserSeeds(userId: number, includeQueued = true): DedupeEntry[] {
  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const rows = all<{ title: string; canonical_id: number | null; category: string | null; published_at: string | null }>(
    `SELECT i.title AS title, i.canonical_id AS canonical_id, i.category AS category,
            COALESCE(i.published_at, i.first_seen_at) AS published_at
       FROM user_push_deliveries d JOIN items i ON i.id = d.item_id
      WHERE d.user_id = ? AND d.queued_at >= ? ${includeQueued ? "" : "AND d.status = 'sent'"}`,
    userId,
    since,
  );
  return rows.map((r) => ({
    title: r.title,
    canonicalId: r.canonical_id ?? null,
    category: r.category ?? null,
    publishedAt: r.published_at ?? null,
  }));
}

/* ------------------------------------------------------------------ *
 * 启用中的用户
 * ------------------------------------------------------------------ */

type ActiveUser = { userId: number; settings: PushSettings; chatId: string; token: string; useGlobalBlocks: boolean; via: "telegram" | "webhook" | "app" };

function activeUsers(userId?: number): ActiveUser[] {
  const rows = all<ConfigRow>(
    "SELECT c.* FROM user_push_configs c JOIN users u ON u.id = c.user_id WHERE c.enabled = 1 AND u.disabled = 0" + (userId === undefined ? "" : " AND c.user_id = ?"),
    ...(userId === undefined ? [] : [userId]),
  );
  const out: ActiveUser[] = [];
  for (const row of rows) {
    const settings = parseSettings(row.settings);
    const via: ActiveUser["via"] = settings.deliverVia === "webhook" ? "webhook" : settings.deliverVia === "app" ? "app" : "telegram";
    if (via === "app") {
      // 削峰：App 关着就没有连接，投递也无处可去。跳过既省掉整轮派发，
      // 也避免 user_push_deliveries 里堆一批永远不会被读的 queued 行（还会挤占频控预算）。
      // 代价是「离线不补发」，见 docs/push.md 与 App 设置页文案。
      if (pushSocketConnectionCount(row.user_id) === 0) continue;
      out.push({ userId: row.user_id, settings, chatId: "", token: "", useGlobalBlocks: row.use_global_blocks === 1, via });
      continue;
    }
    if (via === "webhook") {
      if (!settings.webhookUrl) continue;
      out.push({ userId: row.user_id, settings, chatId: "", token: "", useGlobalBlocks: row.use_global_blocks === 1, via });
      continue;
    }
    if (!row.bot_token_enc || !row.chat_id) continue;
    const token = resolveUserBotToken(row.user_id);
    if (!token) continue;
    out.push({
      userId: row.user_id,
      settings,
      chatId: row.chat_id,
      token,
      useGlobalBlocks: row.use_global_blocks === 1,
      via,
    });
  }
  return out;
}

/** 采集侧用它决定「就算全局 Bot 没配，也要跑推送链路」 */
export function hasEnabledUserPush(): boolean {
  return (get<{ n: number }>("SELECT COUNT(*) AS n FROM user_push_configs WHERE enabled = 1")?.n ?? 0) > 0;
}

export function enabledUserPushCount(): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM user_push_configs WHERE enabled = 1")?.n ?? 0;
}

/* ------------------------------------------------------------------ *
 * 单用户订阅词匹配（路由与决策直接复用 push.ts 导出纯函数）
 * ------------------------------------------------------------------ */

function matchUserSubscriptions(item: { title: string; summary?: string | null }, keywords: string[]): string[] {
  if (!keywords.length) return [];
  const text = (item.title + " " + (item.summary ?? "")).toLowerCase();
  return keywords.filter((k) => text.includes(k.toLowerCase()));
}

/* ------------------------------------------------------------------ *
 * 发送
 * ------------------------------------------------------------------ */

/**
 * 通用 webhook 投递：POST JSON。
 * 之所以做这个而不是「QQ 官方 Bot 推送」——QQ 官方机器人只允许被动回复（同一条 msg_id 最多回 5 条），
 * 没有可用的主动推送通道；要推到 QQ 得靠 NapCat / Lagrange 这类 OneBot 实现，它们正好提供 HTTP 接口，
 * 所以 webhook 才是能真正落地的路子（顺带覆盖 Bark / 飞书 / 钉钉 / Slack / 自建）。
 */
async function postWebhook(settings: PushSettings, text: string): Promise<void> {
  await sendWebhook(settings.webhookUrl, text, settings.webhookSecret);
}
async function sendToUser(user: ActiveUser, text: string): Promise<void> {
  try {
    if (user.via === "app") {
      // app 通道不对外发：投递成功 = 该用户此刻在线，调用方 markSent 之后会统一
      // broadcastPersonalPush。这里只清失败计数，不把「没有外发通道」当成发送失败。
      run("UPDATE user_push_configs SET consecutive_fails = 0, last_error = NULL WHERE user_id = ?", user.userId);
      return;
    }
    if (user.via === "webhook") {
      await postWebhook(user.settings, text);
    } else {
      await sendTelegramWith({ botToken: user.token, chatId: user.chatId }, text);
    }
    run("UPDATE user_push_configs SET consecutive_fails = 0, last_error = NULL WHERE user_id = ?", user.userId);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    const fails = (get<{ n: number }>("SELECT consecutive_fails AS n FROM user_push_configs WHERE user_id = ?", user.userId)?.n ?? 0) + 1;
    // 连续 3 次失败（token 失效 / chat_id 填错 / 被拉黑）就自动停用，避免每轮都白跑
    const disable = fails >= 3;
    run(
      "UPDATE user_push_configs SET consecutive_fails = ?, last_error = ?, enabled = CASE WHEN ? THEN 0 ELSE enabled END WHERE user_id = ?",
      fails,
      msg.slice(0, 300),
      disable ? 1 : 0,
      user.userId,
    );
    if (disable) {
      invalidatePersonalPushUserCache();
      console.warn(`[user-push] 用户 ${user.userId} 连续 ${fails} 次发送失败，已自动停用个人推送`);
    }
    throw err;
  }
}

/**
 * 个人推送投递成功之后的 App 广播。
 *
 * 调用点都在 `markSent` 之后：广播失败只打日志，绝不能把已经发出去的个人推送
 * 标成失败（`broadcastPersonalPush` 自己也吞异常，这里是第二道保险）。
 */
function broadcastPersonalPushSafely(userId: number, item: FreshItem): void {
  try {
    broadcastPersonalPush(userId, toPushItemPayload(item));
  } catch (err) {
    console.warn("[user-push] App 长连接广播失败:", err instanceof Error ? err.message : err);
  }
}

function logUserPush(userId: number, kind: string, itemIds: number[], text: string, ok: boolean, error: string | null, reason: string | null): void {
  run(
    "INSERT INTO user_push_logs (user_id, kind, item_ids, text, count, ok, error, reason, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    userId,
    kind,
    JSON.stringify(itemIds),
    text.slice(0, 4000),
    itemIds.length,
    ok ? 1 : 0,
    error,
    reason,
    new Date().toISOString(),
  );
}

function userPrefix(route: PushRoute | null, s: PushSettings, fallback: string): string {
  if (route?.header) return route.header + " · ";
  if (s.customHeader) return s.customHeader + " · ";
  return fallback;
}

/* ------------------------------------------------------------------ *
 * 派发：新条目进来时按每个用户的规则分流
 * ------------------------------------------------------------------ */

export async function dispatchUserPush(sourceId: string, fresh: FreshItem[]): Promise<number> {
  if (!fresh.length) return 0;
  const users = activeUsers();
  if (!users.length) return 0;

  let totalSent = 0;
  const batchSize = 3;
  for (let i = 0; i < users.length; i += batchSize) {
    const slice = users.slice(i, i + batchSize);
    const results = await Promise.allSettled(slice.map((u) => withDeliveryLock(u.userId, () => dispatchForUser(u, sourceId, fresh))));
    for (const r of results) if (r.status === "fulfilled") totalSent += r.value;
  }
  return totalSent;
}

async function dispatchForUser(user: ActiveUser, sourceId: string, fresh: FreshItem[]): Promise<number> {
  const s = user.settings;
  if (!s.enabled) return 0;
  const rules = loadUserBlockRules(user.userId, user.useGlobalBlocks);
  const subKeywords = loadUserSubscriptions(user.userId);
  const hasRoutes = s.routes?.some((r) => r.enabled);
  const hidden = new Set(all<{ item_id: number }>("SELECT item_id FROM user_item_states WHERE user_id = ? AND hidden = 1", user.userId).map((r) => r.item_id));
  // 事件级快照：本事件里 N 条候选共用这一份 AI 设置，不再每条候选读一次库
  const aiSettings = getAiSettings();

  const candidates = fresh
    .filter((it) => !hidden.has(it.id))
    .filter((it) => !isBlocked({ ...it, sourceId }, rules))
    .filter((it) => passesPushFilters({ ...it, sourceId }, s, aiSettings));
  if (!candidates.length) return 0;

  const deduper = s.dedupeByTitle ? new TitleDeduper(candidates, recentUserSeeds(user.userId, true)) : null;
  const quiet = isQuietNow(s);

  const instant: { it: FreshItem; reason: string; subHits: string[]; route: PushRoute | null }[] = [];
  const batched: { it: FreshItem; reason: string; subHits: string[]; route: PushRoute | null }[] = [];

  for (const it of candidates) {
    if (deduper?.isDuplicate(it)) continue;
    const subHits = matchUserSubscriptions(it, subKeywords);
    const route = hasRoutes ? matchPushRoute(it, s.routes) : null;
    if (hasRoutes && !route) continue;
    const d = decide(it, s, subHits, route, aiSettings);
    if (d.push && !quiet) {
      instant.push({ it, reason: d.reason, subHits, route });
      deduper?.markSeen(it);
      continue;
    }
    if (quiet && s.quietAction === "drop") continue;
    if (s.batchIntervalMin > 0 && canEnterBatch(it, s, d, aiSettings)) {
      batched.push({ it, reason: d.reason || (route ? `[${route.name}] ` : "") + "达到攒批高分", subHits, route });
      deduper?.markSeen(it);
    }
  }

  // 入队：deliveries 的唯一键天然去重，同一用户同一条只会进一次
  for (const b of batched) {
    if (recordDelivery(user.userId, b.it.id, "queued", null, b.reason, b.route?.name ?? null)) {
      // 只记录，不发送
    }
  }

  if (!instant.length) return 0;

  const used = sentLastHour(user.userId);
  const plan = planInstant(instant.length, s, used);
  const picked = instant.slice(0, plan.send);
  const overflow = instant.slice(plan.send);
  if (s.batchIntervalMin > 0) {
    for (const o of overflow) {
      recordDelivery(user.userId, o.it.id, "queued", null, o.reason, o.route?.name ?? null);
    }
  }

  let sent = 0;
  for (const { it, reason, subHits, route } of picked) {
    if (!recordDelivery(user.userId, it.id, "queued", null, reason, route?.name ?? null)) continue;
    const text = [userPrefix(route, s, "⚡ 新动态 · ") + reason, "", ...itemBlock(sourceId, it, s, undefined, subHits)].join("\n");
    try {
      await sendToUser(user, text);
      markSent(user.userId, [it.id]);
      logUserPush(user.userId, "instant", [it.id], text, true, null, reason);
      broadcastPersonalPushSafely(user.userId, it);
      sent += 1;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isPermanentTelegramError(err)) {
        run("UPDATE user_push_deliveries SET status = 'failed' WHERE user_id = ? AND item_id = ?", user.userId, it.id);
      }
      logUserPush(user.userId, "instant", [it.id], text, false, msg, reason);
      break;
    }
  }
  if (sent) console.log(`[user-push] 用户 ${user.userId} 即时推送 ${sent} 条（来源 ${sourceLabel(sourceId)}）`);
  return sent;
}

/* ------------------------------------------------------------------ *
 * 攒批冲刷
 * ------------------------------------------------------------------ */

export async function flushUserBatches(force = false, userId?: number): Promise<number> {
  // 每轮先兜一次崩溃残留：两个进程共库时，A 崩了留下的 sending 要能被 B 捞回来
  try {
    const revived = resetStaleDeliveryClaims();
    if (revived) console.log(`[user-push] ${revived} 条卡住的 sending 投递已复位成 queued`);
  } catch (err) {
    console.error("[user-push] 复位 sending 投递失败:", err instanceof Error ? err.message : err);
  }
  const users = activeUsers(userId);
  if (!users.length) return 0;
  let total = 0;
  for (const user of users) {
    try {
      total += await flushUserLocked(user, force);
    } catch (err) {
      console.error("[user-push] 冲刷失败:", err instanceof Error ? err.message : err);
    }
  }
  return total;
}

const deliveries = new Map<number, Promise<void>>();
async function withDeliveryLock<T>(userId: number, operation: () => Promise<T>): Promise<T> {
  const previous = deliveries.get(userId) ?? Promise.resolve();
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const current = previous.then(() => barrier);
  deliveries.set(userId, current);
  await previous;
  try { return await operation(); }
  finally { release(); if (deliveries.get(userId) === current) deliveries.delete(userId); }
}
async function flushUserLocked(user: ActiveUser, force: boolean): Promise<number> {
  return withDeliveryLock(user.userId, () => flushOneUser(user, force));
}

async function flushOneUser(user: ActiveUser, force: boolean): Promise<number> {
  const s = user.settings;
  if (!s.enabled) return 0;
  if (!force && isQuietNow(s)) return 0;
  if (!force) {
    if (!s.batchIntervalMin) return 0;
    const last = get<{ last_flush_at: string | null }>("SELECT last_flush_at FROM user_push_configs WHERE user_id = ?", user.userId)?.last_flush_at;
    if (last && Date.now() - Date.parse(last) < s.batchIntervalMin * 60_000) return 0;
  }

  const budget = Math.max(0, s.maxPerHour - sentLastHour(user.userId));
  if (!budget) return 0;

  const rows = all<{ id: number; item_id: number; reason: string | null; route_name: string | null }>(
    "SELECT id, item_id, reason, route_name FROM user_push_deliveries WHERE user_id = ? AND status = 'queued' ORDER BY queued_at ASC LIMIT ?",
    user.userId,
    Math.min(s.maxPerBatch, budget),
  );
  if (!rows.length) return 0;

  // 认领：只有拿到 changes === 1 的行才归本次发送。抢不到的行可能正被别的进程发送、
  // 或者上一轮已经发完写成 sent（回查时已跳过）——它们保持原样，这里一律不碰。
  const claimedIds = claimDeliveries(rows);
  if (!claimedIds.length) return 0;
  const claimedSet = new Set(claimedIds);
  const mine = rows.filter((row) => claimedSet.has(row.id));
  try {
    return await deliverClaimedUserBatch(user, s, mine);
  } finally {
    // 兜底：任何没走到 sent/failed 的认领都要放掉，否则要等一个租期
    releaseDeliveryClaims(claimedIds);
  }
}

/** 认领之后的部分：二次回查 → 渲染 → 发送 → 收敛状态。认领由调用方 finally 负责释放。 */
async function deliverClaimedUserBatch(
  user: ActiveUser,
  s: PushSettings,
  rows: readonly { id: number; item_id: number; reason: string | null; route_name: string | null }[],
): Promise<number> {
  if (!rows.length) return 0;

  const ids = rows.map((r) => r.item_id);
  const ph = ids.map(() => "?").join(",");
  const dbRows = all<{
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
    status: string;
    ai: string | null;
    canonical_id: number | null;
  }>(
    `SELECT id, source_id, title, summary, url, category, kind, score, codes, price, is_free, obtain,
            expires_at, published_at, status, ai, canonical_id
       FROM items WHERE id IN (${ph})`,
    ...ids,
  );
  const byId = new Map(dbRows.map((r) => [r.id, r]));
  const hidden = new Set(all<{ item_id: number }>(
    `SELECT item_id FROM user_item_states WHERE user_id = ? AND hidden = 1 AND item_id IN (${ph})`, user.userId, ...ids,
  ).map((r) => r.item_id));

  const rules = loadUserBlockRules(user.userId, user.useGlobalBlocks);
  // 事件级快照：整批待发条目共用，避免每条各读一次 AI 设置
  const aiSettings = getAiSettings();
  const subKeywords = loadUserSubscriptions(user.userId);
  const hasRoutes = s.routes?.some((r) => r.enabled);

  // 二次回查：队列等待期间被关闭 / 加了屏蔽词 / AI 改判的，一律不发
  // deliveryId 一定要带上：后面收敛状态、判断「哪些被过滤掉」靠的是投递行 id，不是 item id
  const picked: { deliveryId: number; row: (typeof dbRows)[number]; item: FreshItem; subHits: string[]; route: PushRoute | null; reason: string }[] = [];
  for (const q of rows) {
    const r = byId.get(q.item_id);
    if (!r || r.status !== "active" || hidden.has(r.id)) continue;
    if (isBlocked(r, rules)) continue;
    let codes: string[] = [];
    try {
      codes = JSON.parse(r.codes ?? "[]") as string[];
    } catch {
      codes = [];
    }
    const ai = parseAiMeta(r.ai);
    const item: FreshItem = {
      id: r.id,
      title: r.title,
      url: r.url,
      score: r.score,
      codes,
      expiresAt: r.expires_at,
      publishedAt: r.published_at,
      price: r.price,
      isFree: r.is_free === 1,
      aiKeep: ai.aiKeep,
      aiReason: ai.aiReason,
      kind: r.kind,
      category: r.category,
      obtain: r.obtain,
      summary: r.summary,
      canonicalId: r.canonical_id,
    };
    if (!passesPushFilters({ ...item, sourceId: r.source_id }, s, aiSettings)) continue;
    const subHits = matchUserSubscriptions(item, subKeywords);
    const route = hasRoutes ? matchPushRoute(item, s.routes) : null;
    if (hasRoutes && !route) continue;
    picked.push({ deliveryId: q.id, row: r, item, subHits, route, reason: q.reason ?? "攒批汇总" });
  }
  const pickedIds = new Set(picked.map((p) => p.deliveryId));
  const filteredOut = rows.filter((q) => !pickedIds.has(q.id)).map((q) => q.id);
  // 被二次回查挡掉的直接标 failed：留在队列里只会每轮重查一遍，永远不会发出去
  if (filteredOut.length) settleDeliveries(filteredOut, "failed");
  if (!picked.length) return 0;

  const header = picked[0]!.route?.header ?? s.customHeader ?? "📦 资源雷达 · 攒批汇总";
  const batchTitle = `${header}（${picked.length} 条）`;
  const rendered: BatchSegmentItem[] = picked.map((p, i) => ({
    id: p.deliveryId,
    text: itemBlock(p.row.source_id, p.item, s, i + 1, p.subHits).join("\n"),
  }));
  // 与全站 push.ts 共用切段逻辑：仅一段时与旧文本逐字节一致；超 4000 字按条目边界拆段，避免撞 Telegram 400
  const segments = splitBatchIntoSegments(batchTitle, rendered, MAX_MESSAGE_CHARS);
  const pickedByDeliveryId = new Map(picked.map((p) => [p.deliveryId, p]));

  let sentCount = 0;
  let failedSegment = false;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    const segPicked = segment.itemIds.map((id) => pickedByDeliveryId.get(id)!);
    const segItemIds = segPicked.map((p) => p.item.id);
    const segDeliveryIds = segPicked.map((p) => p.deliveryId);
    try {
      await sendToUser(user, segment.text);
      markSent(user.userId, segItemIds);
      logUserPush(user.userId, "batch", segItemIds, segment.text, true, null, null);
      for (const p of segPicked) broadcastPersonalPushSafely(user.userId, p.item);
      sentCount += segPicked.length;
    } catch (err) {
      failedSegment = true;
      const msg = err instanceof Error ? err.message : String(err);
      logUserPush(user.userId, "batch", segItemIds, segment.text, false, msg, null);
      const permanent = isPermanentTelegramError(err);
      const settleAs = permanent ? "failed" : "queued";
      settleDeliveries(segDeliveryIds, settleAs);
      // 后续段不再尝试：sendToUser 每次失败都会给 consecutive_fails 加 1，一轮只能计一次失败；
      // 未发送的段留在 sending 会等满认领租期，这里显式收敛回 queued（永久失败则 failed）。
      const restDeliveryIds = segments
        .slice(i + 1)
        .flatMap((seg) => seg.itemIds.map((id) => pickedByDeliveryId.get(id)!.deliveryId));
      settleDeliveries(restDeliveryIds, settleAs);
      if (permanent) console.warn(`[user-push] 用户 ${user.userId} 命中永久失败（4xx，不再重试）: ${msg}`);
      break;
    }
  }
  if (sentCount > 0) {
    // 有失败段时不更新 last_flush_at：失败段下一轮立刻重试，而不是再等一个 batchIntervalMin
    if (!failedSegment) {
      run("UPDATE user_push_configs SET last_flush_at = ? WHERE user_id = ?", new Date().toISOString(), user.userId);
    }
    console.log(`[user-push] 用户 ${user.userId} 攒批推送 ${sentCount} 条${segments.length > 1 ? `（分 ${segments.length} 段）` : ""}`);
  }
  return sentCount;
}

/* ------------------------------------------------------------------ *
 * 个人日报
 * ------------------------------------------------------------------ */

export async function pushUserDaily(): Promise<number> {
  const rows = all<ConfigRow>("SELECT c.* FROM user_push_configs c JOIN users u ON u.id = c.user_id WHERE c.enabled = 1 AND c.daily_enabled = 1 AND u.disabled = 0");
  let sent = 0;
  for (const row of rows) {
    const settings = parseSettings(row.settings);
    const via: "telegram" | "webhook" = settings.deliverVia === "webhook" ? "webhook" : "telegram";
    const token = via === "webhook" ? "" : (resolveUserBotToken(row.user_id) ?? "");
    if (via === "webhook" ? !settings.webhookUrl : !token || !row.chat_id) continue;
    const user: ActiveUser = {
      userId: row.user_id,
      settings,
      chatId: row.chat_id,
      token,
      useGlobalBlocks: row.use_global_blocks === 1,
      via,
    };
    try {
      const n = await withDeliveryLock(user.userId, () => sendDailyDigest(user));
      sent += n;
    } catch (err) {
      console.error("[user-push] 个人日报失败:", err instanceof Error ? err.message : err);
    }
  }
  return sent;
}

/** 个人日报候选行：SQL 只按分数召回，偏好重排与个人过滤都发生在这一层。 */
export type DailyDigestRow = {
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
  ai: string | null;
  canonical_id: number | null;
};

/**
 * 个人日报选条：先走原有的隐藏 / 屏蔽 / 推送过滤得到真正合规的候选集，
 * 再对合规候选按个人偏好与贪心多样性重排并按上限截取。
 * 必须「先过滤、后重排」：否则已关闭/被屏蔽/不合规条目会在贪心多样性打散阶段提前耗尽
 * 同分类/同来源配额并误触发 3 类打散阈值，污染真正可见条目的排序。
 */
export function selectDailyDigestItems(
  user: Pick<ActiveUser, "userId" | "settings" | "useGlobalBlocks">,
  rows: readonly DailyDigestRow[],
  budget: number,
): { row: DailyDigestRow; item: FreshItem; subHits: string[] }[] {
  const limit = Math.min(12, budget);
  if (limit <= 0) return [];
  const s = user.settings;
  const rules = loadUserBlockRules(user.userId, user.useGlobalBlocks);
  const subKeywords = loadUserSubscriptions(user.userId);
  const hidden = new Set(all<{ item_id: number }>("SELECT item_id FROM user_item_states WHERE user_id = ? AND hidden = 1", user.userId).map((r) => r.item_id));
  // 事件级快照：一次日报选条目只读一次 AI 设置
  const aiSettings = getAiSettings();
  const eligible: { row: DailyDigestRow; item: FreshItem; subHits: string[] }[] = [];
  for (const r of rows) {
    if (hidden.has(r.id)) continue;
    if (isBlocked(r, rules)) continue;
    let codes: string[] = [];
    try {
      codes = JSON.parse(r.codes ?? "[]") as string[];
    } catch {
      codes = [];
    }
    const ai = parseAiMeta(r.ai);
    const item: FreshItem = {
      id: r.id,
      title: r.title,
      url: r.url,
      score: r.score,
      codes,
      expiresAt: r.expires_at,
      publishedAt: r.published_at,
      price: r.price,
      isFree: r.is_free === 1,
      aiKeep: ai.aiKeep,
      aiReason: ai.aiReason,
      kind: r.kind,
      category: r.category,
      obtain: r.obtain,
      summary: r.summary,
      canonicalId: r.canonical_id,
    };
    if (!passesPushFilters({ ...item, sourceId: r.source_id }, s, aiSettings)) continue;
    eligible.push({ row: r, item, subHits: matchUserSubscriptions(item, subKeywords) });
  }
  if (!eligible.length) return [];
  const profile = buildPreferenceProfile(user.userId, Date.now(), config.siteMode === "selfhost");
  return reorderByPreference(eligible, profile, (entry) => entry.row).slice(0, limit);
}

async function sendDailyDigest(user: ActiveUser): Promise<number> {
  const s = user.settings;
  const budget = Math.max(0, s.maxPerHour - sentLastHour(user.userId));
  if (!s.enabled || !budget) return 0;
  const since = new Date(Date.now() - 24 * 3_600_000).toISOString();
  const rows = all<DailyDigestRow>(
    `SELECT id, source_id, title, summary, url, category, kind, score, codes, price, is_free, obtain,
            expires_at, published_at, ai, canonical_id
       FROM items
      WHERE status = 'active' AND COALESCE(published_at, first_seen_at) >= ?
      ORDER BY score DESC LIMIT 120`,
    since,
  );
  const items = selectDailyDigestItems(user, rows, budget);
  if (!items.length) return 0;
  const lines = [`📰 资源雷达 · 个人日报（${new Date().toISOString().slice(0, 10)}，${items.length} 条）`];
  items.forEach((p, i) => {
    lines.push("");
    lines.push(...itemBlock(p.row.source_id, p.item, s, i + 1, p.subHits));
  });
  const text = lines.join("\n");
  try {
    await sendToUser(user, text);
    logUserPush(user.userId, "daily", items.map((p) => p.item.id), text, true, null, null);
    return 1;
  } catch (err) {
    logUserPush(user.userId, "daily", items.map((p) => p.item.id), text, false, err instanceof Error ? err.message : String(err), null);
    return 0;
  }
}

/* ------------------------------------------------------------------ *
 * 调度与查询
 * ------------------------------------------------------------------ */

let userFlushTimer: NodeJS.Timeout | null = null;
let userSchedulerStarted = false;

export function startUserPushScheduler(): void {
  userSchedulerStarted = true;
  // 启动先复位上一次进程崩溃留下的 sending 行，否则它们会一直卡着直到下一次冲刷顺带处理
  try {
    const revived = resetStaleDeliveryClaims();
    if (revived) console.log(`[user-push] ${revived} 条卡住的 sending 投递已复位成 queued`);
  } catch (err) {
    console.error("[user-push] 复位 sending 投递失败:", err instanceof Error ? err.message : err);
  }
  scheduleUserFlush();
}

function scheduleUserFlush(): void {
  if (userFlushTimer) return;
  // 个人攒批周期各不相同，统一用 1 分钟粒度轮询，按各自 batchIntervalMin 判断是否该发
  userFlushTimer = setInterval(() => {
    void tickUserFlush();
  }, 60_000);
  userFlushTimer.unref?.();
}

let lastUserFlushAt = 0;

async function tickUserFlush(): Promise<void> {
  if (!userSchedulerStarted) return;
  // 至少隔 5 分钟才真正跑一轮，避免 1 分钟粒度把出口打满
  if (Date.now() - lastUserFlushAt < 5 * 60_000) return;
  lastUserFlushAt = Date.now();
  try {
    await flushUserBatches(false);
  } catch (err) {
    console.error("[user-push] 定时冲刷失败:", err instanceof Error ? err.message : err);
  }
}

export function userPushStats(userId: number): {
  queued: number;
  sentLast24h: number;
  sentLastHour: number;
  totalSent: number;
  failures: number;
  lastError: string | null;
  // 与全局 /api/push 的 stats 字段对齐，让同一套推送面板能直接复用
  pushedLastHour: number;
  pushedLast24h: number;
  totalPushed: number;
  lastHourLogs: number;
} {
  const cfg = getUserPushConfig(userId);
  const queued =
    get<{ n: number }>("SELECT COUNT(*) AS n FROM user_push_deliveries WHERE user_id = ? AND status = 'queued'", userId)?.n ?? 0;
  const sent24 =
    get<{ n: number }>(
      "SELECT COUNT(*) AS n FROM user_push_deliveries WHERE user_id = ? AND status = 'sent' AND sent_at >= ?",
      userId,
      new Date(Date.now() - 86_400_000).toISOString(),
    )?.n ?? 0;
  const daily24 = get<{ n: number }>("SELECT COALESCE(SUM(count),0) AS n FROM user_push_logs WHERE user_id = ? AND kind = 'daily' AND ok = 1 AND created_at >= ?", userId, new Date(Date.now() - 86_400_000).toISOString())?.n ?? 0;
  const sentHour = sentLastHour(userId);
  const total =
    get<{ n: number }>("SELECT COUNT(*) AS n FROM user_push_deliveries WHERE user_id = ? AND status = 'sent'", userId)?.n ?? 0;
  const dailyTotal = get<{ n: number }>("SELECT COALESCE(SUM(count),0) AS n FROM user_push_logs WHERE user_id = ? AND kind = 'daily' AND ok = 1", userId)?.n ?? 0;
  return {
    queued,
    sentLast24h: sent24 + daily24,
    sentLastHour: sentHour,
    totalSent: total + dailyTotal,
    failures:
      get<{ n: number }>("SELECT COUNT(*) AS n FROM user_push_logs WHERE user_id = ? AND ok = 0", userId)?.n ?? 0,
    lastError: cfg.lastError,
    pushedLastHour: sentHour,
    pushedLast24h: sent24 + daily24,
    totalPushed: total + dailyTotal,
    lastHourLogs:
      get<{ n: number }>("SELECT COUNT(*) AS n FROM user_push_logs WHERE user_id = ? AND created_at >= ?", userId, new Date(Date.now() - 3_600_000).toISOString())?.n ?? 0,
  };
}

export function userPushLogs(userId: number, limit = 30): Array<{
  id: number;
  kind: string;
  item_ids: string;
  text: string;
  count: number;
  ok: number;
  error: string | null;
  reason: string | null;
  created_at: string;
}> {
  return all(
    "SELECT id, kind, item_ids, text, count, ok, error, reason, created_at FROM user_push_logs WHERE user_id = ? ORDER BY id DESC LIMIT ?",
    userId,
    Math.min(Math.max(limit, 1), 100),
  );
}

/** 试算：用个人规则扫最近 180 条，返回会被推/被拦的原因分布 */
export function previewUserPush(userId: number, limit = 6): {
  instant: string[];
  batch: string[];
  scanned: number;
  matched: number;
  rejectedBy: Record<string, number>;
  queued: number;
  instantTotal: number;
  sendableInstant: number;
  batchTotal: number;
  deferred: number;
  usedThisHour: number;
  caps: { maxPerInstant: number; maxPerHour: number; maxPerBatch: number; batchIntervalMin: number; budget: number };
} {
  const cfg = getUserPushConfig(userId);
  const s = cfg.settings;
  const rules = loadUserBlockRules(userId, cfg.useGlobalBlocks);
  const subKeywords = loadUserSubscriptions(userId);
  const rows = all<{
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
    ai: string | null;
    canonical_id: number | null;
  }>(
    `SELECT id, source_id, title, summary, url, category, kind, score, codes, price, is_free, obtain,
            expires_at, published_at, first_seen_at, ai, canonical_id
       FROM items WHERE status = 'active' AND NOT EXISTS (
         SELECT 1 FROM user_push_deliveries d WHERE d.user_id = ? AND d.item_id = items.id AND d.status = 'sent'
       ) ORDER BY COALESCE(published_at, first_seen_at) DESC LIMIT 180`,
    userId,
  );
  const rejectedBy: Record<string, number> = {
    hidden: 0,
    blocked: 0,
    duplicate: 0,
    stale: 0,
    source: 0,
    lang: 0,
    kind: 0,
    category: 0,
    price: 0,
    ai: 0,
    obtain: 0,
    route: 0,
    lowScore: 0,
  };
  const instant: string[] = [];
  const batch: string[] = [];
  let matched = 0;
  const hasRoutes = s.routes?.some((r) => r.enabled);
  const hidden = new Set(all<{ item_id: number }>("SELECT item_id FROM user_item_states WHERE user_id = ? AND hidden = 1", userId).map((r) => r.item_id));
  // 事件级快照：试算预览扫一整批条目，AI 设置只读一次
  const aiSettings = getAiSettings();
  const previewEntries: DedupeEntry[] = rows.map((r) => ({
    title: r.title,
    canonicalId: r.canonical_id ?? null,
    category: r.category ?? null,
    publishedAt: r.published_at ?? r.first_seen_at,
  }));
  const deduper = s.dedupeByTitle ? new TitleDeduper(previewEntries, recentUserSeeds(userId, true)) : null;

  for (let i = 0; i < rows.length; i += 1) {
    const r = rows[i]!;
    const previewEntry = previewEntries[i]!;
    if (hidden.has(r.id)) { rejectedBy.hidden = (rejectedBy.hidden ?? 0) + 1; continue; }
    if (isBlocked(r, rules)) {
      rejectedBy.blocked = (rejectedBy.blocked ?? 0) + 1;
      continue;
    }
    let codes: string[] = [];
    try {
      codes = JSON.parse(r.codes ?? "[]") as string[];
    } catch {
      codes = [];
    }
    const ai = parseAiMeta(r.ai);
    const item: FreshItem = {
      id: r.id,
      title: r.title,
      url: r.url,
      score: r.score,
      codes,
      expiresAt: r.expires_at,
      publishedAt: r.published_at,
      price: r.price,
      isFree: r.is_free === 1,
      aiKeep: ai.aiKeep,
      aiReason: ai.aiReason,
      kind: r.kind,
      category: r.category,
      obtain: r.obtain,
      summary: r.summary,
      canonicalId: r.canonical_id,
    };
    const reason = checkPushFilter({ ...item, sourceId: r.source_id }, s, aiSettings);
    if (reason) {
      rejectedBy[reason] = (rejectedBy[reason] ?? 0) + 1;
      continue;
    }
    if (deduper?.isDuplicate(previewEntry)) {
      rejectedBy.duplicate = (rejectedBy.duplicate ?? 0) + 1;
      continue;
    }
    matched += 1;
    const subHits = matchUserSubscriptions(item, subKeywords);
    const route = hasRoutes ? matchPushRoute(item, s.routes) : null;
    if (hasRoutes && !route) { rejectedBy.route = (rejectedBy.route ?? 0) + 1; continue; }
    const d = decide(item, s, subHits, route, aiSettings);
    const batchable = s.batchIntervalMin > 0 && canEnterBatch(item, s, d, aiSettings);
    if (!d.push && !batchable) {
      rejectedBy.lowScore = (rejectedBy.lowScore ?? 0) + 1;
      continue;
    }
    deduper?.markSeen(previewEntry);
    const line = `[${sourceLabel(r.source_id)}] ${r.title.slice(0, 60)} · ${Math.round(r.score)} 分`;
    if (d.push) instant.push(line);
    else batch.push(line);
  }
  const used = sentLastHour(userId);
  const plan = planInstant(instant.length, s, used);
  const quiet = isQuietNow(s);
  const sendable = quiet ? 0 : plan.send;
  const overflow = instant.slice(sendable);
  const batched = s.batchIntervalMin > 0 && !(quiet && s.quietAction === "drop") ? [...batch, ...overflow] : [];
  return {
    instant: instant.slice(0, sendable).slice(0, limit),
    batch: batched.slice(0, limit),
    scanned: rows.length,
    matched,
    rejectedBy,
    queued: userPushStats(userId).queued,
    instantTotal: instant.length,
    sendableInstant: sendable,
    batchTotal: batched.length,
    deferred: overflow.length,
    usedThisHour: used,
    caps: { maxPerInstant: s.maxPerInstant, maxPerHour: s.maxPerHour, maxPerBatch: s.maxPerBatch, batchIntervalMin: s.batchIntervalMin, budget: Math.max(0, s.maxPerHour - used) },
  };
}

export type { DetectedChat };
export { detectTelegramChatIds };

/** 给某个用户发一条任意文本（测试消息用），凭据缺失时抛错 */
export async function sendTelegramToUser(userId: number, text: string): Promise<void> {
  const settings = getUserPushConfig(userId).settings;
  if (settings.deliverVia === "app") {
    // app 通道没有可外发的端点：没有连接就发不出去，有连接也该走投递后的广播，
    // 所以这里直接给出准确提示，而不是误报「请先保存 Bot Token 与 Chat ID」。
    throw new Error("App 通道由客户端长连接接收，无需发送测试消息");
  }
  if (settings.deliverVia === "webhook") {
    if (!settings.webhookUrl) throw new Error("请先保存 webhook 地址");
    await postWebhook(settings, text);
    return;
  }
  const token = resolveUserBotToken(userId);
  const chatId = get<{ chat_id: string }>("SELECT chat_id FROM user_push_configs WHERE user_id = ?", userId)?.chat_id ?? "";
  if (!token || !chatId) throw new Error("请先保存 Bot Token 与 Chat ID");
  await sendTelegramWith({ botToken: token, chatId }, text);
}

/**
 * AI 后台补审通过后调用：按 id 把条目捞出来，再走一遍个人派发。
 * 与全局 pushReviewedByIds 互补 —— 全局没配 Bot 时它直接返回 0，个人推送不能跟着哑掉。
 */
export async function dispatchUserPushByIds(sourceId: string, itemIds: readonly number[]): Promise<number> {
  if (!itemIds.length) return 0;
  if (!hasEnabledUserPush()) return 0;
  const ph = itemIds.map(() => "?").join(",");
  const rows = all<{
    id: number;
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
    ai: string | null;
    canonical_id: number | null;
  }>(
    "SELECT id, title, summary, url, category, kind, score, codes, price, is_free, obtain, expires_at, published_at, ai, canonical_id " +
      "FROM items WHERE id IN (" + ph + ") AND status = 'active'",
    ...itemIds,
  );
  const fresh: FreshItem[] = rows.map((r) => {
    let codes: string[] = [];
    try {
      codes = JSON.parse(r.codes ?? "[]") as string[];
    } catch {
      codes = [];
    }
    const ai = parseAiMeta(r.ai);
    return {
      id: r.id,
      title: r.title,
      url: r.url,
      score: r.score,
      codes,
      expiresAt: r.expires_at,
      publishedAt: r.published_at,
      price: r.price,
      isFree: r.is_free === 1,
      aiKeep: ai.aiKeep,
      aiReason: ai.aiReason,
      kind: r.kind,
      category: r.category,
      obtain: r.obtain,
      summary: r.summary,
      canonicalId: r.canonical_id,
    };
  });
  return dispatchUserPush(sourceId, fresh);
}
