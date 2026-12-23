import type { Context } from "hono";
import { maskBotToken, randomToken, sha256Hex, timingSafeEqualStr } from "./crypto.ts";
import { all, get, run } from "./db.ts";
import { SELFHOST_USER_ID } from "./personalize.ts";

/**
 * 个人 Bot 专用接入凭证。
 *
 * 它是一套**独立身份**：不认登录会话 Cookie、不认 ADMIN_TOKEN、不认 INGEST_TOKEN、
 * 也不认用户的 RSS token。由管理员在管理区生成，明文只在创建 / 轮换时返回一次，
 * 库里只存 sha256 摘要（与 app 交接码同款，库被读走也换不出凭证）。
 *
 * 用途：没有公网 IP 的个人 bot 无法被 Webhook 主动推到，只能自己出站拉取；
 * 它拿这枚 token 调 /api/bot/items，筛选口径与站点推送完全一致（见 bot-items.ts）。
 */
export const BOT_TOKEN_PREFIX = "frbot_";

export type BotTokenRow = {
  id: number;
  name: string;
  token_hash: string;
  token_mask: string;
  user_id: number | null;
  created_at: string;
  revoked_at: string | null;
  last_used_at: string | null;
};

/** 管理接口回执：永远不含摘要或明文，只给可安全展示的掩码。 */
export type BotTokenView = {
  id: number;
  name: string;
  tokenMask: string;
  userId: number | null;
  createdAt: string;
  revokedAt: string | null;
  lastUsedAt: string | null;
  revoked: boolean;
};

/** 通过鉴权后的 bot 身份；可选绑定到具体 user_id（自建站未绑定时默认使用站长哨兵 0）。 */
export type BotIdentity = { id: number; name: string; userId: number | null };

function toView(row: BotTokenRow): BotTokenView {
  return {
    id: row.id,
    name: row.name,
    tokenMask: row.token_mask,
    userId: row.user_id ?? null,
    createdAt: row.created_at,
    revokedAt: row.revoked_at,
    lastUsedAt: row.last_used_at,
    revoked: row.revoked_at !== null,
  };
}

function newToken(): string {
  return BOT_TOKEN_PREFIX + randomToken(32);
}

function normalizeBotUserId(userId: number | null | undefined): number | null {
  if (userId === null || userId === undefined) return null;
  if (!Number.isSafeInteger(userId) || userId <= 0) {
    throw new Error("绑定的 userId 必须是正整数");
  }
  const row = get<{ id: number; disabled: number }>("SELECT id, disabled FROM users WHERE id = ?", userId);
  if (!row) throw new Error(`用户 ${userId} 不存在`);
  if (row.disabled === 1) throw new Error(`用户 ${userId} 已被禁用，不能绑定 Bot 凭证`);
  return userId;
}

export function listBotTokens(): BotTokenView[] {
  return all<BotTokenRow>(
    "SELECT id, name, token_hash, token_mask, user_id, created_at, revoked_at, last_used_at FROM bot_tokens ORDER BY id DESC",
  ).map(toView);
}

export function createBotToken(name = "", userId: number | null = null): { token: string; view: BotTokenView } {
  const token = newToken();
  const cleanName = name.trim().slice(0, 40);
  const boundUserId = normalizeBotUserId(userId);
  const now = new Date().toISOString();
  const res = run(
    "INSERT INTO bot_tokens (name, token_hash, token_mask, user_id, created_at) VALUES (?, ?, ?, ?, ?)",
    cleanName,
    sha256Hex(token),
    maskBotToken(token),
    boundUserId,
    now,
  );
  const row = get<BotTokenRow>("SELECT * FROM bot_tokens WHERE id = ?", Number(res.lastInsertRowid))!;
  return { token, view: toView(row) };
}

/** 更新未撤销 bot token 的用户绑定（传 null 解绑，自建站未绑定时默认走站长哨兵 0）。 */
export function updateBotTokenUser(id: number, userId: number | null): BotTokenView | null {
  const row = get<BotTokenRow>("SELECT * FROM bot_tokens WHERE id = ?", id);
  if (!row || row.revoked_at) return null;
  const boundUserId = normalizeBotUserId(userId);
  run("UPDATE bot_tokens SET user_id = ? WHERE id = ?", boundUserId, id);
  const fresh = get<BotTokenRow>("SELECT * FROM bot_tokens WHERE id = ?", id)!;
  return toView(fresh);
}

export type BotTargetResolution =
  | { ok: true; userId: number }
  | { ok: false; reason: "unbound" | "user_missing" | "user_disabled" };

/**
 * 解析并实时校验 bot 在个性化 / 曝光 / 反馈接口里对应的目标用户 ID：
 * - 显式绑定了 user_id → 查库确认用户仍存在且未被禁用（删号或禁用后立刻拒绝，避免 FK 500 或孤儿写入）；
 * - 未绑定且在 selfhost 模式 → 使用站长哨兵 SELFHOST_USER_ID (0)；
 * - 未绑定且在 public 模式 → 返回 unbound（不猜测任何其他用户，避免隐私串号）。
 */
export function resolveBotTargetUserId(bot: BotIdentity, siteMode: string): BotTargetResolution {
  if (bot.userId !== null) {
    if (!Number.isSafeInteger(bot.userId) || bot.userId <= 0) {
      return { ok: false, reason: "user_missing" };
    }
    const row = get<{ id: number; disabled: number }>("SELECT id, disabled FROM users WHERE id = ?", bot.userId);
    if (!row) return { ok: false, reason: "user_missing" };
    if (row.disabled === 1) return { ok: false, reason: "user_disabled" };
    return { ok: true, userId: bot.userId };
  }
  return siteMode === "selfhost" ? { ok: true, userId: SELFHOST_USER_ID } : { ok: false, reason: "unbound" };
}

/** 撤销：撤销后旧 token 立刻失效；重复撤销返回 false（幂等回执）。 */
export function revokeBotToken(id: number): boolean {
  const res = run(
    "UPDATE bot_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL",
    new Date().toISOString(),
    id,
  );
  return Number(res.changes) === 1;
}

/**
 * 轮换：生成新 token 替换摘要，旧 token 当场失效；已撤销的凭证不再轮换（应重新创建）。
 * 明文同样只返回这一次。轮换不换 id，便于管理端追踪同一枚 bot 的审计轨迹。
 */
export function rotateBotToken(id: number): { token: string; view: BotTokenView } | null {
  const row = get<BotTokenRow>("SELECT * FROM bot_tokens WHERE id = ?", id);
  if (!row || row.revoked_at) return null;
  const token = newToken();
  run(
    "UPDATE bot_tokens SET token_hash = ?, token_mask = ?, last_used_at = NULL WHERE id = ?",
    sha256Hex(token),
    maskBotToken(token),
    id,
  );
  const fresh = get<BotTokenRow>("SELECT * FROM bot_tokens WHERE id = ?", id)!;
  return { token, view: toView(fresh) };
}

/**
 * 校验一枚 bot token。找不到、已撤销、形状不对一律返回 null。
 * 摘要查询走唯一索引；比对仍用定长摘要比较，避免长度泄漏与提前返回。
 */
export function resolveBotToken(token: string): BotIdentity | null {
  const value = token.trim();
  if (!value.startsWith(BOT_TOKEN_PREFIX) || value.length < BOT_TOKEN_PREFIX.length + 16) return null;
  const hash = sha256Hex(value);
  const row = get<BotTokenRow>(
    "SELECT id, name, token_hash, user_id, revoked_at FROM bot_tokens WHERE token_hash = ?",
    hash,
  );
  if (!row || row.revoked_at) return null;
  if (!timingSafeEqualStr(row.token_hash, hash)) return null;
  run("UPDATE bot_tokens SET last_used_at = ? WHERE id = ?", new Date().toISOString(), row.id);
  return { id: row.id, name: row.name, userId: row.user_id ?? null };
}

/** 只从 Authorization: Bearer 取凭证；不认 Cookie 与查询串，避免浏览器/代理把会话顺带带上。 */
export function botTokenFromRequest(c: Context): string | null {
  const auth = c.req.header("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) return null;
  const token = auth.slice(7).trim();
  return token || null;
}

export function authenticateBot(c: Context): BotIdentity | null {
  const token = botTokenFromRequest(c);
  if (!token) return null;
  return resolveBotToken(token);
}
