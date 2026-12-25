import type { Hono } from "hono";
import {
  CHANNEL_LOCKED_CODE,
  ChannelLockedError,
  DEFAULT_SETTINGS,
  PRESET_NOISE_PATTERNS,
  all,
  applyPreferencePatch,
  applyUserStates,
  broadcastNoticeToUser,
  buildPreferenceProfile,
  compileRule,
  config,
  createUserBotToken,
  dbRevision,
  detectTelegramChatIds,
  flushUserBatches,
  get,
  getUserPushConfig,
  identityOf,
  isQuietNow,
  jsonObject,
  limitUserAction,
  listUserBotTokens,
  parseExposureRequest,
  previewUserPush,
  recordUserExposure,
  resolveUserBotToken,
  revokeUserBotToken,
  rotateUserBotToken,
  ruleSetOf,
  run,
  saveUserPushConfigWithReceipt,
  sendTelegramToUser,
  serializePreferenceProfile,
  shape,
  siteMode,
  tx,
  upsertUserState,
  userPushLogs,
  userPushStats,
} from "./shared.ts";
import type {
  BlockRule,
} from "./shared.ts";

/** 公开站登录用户个人接口（/api/me/*）。 */
export function registerMeRoutes(app: Hono) {
  /* ================================================================== *
   * 公开站：登录用户个人接口（/api/me/*）
   * 与自建站的全局接口严格分开：这里只读写当前用户自己的数据。
   * ================================================================== */

  const currentUserId = (c: any): number => {
    const id = identityOf(c);
    if (!id.user) throw new Error("需要登录");
    return id.user.id;
  };



  app.patch("/api/me/items/:id", async (c) => {
    const userId = currentUserId(c);
    const itemId = Number(c.req.param("id"));
    if (!Number.isFinite(itemId)) return c.json({ error: "bad id" }, 400);
    // P2-6：先确认条目存在，再写。upsertUserState 的 INSERT 带 item_id 外键，
    // 以前是「先写后查」：不存在的 id 直接抛 FK 违例，未捕获就是 500，
    // 调用方既不知道是「条目没了」还是「服务端炸了」。现在先查后写，稳定返回 404。
    if (!get("SELECT id FROM items WHERE id = ?", itemId)) return c.json({ error: "not found" }, 404);
    const body = await jsonObject<{ starred?: boolean; liked?: boolean; status?: string; read?: boolean; opened?: boolean }>(c);
    const patch: { hidden?: boolean; starred?: boolean; liked?: boolean; read?: boolean; opened?: boolean } = {};
    if (typeof body.starred === "boolean") patch.starred = body.starred;
    if (typeof body.liked === "boolean") patch.liked = body.liked;
    if (typeof body.read === "boolean") patch.read = body.read;
    if (body.opened === true) patch.opened = true;
    if (body.status === "ignored") patch.hidden = true;
    else if (body.status === "active") patch.hidden = false;
    if (!Object.keys(patch).length) return c.json({ error: "nothing to update" }, 400);
    upsertUserState(userId, itemId, patch);
    // 写响应只回调用方自己的状态字段（审查必改第 8 条）：以前回整条 shape(row) + applyUserStates，
    // 于是「列表/详情里根本看不到这条」（软删、非 active、隐藏分类）的人也能从 PATCH 200 里读到全文。
    const state = get<{ hidden: number; starred: number; liked: number; read_at: string | null; opened_at: string | null }>(
      "SELECT hidden, starred, liked, read_at, opened_at FROM user_item_states WHERE user_id = ? AND item_id = ?",
      userId,
      itemId,
    );
    return c.json({
      ok: true,
      id: itemId,
      starred: state?.starred === 1,
      liked: state?.liked === 1,
      read: Boolean(state?.read_at),
      opened: Boolean(state?.opened_at),
      hidden: state?.hidden === 1,
    });
  });

  app.post("/api/me/items/batch", async (c) => {
    const userId = currentUserId(c);
    const body = await jsonObject<{ ids?: unknown; action?: unknown }>(c);
    if (!Array.isArray(body.ids) || !body.ids.length || typeof body.action !== "string" || !body.action) {
      return c.json({ error: "ids 与 action 必填" }, 400);
    }
    // P2-6：以前超限是 `slice(0, 200)` 之后照常执行并回 updated:200 —— 调用方以为 250 条全生效，
    // 实际后 50 条静默丢弃。上限本身保持 200（前端一页最多几十条，够用），但超限必须显式报错。
    if (body.ids.length > 200) return c.json({ error: "单次最多 200 条" }, 400);
    const ids = body.ids.filter((n) => Number.isInteger(n));
    if (!ids.length) return c.json({ updated: 0 });
    // 动作白名单先判，避免「非法动作也开了事务」；语义与以前逐条 if/else 完全一致。
    const ACTIONS = ["read", "unread", "like", "unlike", "ignore", "restore"] as const;
    if (!(ACTIONS as readonly string[]).includes(body.action)) return c.json({ error: "unsupported action" }, 400);
    // P2-6：先做存在性检查，把「条目不存在」变成确定的 404，而不是写一半再抛 FK 违例 500。
    // 去重后再比：重复 id 会被 UPSERT 幂等吃掉，不能因此误判成「缺条目」。
    const unique = [...new Set(ids)];
    const known = new Set(
      all<{ id: number }>(`SELECT id FROM items WHERE id IN (${unique.map(() => "?").join(",")})`, ...unique).map((r) => r.id),
    );
    const missing = unique.filter((itemId) => !known.has(itemId));
    if (missing.length) {
      return c.json({ error: `条目不存在：${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " 等" : ""}`, missing: missing.length }, 404);
    }
    // P2-6：整体包进 tx()。以前逐条 upsert，中途抛错时前面几条已写入、后面一条没写，
    // 非原子且状态不可预测。现在要么全成，要么整体回滚。
    tx(() => {
      for (const itemId of ids) {
        if (body.action === "read") upsertUserState(userId, itemId, { read: true });
        else if (body.action === "unread") upsertUserState(userId, itemId, { read: false });
        else if (body.action === "like") upsertUserState(userId, itemId, { liked: true });
        else if (body.action === "unlike") upsertUserState(userId, itemId, { liked: false });
        else if (body.action === "ignore") upsertUserState(userId, itemId, { hidden: true });
        else if (body.action === "restore") upsertUserState(userId, itemId, { hidden: false });
      }
    });
    return c.json({ ok: true, updated: ids.length });
  });

  /** 访客在 localStorage 攒的偏好，登录后一键合并到账号 */
  app.post("/api/me/items/import-guest", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => null)) as {
      hidden?: number[];
      starred?: number[];
      read?: number[];
      blocked?: string[];
    } | null;
    if (!body) return c.json({ error: "invalid json" }, 400);
    if ([body.hidden, body.starred, body.read].some((arr) => Array.isArray(arr) && arr.length > 500)) {
      return c.json({ error: "单次最多合并每类 500 条偏好；本机数据未清除" }, 400);
    }
    const patterns = Array.isArray(body.blocked) ? [...new Set(body.blocked.filter((s): s is string => typeof s === "string").map((s) => s.trim()).filter(Boolean))] : [];
    if (patterns.length > 100 || patterns.some((s) => s.length > 80)) return c.json({ error: "屏蔽词最多 100 条，每条不超过 80 字" }, 400);
    const ownPatterns = new Set(all<{ pattern: string }>("SELECT pattern FROM user_block_rules WHERE user_id = ?", userId).map((r) => r.pattern));
    if (ownPatterns.size + patterns.filter((s) => !ownPatterns.has(s)).length > 100) return c.json({ error: "合并后屏蔽规则超过 100 条，请先整理规则" }, 400);
    const clean = (arr: unknown): number[] =>
      Array.isArray(arr) ? arr.filter((n): n is number => Number.isInteger(n) && n > 0).slice(0, 500) : [];
    // 存在性检查（与 /api/me/items/batch 同口径）：upsertUserState 的 INSERT 带 item_id 外键，
    // 客户端 localStorage 里的旧 id 早已被 retention 清掉时，以前会在 tx 里抛 FK 违例 →
    // 未捕获的 500（审查 R3-probe：import-guest 含不存在 id 返回 500）。
    // 这里去重后整批检查：本机数据只要有一条过期就明确 400 并说明，让前端提示「清理本机偏好后重试」，
    // 而不是把 500 当网络错误、反复重试同一份脏数据。
    const known = new Set(
      all<{ id: number }>(
        `SELECT id FROM items WHERE id IN (${[...new Set([...clean(body.hidden), ...clean(body.starred), ...clean(body.read)])].map(() => "?").join(",") || "NULL"})`,
        ...[...new Set([...clean(body.hidden), ...clean(body.starred), ...clean(body.read)])],
      ).map((r) => r.id),
    );
    const stale = [...new Set([...clean(body.hidden), ...clean(body.starred), ...clean(body.read)])].filter((id) => !known.has(id));
    if (stale.length) {
      return c.json(
        {
          error: `有 ${stale.length} 条本机偏好对应的条目已不存在（可能已被清理）：${stale.slice(0, 5).join(", ")}${stale.length > 5 ? " 等" : ""}。请清除本机偏好后重试`,
          stale: stale.length,
        },
        400,
      );
    }
    let imported = 0;
    tx(() => {
      for (const id of clean(body.hidden)) { upsertUserState(userId, id, { hidden: true }); imported += 1; }
      for (const id of clean(body.starred)) { upsertUserState(userId, id, { starred: true }); imported += 1; }
      for (const id of clean(body.read)) { upsertUserState(userId, id, { read: true }); imported += 1; }
      for (const pattern of patterns) run(
        "INSERT INTO user_block_rules(user_id, pattern, mode, scope, enabled, created_at) VALUES(?, ?, 'keyword', 'all', 1, ?) ON CONFLICT(user_id, pattern, scope) DO UPDATE SET enabled = 1, mode = 'keyword'",
        userId, pattern, new Date().toISOString(),
      );
    });
    return c.json({ ok: true, imported });
  });

  app.get("/api/me/overview", (c) => {
    const userId = currentUserId(c);
    const id = identityOf(c);
    const totals = get<{ starred: number; hidden: number; read: number }>(
      "SELECT SUM(starred) AS starred, SUM(hidden) AS hidden, SUM(CASE WHEN read_at IS NOT NULL THEN 1 ELSE 0 END) AS read FROM user_item_states WHERE user_id = ?",
      userId,
    );
    return c.json({
      user: id.user,
      totals: {
        starred: totals?.starred ?? 0,
        hidden: totals?.hidden ?? 0,
        read: totals?.read ?? 0,
      },
      push: userPushStats(userId),
      blockRules: get<{ n: number }>("SELECT COUNT(*) AS n FROM user_block_rules WHERE user_id = ? AND enabled = 1", userId)?.n ?? 0,
      subscriptions: get<{ n: number }>("SELECT COUNT(*) AS n FROM user_subscriptions WHERE user_id = ?", userId)?.n ?? 0,
    });
  });

  app.get("/api/me/preferences", (c) => {
    const userId = currentUserId(c);
    const profile = buildPreferenceProfile(userId, Date.now(), siteMode === "selfhost");
    return c.json(serializePreferenceProfile(profile));
  });

  app.patch("/api/me/preferences", async (c) => {
    const userId = currentUserId(c);
    const body = await jsonObject<{ overrides?: unknown; resetManual?: unknown; resetAuto?: unknown; replaceAll?: unknown }>(c);
    const result = applyPreferencePatch(userId, body, siteMode === "selfhost");
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json(result.data);
  });

  app.post("/api/me/exposures", async (c) => {
    const userId = currentUserId(c);
    const body = await jsonObject<{ itemIds?: unknown; item_ids?: unknown; source?: unknown; kind?: unknown }>(c);
    const parsed = parseExposureRequest(body, "web");
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const res = recordUserExposure(userId, parsed.source, parsed.itemIds, { activeOnly: siteMode === "public" });
    return c.json({ ok: true, recorded: res.recorded, skipped: res.skipped });
  });

  /* ---- 个人屏蔽词 ---- */
  const userBlockRuleStatsCache = new Map<string, { enriched: Array<Omit<BlockRule, "enabled"> & { enabled: boolean; hits: number }>; totalBlocked: number }>();
  const USER_BLOCK_STATS_CACHE_MAX = 256;

  app.get("/api/me/block-rules", (c) => {
    const userId = currentUserId(c);
    const rules = all<BlockRule>(
      "SELECT id, pattern, mode, scope, enabled, created_at FROM user_block_rules WHERE user_id = ? ORDER BY id DESC",
      userId,
    );
    const rulesSig = rules.map((r) => `${r.id}:${r.enabled}:${r.mode}:${r.scope}:${r.pattern}`).join("|");
    const cacheKey = `${userId}:${dbRevision()}:${rulesSig}`;
    let stats = userBlockRuleStatsCache.get(cacheKey);
    if (!stats) {
      const activeItems = all<{ id: number; source_id: string; title: string; summary: string | null }>(
        "SELECT id, source_id, title, summary FROM items WHERE status = 'active' AND deleted_at IS NULL",
      );
      const compiled = rules.map((r) => ({
        rule: r,
        active: r.enabled === 1 && r.mode !== "regex",
        matcher: r.mode === "regex" ? () => false : compileRule(r),
        hits: 0,
      }));
      let totalBlocked = 0;
      for (const it of activeItems) {
        const text = it.title + " " + (it.summary ?? "");
        let itemBlocked = false;
        for (const entry of compiled) {
          if (entry.matcher(text, it.source_id)) {
            entry.hits += 1;
            if (entry.active) itemBlocked = true;
          }
        }
        if (itemBlocked) totalBlocked += 1;
      }
      stats = {
        enriched: compiled.map(({ rule, active, hits }) => ({ ...rule, enabled: active, hits })),
        totalBlocked,
      };
      if (userBlockRuleStatsCache.size >= USER_BLOCK_STATS_CACHE_MAX) userBlockRuleStatsCache.clear();
      userBlockRuleStatsCache.set(cacheKey, stats);
    }
    const cfg = getUserPushConfig(userId);
    return c.json({ rules: stats.enriched, totalBlocked: stats.totalBlocked, presets: PRESET_NOISE_PATTERNS, useGlobalBlocks: cfg.useGlobalBlocks });
  });

  app.post("/api/me/block-rules", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => null)) as {
      pattern?: string;
      mode?: string;
      scope?: string;
      presets?: boolean;
    } | null;
    const now = new Date().toISOString();
    if (body?.presets) {
      const count = get<{ n: number }>("SELECT COUNT(*) AS n FROM user_block_rules WHERE user_id = ?", userId)?.n ?? 0;
      const additional = PRESET_NOISE_PATTERNS.filter((pr) => !get("SELECT id FROM user_block_rules WHERE user_id = ? AND pattern = ? AND scope = ?", userId, pr.pattern, pr.scope)).length;
      if (count + additional > 100) return c.json({ error: "导入后超过 100 条规则，请先删除不用的规则" }, 400);
      for (const pr of PRESET_NOISE_PATTERNS) {
        run(
          "INSERT INTO user_block_rules (user_id, pattern, mode, scope, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(user_id, pattern, scope) DO UPDATE SET enabled = 1",
          userId, pr.pattern, pr.mode, pr.scope, now,
        );
      }
      return c.json({ ok: true, added: PRESET_NOISE_PATTERNS.length });
    }
    const pattern = (body?.pattern ?? "").trim();
    if (!pattern || pattern.length > 80) return c.json({ error: "pattern 必填且不超过 80 字" }, 400);
    if (body?.mode === "regex") return c.json({ error: "个人屏蔽仅支持关键词，不支持正则表达式" }, 400);
    const mode = "keyword";
    const existing = get("SELECT id FROM user_block_rules WHERE user_id = ? AND pattern = ? AND scope = ?", userId, pattern, body?.scope ?? "all");
    if (!existing && (get<{ n: number }>("SELECT COUNT(*) AS n FROM user_block_rules WHERE user_id = ?", userId)?.n ?? 0) >= 100) {
      return c.json({ error: "个人屏蔽规则最多 100 条，请先删除不用的规则" }, 400);
    }
    const scope = (body?.scope ?? "all").trim() || "all";
    run(
      "INSERT INTO user_block_rules (user_id, pattern, mode, scope, enabled, created_at) VALUES (?, ?, ?, ?, 1, ?) ON CONFLICT(user_id, pattern, scope) DO UPDATE SET mode = excluded.mode, enabled = 1",
      userId, pattern, mode, scope, now,
    );
    return c.json({ ok: true });
  });

  app.patch("/api/me/block-rules/:id", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => ({}))) as { enabled?: boolean };
    if (typeof body.enabled !== "boolean") return c.json({ error: "enabled required" }, 400);
    if (body.enabled && get<{ mode: string }>("SELECT mode FROM user_block_rules WHERE id = ? AND user_id = ?", Number(c.req.param("id")), userId)?.mode === "regex") {
      return c.json({ error: "个人正则规则已停用，请改成关键词" }, 400);
    }
    run("UPDATE user_block_rules SET enabled = ? WHERE id = ? AND user_id = ?", body.enabled ? 1 : 0, Number(c.req.param("id")), userId);
    return c.json({ ok: true });
  });

  app.delete("/api/me/block-rules/:id", (c) => {
    const userId = currentUserId(c);
    run("DELETE FROM user_block_rules WHERE id = ? AND user_id = ?", Number(c.req.param("id")), userId);
    return c.json({ ok: true });
  });

  /* ---- 个人关注词 ---- */
  app.get("/api/me/subscriptions", (c) => {
    const userId = currentUserId(c);
    const rows = all<{ id: number; keyword: string; created_at: string; last_hit_at: string | null }>(
      "SELECT id, keyword, created_at, last_hit_at FROM user_subscriptions WHERE user_id = ? ORDER BY keyword",
      userId,
    );
    const hits = get<{ n: number }>("SELECT COUNT(*) AS n FROM items WHERE status = 'active'")?.n ?? 0;
    return c.json({ subscriptions: rows, activeItems: hits });
  });

  app.post("/api/me/subscriptions", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => null)) as { keyword?: string } | null;
    const keyword = (body?.keyword ?? "").trim();
    if (!keyword || keyword.length > 40) return c.json({ error: "keyword 必填且不超过 40 字" }, 400);
    if ((get<{ n: number }>("SELECT COUNT(*) AS n FROM user_subscriptions WHERE user_id = ?", userId)?.n ?? 0) >= 100 &&
        !get("SELECT id FROM user_subscriptions WHERE user_id = ? AND keyword = ?", userId, keyword)) {
      return c.json({ error: "个人关注词最多 100 个" }, 400);
    }
    run(
      "INSERT INTO user_subscriptions (user_id, keyword, created_at) VALUES (?, ?, ?) ON CONFLICT(user_id, keyword) DO NOTHING",
      userId, keyword, new Date().toISOString(),
    );
    const rows = all<{ id: number; keyword: string; created_at: string; last_hit_at: string | null }>(
      "SELECT id, keyword, created_at, last_hit_at FROM user_subscriptions WHERE user_id = ? ORDER BY keyword",
      userId,
    );
    return c.json({ subscriptions: rows });
  });

  app.delete("/api/me/subscriptions/:id", (c) => {
    const userId = currentUserId(c);
    run("DELETE FROM user_subscriptions WHERE id = ? AND user_id = ?", Number(c.req.param("id")), userId);
    const rows = all<{ id: number; keyword: string; created_at: string; last_hit_at: string | null }>(
      "SELECT id, keyword, created_at, last_hit_at FROM user_subscriptions WHERE user_id = ? ORDER BY keyword",
      userId,
    );
    return c.json({ subscriptions: rows });
  });

  /* ---- 个人 Telegram Bot 推送 ---- */
  app.get("/api/me/push", (c) => {
    const userId = currentUserId(c);
    const cfg = getUserPushConfig(userId);
    return c.json({
      config: cfg,
      settings: cfg.settings,
      defaults: DEFAULT_SETTINGS,
      stats: userPushStats(userId),
      quiet: isQuietNow(cfg.settings),
      channel: cfg.settings.deliverVia,
      // app 通道没有必填凭据（投递目标是该用户的在线长连接），恒为就绪
      ready: cfg.settings.deliverVia === "app"
        ? true
        : cfg.settings.deliverVia === "webhook"
          ? Boolean(cfg.settings.webhookUrl)
          : cfg.hasToken && Boolean(cfg.chatId),
      caps: { maxPerHour: config.userPushMaxPerHour, maxPerInstant: config.userPushMaxPerInstant },
    });
  });

  app.patch("/api/me/push", async (c) => {
    const userId = currentUserId(c);
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: "无效的请求体" }, 400);
    try {
      // adopted：本次请求是否真的从全站复制了五项规则（动作发生即 true，不看值有没有变）。
      // rules：复制后落库的实际值，客户端拿它回填界面，不用请求里的 raw。
      const { config: cfg, adopted } = saveUserPushConfigWithReceipt(userId, body as never);
      return c.json({
        config: cfg,
        settings: cfg.settings,
        adopted,
        rules: ruleSetOf(cfg.settings),
        stats: userPushStats(userId),
        quiet: isQuietNow(cfg.settings),
      });
    } catch (err) {
      // 通道被锁的拒绝带 code：App 靠它（而不是猜文案）决定是否替用户「关 → 切 → 再开」
      if (err instanceof ChannelLockedError) {
        return c.json({ error: err.message, code: CHANNEL_LOCKED_CODE }, 400);
      }
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/me/push/detect-chat", async (c) => {
    const userId = currentUserId(c);
    const limited = limitUserAction(c, userId, "detect");
    if (limited) return limited;
    const body = (await c.req.json().catch(() => ({}))) as { botToken?: string };
    let token = (body.botToken ?? "").trim();
    if (!token) {
      token = resolveUserBotToken(userId) ?? "";
      if (!token) return c.json({ error: "请先填写 Bot Token" }, 400);
    }
    if (!/^\d{5,}:[A-Za-z0-9_-]{20,}$/.test(token)) return c.json({ error: "Bot Token 格式不正确" }, 400);
    try {
      const chats = await detectTelegramChatIds(token);
      return c.json({ ok: true, chats });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.post("/api/me/push/test", async (c) => {
    const userId = currentUserId(c);
    const limited = limitUserAction(c, userId, "test");
    if (limited) return limited;
    const cfg = getUserPushConfig(userId);
    // app 通道没有可外发的端点：有在线连接就真投一帧 notice 证明链路通；
    // 没连接必须回 ok:false —— 否则前端会谎报「测试成功」。
    // 不用假 item 帧：用户点开会是坏链接。
    if (cfg.settings.deliverVia === "app") {
      const delivered = broadcastNoticeToUser(userId, "资源雷达测试消息");
      if (!delivered) {
        return c.json({ ok: false, channel: "app", error: "App 当前没有在线连接，请先打开 App" });
      }
      return c.json({ ok: true, channel: "app", delivered });
    }
    const viaWebhook = cfg.settings.deliverVia === "webhook";
    if (viaWebhook ? !cfg.settings.webhookUrl : !cfg.hasToken || !cfg.chatId)
      return c.json({ error: viaWebhook ? "请先保存 webhook 地址" : "请先保存 Bot Token 与 Chat ID" }, 400);
    try {
      await sendTelegramToUser(userId, "🛰 资源雷达 · 个人推送测试消息\n" + new Date().toLocaleString("zh-CN"));
      return c.json({ ok: true, channel: cfg.settings.deliverVia });
    } catch (err) {
      return c.json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  });

  app.get("/api/me/push/preview", (c) => {
    const userId = currentUserId(c);
    return c.json(previewUserPush(userId, Math.min(Math.max(Number(c.req.query("limit") ?? 6), 1), 12)));
  });

  app.post("/api/me/push/flush", async (c) => {
    const userId = currentUserId(c);
    const limited = limitUserAction(c, userId, "flush");
    if (limited) return limited;
    const sent = await flushUserBatches(true, userId);
    return c.json({ ok: true, sent, queued: userPushStats(userId).queued });
  });

  app.get("/api/me/push/log", (c) => {
    const userId = currentUserId(c);
    const limit = Math.min(Math.max(Number(c.req.query("limit") ?? 30), 1), 100);
    return c.json({ logs: userPushLogs(userId, limit) });
  });

  /* ---- 个人 Bot token 自助管理：/api/me/* 已由中间件强制登录 + personalSuspended 拦截 ---- */
  app.get("/api/me/bot-tokens", (c) => {
    const userId = currentUserId(c);
    const limited = limitUserAction(c, userId, "bot-tokens-list", 60, 60_000);
    if (limited) return limited;
    return c.json({ tokens: listUserBotTokens(userId) });
  });

  app.post("/api/me/bot-tokens", async (c) => {
    const userId = currentUserId(c);
    const limited = limitUserAction(c, userId, "bot-tokens-write", 10, 60_000);
    if (limited) return limited;
    const body = await jsonObject<{ name?: string }>(c);
    const created = createUserBotToken(typeof body.name === "string" ? body.name : "", userId);
    if (!created.ok) {
      return c.json({ error: `每个用户最多保留 ${created.limit} 个有效 Bot token，请先撤销不用的凭证`, limit: created.limit }, 409);
    }
    // 明文只在这一次响应里出现；之后列表只能看到掩码。
    return c.json({ token: created.token, view: created.view }, 201);
  });

  app.post("/api/me/bot-tokens/:id/rotate", (c) => {
    const userId = currentUserId(c);
    const limited = limitUserAction(c, userId, "bot-tokens-write", 10, 60_000);
    if (limited) return limited;
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "凭证 id 无效" }, 400);
    const rotated = rotateUserBotToken(id, userId);
    if (!rotated) return c.json({ error: "凭证不存在或已撤销" }, 404);
    return c.json({ token: rotated.token, view: rotated.view });
  });

  app.post("/api/me/bot-tokens/:id/revoke", (c) => {
    const userId = currentUserId(c);
    const limited = limitUserAction(c, userId, "bot-tokens-write", 10, 60_000);
    if (limited) return limited;
    const id = Number(c.req.param("id"));
    if (!Number.isInteger(id) || id <= 0) return c.json({ error: "凭证 id 无效" }, 400);
    if (!revokeUserBotToken(id, userId)) return c.json({ error: "凭证不存在或已撤销" }, 404);
    return c.json({ ok: true });
  });
}
