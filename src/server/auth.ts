import type { Context, Hono } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import { all, get, run } from "./db.ts";
import {
  adminLocked,
  config,
  devMockEnabled,
  isPublicSite,
  linuxdoConfigured,
  githubConfigured,
  siteMode,
} from "./config.ts";
import { createHttp } from "./http.ts";
import { randomToken, sha256Base64Url, sha256Hex, signToken, timingSafeEqualStr, verifySignedToken } from "./crypto.ts";
import { adminHostAllowed, clientAddress, limitClientAction, limitUserAction } from "./security.ts";
import { burnPasswordCheck, clearPasswordFailures, hashPassword, passwordLockRemaining, registerPasswordFailure, validatePassword, verifyPassword } from "./password.ts";
import { loginMethodsConfigured, loginWallActive } from "./login-wall.ts";
import {
  admissionBlocked,
  findLocalUser,
  isPasswordUsernameConflict,
  PASSWORD_USERNAME_CONFLICT,
  setUserPassword,
  findUserByLinuxdoId,
  getAccessControl,
  getOnboarding,
  redeemInviteCode,
  type AccessControl,
} from "./access.ts";

export const SESSION_COOKIE = "radar_session";
const STATE_COOKIE = "radar_oauth_state";
const PENDING_COOKIE = "radar_pending_reg";
const SESSION_TTL_MS = 30 * 86_400_000;
/** App 交接码有效期：够浏览器跳回 App，又短到截获也基本没用 */
const APP_CODE_TTL_MS = 2 * 60_000;
/** App 的 deep link 出口：与 AndroidManifest 的 intent-filter、app/lib/auth_links.dart 三处必须一致 */
const APP_AUTH_REDIRECT = "radar://auth/callback";

export type AuthUser = {
  id: number;
  /** 本地账号（账号密码登录）为 null */
  linuxdoId: number | null;
  username: string;
  name: string | null;
  avatarUrl: string | null;
  trustLevel: number;
  rssToken: string;
  disabled: boolean;
  /** 是否已设置密码（OAuth 账号可以后补，本地账号创建即有） */
  hasPassword: boolean;
};

type UserRow = {
  id: number;
  linuxdo_id: number | null;
  username: string;
  name: string | null;
  avatar_url: string | null;
  trust_level: number;
  disabled: number;
  rss_token: string;
  invited_by_id?: number | null;
  password_hash?: string | null;
  has_password?: number;
};

function toAuthUser(row: UserRow): AuthUser {
  return {
    id: row.id,
    linuxdoId: row.linuxdo_id,
    username: row.username,
    name: row.name,
    avatarUrl: row.avatar_url,
    trustLevel: row.trust_level,
    rssToken: row.rss_token,
    disabled: row.disabled === 1,
    hasPassword: row.has_password === 1 || Boolean(row.password_hash),
  };
}

export type Identity = {
  siteMode: "selfhost" | "public";
  user: AuthUser | null;
  /** 管理权限只认 ADMIN_TOKEN，与 OAuth 身份完全正交 */
  isAdmin: boolean;
  /**
   * 「**通过管理凭据认证**」的管理员（Bearer == ADMIN_TOKEN）。
   * 无密码开发模式下的隐式 isAdmin 在这里是 false：它只为向后兼容旧部署，
   * 不证明请求方是站长本人（复验第 6 条：开了登录的自建站上匿名访客不能借它读写站长状态）。
   */
  adminVerified: boolean;
  /** 管理区是否处于「没有可用密码」的锁定状态 */
  adminLocked: boolean;
  access: AccessControl;
  /** 关闭登录且勾了「同步暂停个人端」时，个人写接口一律拒绝 */
  personalSuspended: boolean;
};

/* ------------------------------------------------------------------ *
 * 会话
 * ------------------------------------------------------------------ */

function isSecureRequest(c: Context): boolean {
  const proto = c.req.header("x-forwarded-proto") ?? "";
  if (proto.split(",")[0]?.trim() === "https") return true;
  try {
    return new URL(c.req.url).protocol === "https:";
  } catch {
    return false;
  }
}

export function createSession(c: Context, userId: number): void {
  const id = randomToken(32);
  const now = new Date();
  run(
    "INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    id,
    userId,
    new Date(now.getTime() + SESSION_TTL_MS).toISOString(),
    now.toISOString(),
  );
  setCookie(c, SESSION_COOKIE, id, {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: isSecureRequest(c),
    maxAge: Math.floor(SESSION_TTL_MS / 1000),
  });
}

export function destroySession(c: Context): void {
  const id = getCookie(c, SESSION_COOKIE);
  if (id) run("DELETE FROM sessions WHERE id = ?", id);
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
}

function userFromSession(c: Context): AuthUser | null {
  const sid = getCookie(c, SESSION_COOKIE);
  if (!sid) return null;
  const row = get<UserRow & { expires_at: string }>(
    `SELECT u.id, u.linuxdo_id, u.username, u.name, u.avatar_url, u.trust_level, u.disabled, u.rss_token, u.password_hash IS NOT NULL AS has_password, s.expires_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id = ?`,
    sid,
  );
  if (!row) return null;
  if (row.expires_at <= new Date().toISOString()) {
    run("DELETE FROM sessions WHERE id = ?", sid);
    return null;
  }
  if (row.disabled === 1) return null;
  return toAuthUser(row);
}

/**
 * 解析请求身份。管理权限判定顺序：
 *   1. public 站没配 ADMIN_TOKEN → 一律不是管理员（管理区锁死）
 *   2. selfhost 且没配 ADMIN_TOKEN → 视为管理员（向后兼容旧部署）
 *   3. Bearer 与 ADMIN_TOKEN 定长摘要相等 → 管理员
 * 绝不因为「登录了 LINUX DO」而提权。
 *
 * `adminVerified` 单独标出「**真的用管理凭据认证过**」的那一种（只有第 3 条）：
 * 第 2 条是「无密码开发模式下的隐式管理员」，它只是为了不把老部署管死，
 * 不代表请求方就是站长本人（复验第 6 条：开了登录的自建站上，匿名访客不能借它读写站长状态）。
 */
export function resolveIdentity(c: Context): Identity {
  const access = getAccessControl();
  const user = userFromSession(c);
  const token = config.adminToken;
  let isAdmin = false;
  let adminVerified = false;
  if (!token) {
    isAdmin = !adminLocked && adminHostAllowed(c);
  } else {
    const auth = c.req.header("authorization") ?? "";
    const given = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
    isAdmin = adminHostAllowed(c) && Boolean(given) && timingSafeEqualStr(given, token);
    adminVerified = isAdmin;
  }
  return {
    siteMode,
    user,
    isAdmin,
    adminVerified,
    adminLocked,
    access,
    personalSuspended: !access.loginEnabled && access.suspendUserSessionsOnClose,
  };
}

/** 供路由内部取身份用（中间件已解析过一次，这里直接从 context 变量读） */
export function identityOf(c: Context): Identity {
  const cached = c.get("identity" as never) as Identity | undefined;
  return cached ?? resolveIdentity(c);
}

/* ------------------------------------------------------------------ *
 * LINUX DO Connect OAuth2
 * ------------------------------------------------------------------ */

type LinuxdoProfile = {
  id: number;
  username: string;
  name: string | null;
  avatar_url: string | null;
  trust_level: number;
  active: boolean;
  silenced: boolean;
};

/** avatar_template 是 `/user_avatar/linux.do/x/{size}.png` 这种相对路径，补成绝对地址 */
function absolutizeAvatar(raw: unknown): string | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  const v = raw.trim();
  if (/^https?:\/\//i.test(v)) return v.replace("{size}", "120");
  if (v.startsWith("/")) return ("https://linux.do" + v).replace("{size}", "120");
  return null;
}

function normalizeProfile(data: unknown): LinuxdoProfile | null {
  if (!data || typeof data !== "object") return null;
  const o = data as Record<string, unknown>;
  const idRaw = o.id ?? o.user_id;
  const id = Number(idRaw);
  if (!Number.isFinite(id) || id <= 0) return null;
  const username = typeof o.username === "string" && o.username.trim() ? o.username.trim() : `user${id}`;
  return {
    id,
    username,
    name: typeof o.name === "string" && o.name.trim() ? o.name.trim() : null,
    avatar_url: absolutizeAvatar(o.avatar_url) ?? absolutizeAvatar(o.avatar_template),
    trust_level: Number.isFinite(Number(o.trust_level)) ? Math.max(0, Math.min(4, Number(o.trust_level))) : 0,
    active: o.active !== false,
    silenced: o.silenced === true,
  };
}

function oauthHttp(proxy?: string) {
  return createHttp({
    // 优先用 OAuth 专用代理，避免为了登录把全站采集都塞进代理
    proxy: proxy || config.linuxdoProxy || config.httpsProxy || config.httpProxy || undefined,
    gapMs: 0,
    timeoutMs: 15_000,
  });
}

function redirectUri(c: Context): string {
  if (config.linuxdoRedirectUri) return config.linuxdoRedirectUri;
  const base = config.publicBaseUrl || new URL(c.req.url).origin;
  return base.replace(/\/+$/, "") + "/api/auth/linuxdo/callback";
}

function githubRedirectUri(c: Context): string {
  if (config.githubRedirectUri) return config.githubRedirectUri;
  const base = config.publicBaseUrl || new URL(c.req.url).origin;
  return base.replace(/\/+$/, "") + "/api/auth/github/callback";
}

async function exchangeCode(code: string, redirect: string): Promise<string> {
  const http = oauthHttp();
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: redirect,
    client_id: config.linuxdoClientId,
    client_secret: config.linuxdoClientSecret,
  });
  const basic = Buffer.from(`${config.linuxdoClientId}:${config.linuxdoClientSecret}`).toString("base64");
  const res = await http.json<{ access_token?: string; error?: string; error_description?: string }>(config.linuxdoTokenUrl, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
      authorization: "Basic " + basic,
    },
    body: form.toString(),
  });
  if (res.status !== 200 || !res.data?.access_token) {
    throw new Error(`换取 access_token 失败：${res.data?.error_description ?? res.data?.error ?? res.status}`);
  }
  return res.data.access_token;
}

async function fetchProfile(accessToken: string): Promise<LinuxdoProfile> {
  const http = oauthHttp();
  const res = await http.json<unknown>(config.linuxdoUserUrl, {
    headers: { authorization: "Bearer " + accessToken, accept: "application/json" },
  });
  if (res.status !== 200) throw new Error("读取 LINUX DO 用户信息失败：" + res.status);
  const profile = normalizeProfile(res.data);
  if (!profile) throw new Error("LINUX DO 返回的用户信息无法识别");
  return profile;
}

function upsertUser(profile: LinuxdoProfile, invitedById: number | null): UserRow {
  const now = new Date().toISOString();
  const existing = findUserByLinuxdoId(profile.id);
  if (existing) {
    run(
      "UPDATE users SET username = ?, name = ?, avatar_url = ?, trust_level = ?, last_login_at = ? WHERE id = ?",
      profile.username,
      profile.name,
      profile.avatar_url,
      profile.trust_level,
      now,
      existing.id,
    );
    return { ...existing, ...profile, avatar_url: profile.avatar_url, last_login_at: now } as unknown as UserRow;
  }
  run(
    `INSERT INTO users (linuxdo_id, username, name, avatar_url, trust_level, disabled, rss_token, invited_by_id, created_at, last_login_at)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`,
    profile.id,
    profile.username,
    profile.name,
    profile.avatar_url,
    profile.trust_level,
    randomToken(24),
    invitedById,
    now,
    now,
  );
  const row = findUserByLinuxdoId(profile.id);
  if (!row) throw new Error("创建用户失败");
  return row;
}

/** 新用户准入判定：返回 null 表示放行，否则返回应跳转的错误锚点 */
function rejectReason(profile: LinuxdoProfile, access: AccessControl): string | null {
  if (!profile.active) return "inactive";
  if (profile.silenced) return "silenced";
  if (profile.trust_level < access.minTrustLevel) return "trust";
  return null;
}

function frontendRedirect(c: Context, hash: string) {
  return c.redirect("/#" + hash.replace(/^#/, ""));
}

/* ------------------------------------------------------------------ *
 * App 端第三方登录：deep link + 一次性交接码
 * ------------------------------------------------------------------ */

/** 回调页里能读到的 state（签名 Cookie）：`app` 标记 App 发起，`challenge` 是 PKCE 的 S256 */
type OauthState = { state: string; invite: string; app?: boolean; challenge?: string };

/**
 * PKCE 的 challenge 形状：`base64url(sha256(verifier))` 定长 43 字符。
 * App 侧 verifier 是 32 字节随机（同样 base64url），这里只收它算出来的 challenge。
 */
const APP_CODE_CHALLENGE_RE = /^[A-Za-z0-9_-]{43}$/;
/** verifier 按 RFC 7636：43~128 个 `[A-Za-z0-9-._~]` */
const APP_CODE_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

/** 从 start 请求里取合法 challenge；`?app=1` 却给不出 challenge 时不发码（见 loginSuccess） */
function appCodeChallenge(c: Context): string | null {
  const raw = (c.req.query("challenge") ?? "").trim();
  return APP_CODE_CHALLENGE_RE.test(raw) ? raw : null;
}

/**
 * 拼 deep link：
 *   成功 `radar://auth/callback?code=<交接码>&provider=linuxdo|github`
 *   失败 `radar://auth/callback?error=<login-failed|login-trust|...>`
 */
export function appAuthDeepLink(params: Record<string, string>): string {
  const url = new URL(APP_AUTH_REDIRECT);
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.toString();
}

/**
 * 生成一次性交接码。明文只出现一次（302 的 Location 里），库里只放 sha256：
 * 数据库被读走也换不出会话；2 分钟过期，用完即废。
 *
 * `codeChallenge` 是发起登录那台 App 的 PKCE challenge：码只对「持有对应 verifier 的调用方」
 * 有意义。`radar://` 这个 scheme 谁都能声明，没有这一层的话，抢到 deep link 就能换到 30 天会话。
 */
export function createAppAuthCode(userId: number, codeChallenge: string): string {
  if (!APP_CODE_CHALLENGE_RE.test(codeChallenge)) throw new Error("PKCE challenge 形状不对");
  const code = randomToken(32);
  const now = Date.now();
  run(
    "INSERT INTO app_auth_codes (code_hash, user_id, created_at, expires_at, code_challenge) VALUES (?, ?, ?, ?, ?)",
    sha256Hex(code),
    userId,
    new Date(now).toISOString(),
    new Date(now + APP_CODE_TTL_MS).toISOString(),
    codeChallenge,
  );
  return code;
}

export type AppAuthCodeResult = { ok: true; userId: number } | { ok: false; reason: "invalid" | "expired" };

/**
 * 核销交接码：必须同时交回 PKCE verifier。
 *
 * 单次使用与「未过期」写在**同一条领取语句**里（`used_at IS NULL AND expires_at > ?`），
 * 两个请求同时拿同一个 code，只有一个能把 used_at 从 NULL 改掉（changes === 1）。
 * 过期不再单独前置判断：那种「先查再改」的写法中间留了一个可重放的窗口。
 * challenge 比对用定长摘要比较，避免把「猜中前缀」变成可测的时序差异。
 */
export function consumeAppAuthCode(rawCode: string, rawVerifier: string): AppAuthCodeResult {
  const code = rawCode.trim();
  const verifier = rawVerifier.trim();
  if (!code || !APP_CODE_VERIFIER_RE.test(verifier)) return { ok: false, reason: "invalid" };
  const hash = sha256Hex(code);
  const row = get<{ user_id: number; expires_at: string; used_at: string | null; code_challenge: string | null }>(
    "SELECT user_id, expires_at, used_at, code_challenge FROM app_auth_codes WHERE code_hash = ?",
    hash,
  );
  // 没有 challenge 的是 v51 时期签发的码：无法证明兑换方，一律不认（2 分钟后自然过期）
  if (!row || row.used_at || !row.code_challenge) return { ok: false, reason: "invalid" };
  if (!timingSafeEqualStr(row.code_challenge, sha256Base64Url(verifier))) return { ok: false, reason: "invalid" };

  const now = new Date().toISOString();
  const claimed = run(
    `UPDATE app_auth_codes SET used_at = ?
      WHERE code_hash = ? AND code_challenge = ? AND used_at IS NULL AND expires_at > ?`,
    now,
    hash,
    row.code_challenge,
    now,
  );
  if (Number(claimed.changes) === 1) return { ok: true, userId: row.user_id };
  // 领不到：过期了要给「已过期」的提示，其余（并发被抢、verifier 不对）一律按无效处理
  return row.expires_at <= now ? { ok: false, reason: "expired" } : { ok: false, reason: "invalid" };
}

/** 过期与已用掉的交接码没有保留价值，跟过期会话一起清 */
export function purgeExpiredAppCodes(): number {
  const res = run(
    "DELETE FROM app_auth_codes WHERE expires_at <= ? OR used_at IS NOT NULL",
    new Date().toISOString(),
  );
  return Number(res.changes);
}

/** 登录收尾要带的上下文：邀请码、是不是 App 发起、哪个渠道 */
type LoginFinishOptions = {
  invite: string;
  /** App 发起的登录：成功与失败都走 deep link，而不是网页锚点 */
  app: boolean;
  /** App 流程的 PKCE challenge；网页流程为空 */
  challenge: string;
  provider: "linuxdo" | "github";
};

/** 网页回 `/#<hash>`；App 回 `radar://auth/callback?error=<hash>` */
function loginFailure(c: Context, app: boolean, hash: string) {
  return app ? c.redirect(appAuthDeepLink({ error: hash })) : frontendRedirect(c, hash);
}

/** 登录成功：网页回首页；App 拿一次性交接码回 App 换会话 */
function loginSuccess(c: Context, options: LoginFinishOptions, userId: number) {
  if (!options.app) return frontendRedirect(c, "home");
  // App 流程必须带 challenge：没带就说明这个码任何人都能兑换，宁可不发
  if (!APP_CODE_CHALLENGE_RE.test(options.challenge)) return loginFailure(c, true, "login-app-challenge");
  return c.redirect(
    appAuthDeepLink({
      code: createAppAuthCode(userId, options.challenge),
      provider: options.provider,
    }),
  );
}

export function registerAuthRoutes(app: Hono): void {
  /** 前端启动时拉一次：站点形态、登录开关、公告、当前身份 */
  app.get("/api/site/bootstrap", (c) => {
    const id = resolveIdentity(c);
    return c.json({
      siteMode: id.siteMode,
      loginEnabled: id.access.loginEnabled,
      registrationMode: id.access.registrationMode,
      suspendUserSessionsOnClose: id.access.suspendUserSessionsOnClose,
      minTrustLevel: id.access.minTrustLevel,
      oauthConfigured: linuxdoConfigured,
      // 登录墙：前端据此决定「首屏只渲染登录页」。false 时前端行为与改动前一致。
      loginRequired: loginWallActive(),
      loginMethodsConfigured: loginMethodsConfigured(),
      githubConfigured,
      // 本地账号（账号密码）登录：服务端始终支持，前端据此显示「账号密码」tab
      passwordLogin: true,
      devMockEnabled,
      adminConfigured: Boolean(config.adminToken),
      adminLocked: id.adminLocked,
      isAdmin: id.isAdmin,
      user: id.user,
      // 公开站对游客隐藏的分类：前端据此说明「这个频道对未登录访客是空的」。
      // 不是秘密——游客观察空列表即可推断，管理面板也需要它来提示站长。
      guestHiddenCategories: id.siteMode === "public" ? config.guestHiddenCategories : [],
      onboarding: getOnboarding(),
      features: { rss: true, userPush: true, personalRegex: false },
    });
  });

  app.get("/api/auth/me", (c) => {
    const id = resolveIdentity(c);
    return c.json({ user: id.user, isAdmin: id.isAdmin, siteMode: id.siteMode });
  });

/**
 * 登录准入的统一收尾：两个 OAuth 渠道（LINUX DO / GitHub）建号、邀请码、名额、封禁都在这里，
 * 差别只在「怎么拿到 profile」，避免两套逻辑各写一遍然后慢慢跑偏。
 */

function finishLogin(c: Context, profile: LinuxdoProfile, options: LoginFinishOptions): Response {
  const access = getAccessControl();
  const existing = findUserByLinuxdoId(profile.id);
  if (existing) {
    if (existing.disabled === 1) return loginFailure(c, options.app, "login-banned");
    upsertUser(profile, existing.invited_by_id ?? null);
    createSession(c, existing.id);
    return loginSuccess(c, options, existing.id);
  }

  if (access.registrationMode === "closed") return loginFailure(c, options.app, "register-closed");
  // 名额上限：满了只挡新注册，老用户在上面已经放行
  if (admissionBlocked()) return loginFailure(c, options.app, "quota-full");

  if (access.registrationMode === "open") {
    const row = upsertUser(profile, null);
    createSession(c, row.id);
    return loginSuccess(c, options, row.id);
  }

  // invite 模式：带码就直接建号核销，没带码先签一张 10 分钟的「待补码」凭证
  if (options.invite) {
    const row = upsertUser(profile, null);
    const redeemed = redeemInviteCode(options.invite, row.id);
    if (!redeemed.ok) {
      run("DELETE FROM users WHERE id = ?", row.id);
      return loginFailure(c, options.app, "invite-invalid");
    }
    createSession(c, row.id);
    return loginSuccess(c, options, row.id);
  }

  // App 里补不了邀请码：把「要邀请码」这个结论直接带回 App，网页流程照旧发待补码凭证
  if (options.app) return loginFailure(c, true, "invite-required");

  setCookie(c, PENDING_COOKIE, signToken({ profile }, 600), {
    httpOnly: true,
    sameSite: "Lax",
    path: "/",
    secure: isSecureRequest(c),
    maxAge: 600,
  });
  return frontendRedirect(c, "invite-required");
}
  app.get("/api/auth/linuxdo/login", (c) => {
    const access = getAccessControl();
    if (!access.loginEnabled) return frontendRedirect(c, "login-disabled");
    if (!linuxdoConfigured) return frontendRedirect(c, "login-unconfigured");
    const invite = (c.req.query("invite") ?? "").trim().toUpperCase().slice(0, 32);
    const state = randomToken(16);
    // App（`?app=1`）发起的登录也要记进这张签名 Cookie：回调页据此决定回网页还是回 deep link
    const app = c.req.query("app") === "1";
    // PKCE：App 带着挑战来，回调时随码一起落库，兑换时必须交回 verifier
    const challenge = app ? appCodeChallenge(c) : null;
    if (app && !challenge) return c.redirect(appAuthDeepLink({ error: "login-app-challenge" }));
    // state 与预填邀请码一起签名塞进短期 Cookie，回调时校验，避免 CSRF 与邀请码被中间人替换。
    // 网页流程不写 app/challenge 这两个键：Cookie 内容与改动前逐字节一致。
    const stateBody = app ? { state, invite, app: true, challenge } : { state, invite };
    setCookie(c, STATE_COOKIE, signToken(stateBody, 300), {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure: isSecureRequest(c),
      maxAge: 300,
    });
    const url = new URL(config.linuxdoAuthorizeUrl);
    url.searchParams.set("client_id", config.linuxdoClientId);
    url.searchParams.set("redirect_uri", redirectUri(c));
    url.searchParams.set("response_type", "code");
    url.searchParams.set("scope", "read");
    url.searchParams.set("state", state);
    return c.redirect(url.toString());
  });

  app.get("/api/auth/linuxdo/callback", async (c) => {
    const access = getAccessControl();
    if (!access.loginEnabled) return frontendRedirect(c, "login-disabled");
    const code = c.req.query("code") ?? "";
    const state = c.req.query("state") ?? "";
    const rawState = getCookie(c, STATE_COOKIE) ?? "";
    deleteCookie(c, STATE_COOKIE, { path: "/" });
    const statePayload = rawState ? verifySignedToken<OauthState>(rawState) : null;
    // app 标记只认签名 Cookie：第三方只把 state 原样带回，查询串谁都能拼
    const app = statePayload?.app === true;
    if (!code) return loginFailure(c, app, "login-failed");
    if (!statePayload || statePayload.state !== state) return frontendRedirect(c, "login-state-mismatch");

    try {
      const accessToken = await exchangeCode(code, redirectUri(c));
      const profile = await fetchProfile(accessToken);
      const blocked = rejectReason(profile, access);
      if (blocked) return loginFailure(c, app, "login-" + blocked);

      return finishLogin(c, profile, {
        invite: statePayload.invite,
        app,
        challenge: statePayload.challenge ?? "",
        provider: "linuxdo",
      });
    } catch (err) {
      console.error("[auth] OAuth 回调失败:", err instanceof Error ? err.message : err);
      return loginFailure(c, app, "login-failed");
    }
  });


  /** GitHub 登录：与 LINUX DO 共用准入链路，只是拿 profile 的方式不同 */
  app.get("/api/auth/github/login", (c) => {
    const access = getAccessControl();
    if (!access.loginEnabled) return frontendRedirect(c, "login-disabled");
    if (!githubConfigured) return frontendRedirect(c, "login-unconfigured");
    const invite = (c.req.query("invite") ?? "").trim().toUpperCase().slice(0, 32);
    const state = randomToken(16);
    const app = c.req.query("app") === "1";
    const challenge = app ? appCodeChallenge(c) : null;
    if (app && !challenge) return c.redirect(appAuthDeepLink({ error: "login-app-challenge" }));
    const stateBody = app ? { state, invite, app: true, challenge } : { state, invite };
    setCookie(c, STATE_COOKIE, signToken(stateBody, 300), {
      httpOnly: true,
      sameSite: "Lax",
      path: "/",
      secure: isSecureRequest(c),
      maxAge: 300,
    });
    const url = new URL(config.githubAuthorizeUrl);
    url.searchParams.set("client_id", config.githubClientId);
    url.searchParams.set("redirect_uri", githubRedirectUri(c));
    url.searchParams.set("scope", "read:user user:email");
    url.searchParams.set("state", state);
    return c.redirect(url.toString());
  });

  app.get("/api/auth/github/callback", async (c) => {
    const access = getAccessControl();
    if (!access.loginEnabled) return frontendRedirect(c, "login-disabled");
    const code = c.req.query("code") ?? "";
    const state = c.req.query("state") ?? "";
    const rawState = getCookie(c, STATE_COOKIE) ?? "";
    deleteCookie(c, STATE_COOKIE, { path: "/" });
    const statePayload = rawState ? verifySignedToken<OauthState>(rawState) : null;
    const app = statePayload?.app === true;
    if (!code) return loginFailure(c, app, "login-failed");
    if (!statePayload || statePayload.state !== state) return frontendRedirect(c, "login-state-mismatch");

    try {
      const http = oauthHttp(config.githubProxy);
      const tokenJson = await http.json<{ access_token?: string; error_description?: string }>(config.githubTokenUrl, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
          client_id: config.githubClientId,
          client_secret: config.githubClientSecret,
          code,
          redirect_uri: githubRedirectUri(c),
        }).toString(),
      });
      const tokenData = tokenJson.data;
      const accessToken = tokenData.access_token ?? "";
      if (!accessToken) throw new Error(tokenData.error_description ?? "GitHub 未返回 access_token");

      const userRes = await http.json<{ id?: number; login?: string; name?: string | null; avatar_url?: string | null }>(config.githubUserUrl, {
        headers: { authorization: `Bearer ${accessToken}`, accept: "application/vnd.github+json", "user-agent": "freebie-radar" },
      });
      const gh = userRes.data;
      if (!gh.id) throw new Error("GitHub 用户信息缺少 id");

      // GitHub id 存成负数做命名空间，避免和 LINUX DO 的 id 撞车（两边的 id 空间互不相干）
      const profile: LinuxdoProfile = {
        id: -Math.abs(gh.id),
        username: gh.login ?? `gh_${gh.id}`,
        name: gh.name ?? gh.login ?? null,
        avatar_url: gh.avatar_url ?? null,
        trust_level: 0,
        active: true,
        silenced: false,
      };
      return finishLogin(c, profile, {
        invite: statePayload.invite,
        app,
        challenge: statePayload.challenge ?? "",
        provider: "github",
      });
    } catch (err) {
      console.error("[auth] GitHub 回调失败:", err instanceof Error ? err.message : err);
      return loginFailure(c, app, "login-failed");
    }
  });
  /**
   * App 用一次性交接码换会话。
   *
   * 为什么需要它：会话在 httpOnly Cookie 里，App 打开的系统浏览器拿得到、App 自己拿不到；
   * 而把会话 ID 直接塞进 deep link 又等于「截获一次链接就永久登录」。
   * 这里发的 code 一次性、2 分钟过期、库里只存摘要，换完才是真会话。
   * 与网页完全同权（同一张 sessions 表），但**不构成任何管理权限**：管理员仍然只认 ADMIN_TOKEN。
   */
  app.post("/api/auth/app/exchange", async (c) => {
    const access = getAccessControl();
    if (!access.loginEnabled) return c.json({ error: "站点当前已关闭登录" }, 403);
    const cooled = limitClientAction(c, "app-exchange", 20, 60_000);
    if (cooled) return cooled;

    const body = (await c.req.json().catch(() => null)) as { code?: string; verifier?: string } | null;
    const code = (body?.code ?? "").trim();
    const verifier = (body?.verifier ?? "").trim();
    if (!code) return c.json({ error: "缺少登录凭证" }, 400);
    // PKCE：没有 verifier 就证明不了「兑换方就是发起授权的那台 App」，直接拒，别走到核销
    if (!verifier) return c.json({ error: "缺少 PKCE verifier，请重新登录" }, 400);

    const consumed = consumeAppAuthCode(code, verifier);
    if (!consumed.ok) {
      return consumed.reason === "expired"
        ? c.json({ error: "登录凭证已过期，请重新登录", expired: true }, 401)
        : c.json({ error: "登录凭证无效或已被使用，请重新登录" }, 401);
    }
    const row = get<UserRow>("SELECT * FROM users WHERE id = ?", consumed.userId);
    if (!row) return c.json({ error: "登录凭证无效或已被使用，请重新登录" }, 401);
    if (row.disabled === 1) return c.json({ error: "该账号已被站点停用" }, 403);
    run("UPDATE users SET last_login_at = ? WHERE id = ?", new Date().toISOString(), row.id);
    createSession(c, row.id);
    return c.json({ ok: true, user: toAuthUser(row) });
  });

  /** 待补码用户提交邀请码：核销成功才真正建号，避免「先建号再失败」留下空用户 */
  app.post("/api/auth/redeem-invite", async (c) => {
    const raw = getCookie(c, PENDING_COOKIE) ?? "";
    const pending = raw ? verifySignedToken<{ profile: LinuxdoProfile }>(raw) : null;
    if (!pending?.profile) return c.json({ error: "注册凭证已过期，请重新登录 LINUX DO", expired: true }, 400);
    const body = (await c.req.json().catch(() => null)) as { code?: string } | null;
    const code = (body?.code ?? "").trim();
    if (!code) return c.json({ error: "请输入邀请码" }, 400);

    const access = getAccessControl();
    if (!access.loginEnabled) return c.json({ error: "站点当前已关闭登录" }, 403);
    if (access.registrationMode === "closed") return c.json({ error: "站点当前已停止新用户注册" }, 403);
    const blocked = admissionBlocked();
    if (blocked) return c.json({ error: blocked }, 403);

    const existing = findUserByLinuxdoId(pending.profile.id);
    if (existing) {
      // 重复提交：已经建过号就直接登录，别让用户卡在补码页
      createSession(c, existing.id);
      deleteCookie(c, PENDING_COOKIE, { path: "/" });
      return c.json({ ok: true, user: toAuthUser(existing) });
    }

    const row = upsertUser(pending.profile, null);
    const redeemed = redeemInviteCode(code, row.id);
    if (!redeemed.ok) {
      run("DELETE FROM users WHERE id = ?", row.id);
      return c.json({ error: redeemed.error }, 400);
    }
    createSession(c, row.id);
    deleteCookie(c, PENDING_COOKIE, { path: "/" });
    return c.json({ ok: true, user: toAuthUser(row) });
  });

  app.post("/api/auth/logout", (c) => {
    destroySession(c);
    return c.json({ ok: true });
  });

  /**
   * 账号密码登录（本地账号，linuxdo_id IS NULL）。
   * 站点定位是「不开放注册」：本地账号只能由管理员创建，这里只做登录。
   */
  app.post("/api/auth/password/login", async (c) => {
    const access = getAccessControl();
    if (!access.loginEnabled) return c.json({ error: "站点当前已关闭登录" }, 403);
    const body = (await c.req.json().catch(() => null)) as { username?: string; password?: string } | null;
    const username = (body?.username ?? "").trim();
    const password = body?.password ?? "";
    if (!username || !password) return c.json({ error: "请输入用户名与密码" }, 400);

    // 账号名与来源 IP 两个维度同时计失败：只看账号会被换 IP 撞库绕过，只看 IP 会误伤同一个出口的所有人
    const keys = [`account:${username.toLowerCase()}`, `ip:${clientAddress(c)}`];
    const lockedFor = passwordLockRemaining(keys);
    if (lockedFor > 0) {
      c.header("Retry-After", String(lockedFor));
      return c.json({ error: `尝试次数过多，请 ${Math.ceil(lockedFor / 60)} 分钟后再试`, locked: true, retryAfter: lockedFor }, 429);
    }

    const row = findLocalUser(username);
    if (!row || !row.password_hash) {
      // 账号不存在也要走一遍真实 scrypt：否则响应时间就是「这个用户名有没有注册」的答案
      await burnPasswordCheck(password);
      registerPasswordFailure(keys);
      return c.json({ error: "用户名或密码错误" }, 401);
    }
    if (!(await verifyPassword(password, row.password_hash))) {
      registerPasswordFailure(keys);
      return c.json({ error: "用户名或密码错误" }, 401);
    }
    // 密码正确之后才判封禁：先于校验返回「已停用」等于送一个用户名存在性探针
    if (row.disabled === 1) return c.json({ error: "该账号已被站点停用" }, 403);

    clearPasswordFailures(keys);
    run("UPDATE users SET last_login_at = ? WHERE id = ?", new Date().toISOString(), row.id);
    createSession(c, row.id);
    const fresh = get<UserRow>("SELECT * FROM users WHERE id = ?", row.id);
    return c.json({ ok: true, user: fresh ? toAuthUser(fresh) : null });
  });

  /**
   * 设置 / 修改密码（需登录）。
   * OAuth 账号第一次补密码不需要旧密码——当前会话本身就证明了身份；
   * 已有密码（本地账号，或管理员重置过的账号）必须先验证旧密码。
   */
  app.post("/api/auth/password/set", async (c) => {
    const id = identityOf(c);
    if (!id.user) return c.json({ error: "需要登录" }, 401);
    if (id.personalSuspended) return c.json({ error: "站点已暂停个人功能" }, 403);
    const cooled = limitUserAction(c, id.user.id, "password-set", 5, 60_000);
    if (cooled) return cooled;

    const body = (await c.req.json().catch(() => null)) as { currentPassword?: string; newPassword?: string } | null;
    const invalid = validatePassword(body?.newPassword);
    if (invalid) return c.json({ error: invalid }, 400);

    const row = get<{ password_hash: string | null }>("SELECT password_hash FROM users WHERE id = ?", id.user.id);
    const current = row?.password_hash ?? "";
    if (current) {
      const given = body?.currentPassword ?? "";
      if (!given) return c.json({ error: "请输入当前密码" }, 400);
      if (!(await verifyPassword(given, current))) return c.json({ error: "当前密码不正确" }, 403);
    }
    try {
      setUserPassword(id.user.id, await hashPassword(body!.newPassword!));
    } catch (err) {
      // 用户名在「能密码登录的账号」之间唯一：同名已被占用时 409，而不是 500
      if (isPasswordUsernameConflict(err)) return c.json({ error: PASSWORD_USERNAME_CONFLICT }, 409);
      throw err;
    }
    return c.json({ ok: true });
  });

  /** 本地模拟登录：只在非生产 + 显式开启时可用，用来验证多账号隔离与双 Bot 推送 */
  app.post("/api/auth/dev-login", async (c) => {
    if (!devMockEnabled || !["localhost", "127.0.0.1", "[::1]"].includes(new URL(c.req.url).hostname)) return c.json({ error: "本地模拟登录未开启" }, 403);
    const access = getAccessControl();
    if (!access.loginEnabled) return c.json({ error: "站点当前已关闭登录" }, 403);
    const body = (await c.req.json().catch(() => ({}))) as { preset?: string; trustLevel?: number; invite?: string };
    const preset = body.preset === "bob" ? "bob" : "alice";
    const linuxdoId = preset === "bob" ? 900002 : 900001;
    const username = preset === "bob" ? "bob_ld" : "alice_ld";
    const profile: LinuxdoProfile = {
      id: linuxdoId,
      username,
      name: preset === "bob" ? "测试账号 B" : "测试账号 A",
      avatar_url: null,
      trust_level: Number.isFinite(Number(body.trustLevel)) ? Number(body.trustLevel) : 3,
      active: true,
      silenced: false,
    };
    const existing = findUserByLinuxdoId(linuxdoId);
    if (existing) {
      if (existing.disabled === 1) return c.json({ error: "该测试账号已被停用" }, 403);
      upsertUser(profile, existing.invited_by_id ?? null);
      createSession(c, existing.id);
      return c.json({ ok: true, user: toAuthUser(existing) });
    }
    if (access.registrationMode === "closed") return c.json({ error: "站点当前已停止新用户注册" }, 403);
    const blocked = admissionBlocked();
    if (blocked) return c.json({ error: blocked }, 403);
    // 邀请码模式下，本地模拟登录也走真实准入：带码直接核销，没带码就发「待补码」凭证
    if (access.registrationMode === "invite") {
      const invite = (body.invite ?? "").trim();
      if (!invite) {
        setCookie(c, PENDING_COOKIE, signToken({ profile }, 600), {
          httpOnly: true,
          sameSite: "Lax",
          path: "/",
          secure: isSecureRequest(c),
          maxAge: 600,
        });
        return c.json({ ok: false, needInvite: true, message: "站点开启了邀请码注册，请填写邀请码完成注册" });
      }
      const row = upsertUser(profile, null);
      const redeemed = redeemInviteCode(invite, row.id);
      if (!redeemed.ok) {
        run("DELETE FROM users WHERE id = ?", row.id);
        return c.json({ ok: false, needInvite: true, error: redeemed.error });
      }
      createSession(c, row.id);
      return c.json({ ok: true, user: toAuthUser(row) });
    }
    const row = upsertUser(profile, null);
    createSession(c, row.id);
    return c.json({ ok: true, user: toAuthUser(row) });
  });

  /** 个人 RSS Token 重置 */
  app.post("/api/me/rss-token/reset", (c) => {
    const id = identityOf(c);
    if (!id.user) return c.json({ error: "需要登录" }, 401);
    if (id.personalSuspended) return c.json({ error: "站点已暂停个人功能" }, 403);
    const token = randomToken(24);
    run("UPDATE users SET rss_token = ? WHERE id = ?", token, id.user.id);
    return c.json({ ok: true, rssToken: token });
  });
}

/** 按 rss_token 反查用户（RSS 用，不走 Cookie） */
export function userByRssToken(token: string): AuthUser | null {
  if (!token || token.length < 8) return null;
  const row = get<UserRow>("SELECT * FROM users WHERE rss_token = ?", token);
  if (!row || row.disabled === 1) return null;
  return toAuthUser(row);
}

export function sessionCount(): number {
  return get<{ n: number }>("SELECT COUNT(*) AS n FROM sessions WHERE expires_at > ?", new Date().toISOString())?.n ?? 0;
}

export function purgeExpiredSessions(): number {
  const res = run("DELETE FROM sessions WHERE expires_at <= ?", new Date().toISOString());
  return Number(res.changes);
}

/** 个人状态批量读取：列表接口一次查完，避免逐条 N+1 */
export function loadUserStates(
  userId: number,
  itemIds: readonly number[],
): Map<number, { hidden: boolean; starred: boolean; liked: boolean; read: boolean; opened: boolean }> {
  const out = new Map<number, { hidden: boolean; starred: boolean; liked: boolean; read: boolean; opened: boolean }>();
  if (!userId || !itemIds.length) return out;
  const ph = itemIds.map(() => "?").join(",");
  const rows = all<{ item_id: number; hidden: number; starred: number; liked: number; read_at: string | null; opened_at: string | null }>(
    `SELECT item_id, hidden, starred, liked, read_at, opened_at FROM user_item_states WHERE user_id = ? AND item_id IN (${ph})`,
    userId,
    ...itemIds,
  );
  for (const r of rows) {
    out.set(r.item_id, {
      hidden: r.hidden === 1,
      starred: r.starred === 1,
      liked: r.liked === 1,
      read: Boolean(r.read_at),
      opened: Boolean(r.opened_at),
    });
  }
  return out;
}
