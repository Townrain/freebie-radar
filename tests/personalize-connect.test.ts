import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Hono } from "hono";

/**
 * 个性化全链路闭环测试（PR 1 + PR 2）：
 *   1. v60 迁移（user_exposures / user_preference_overrides / bot_tokens.user_id）与保留策略清理；
 *   2. 独立曝光表 user_exposures 驱动贝叶斯画像，不污染 user_push_logs 与 maxPerHour 统计；
 *   3. 自建站 push_log 与多曝光源合并（不再因 1 条 user_push_logs 切断历史 digests 回落）；
 *   4. 可选手动分类微调（冷启动立即生效 + 与自动贝叶斯叠乘钳制 + 重置回纯自动）；
 *   5. GET /api/items?sort=score&personal=1 透出 personalScore / personalMultiplier / personal 元数据，
 *      且绝不修改 items.score 原始分；
 *   6. /api/self/preferences、/api/self/exposures 与 /api/me/* 读写与校验；
 *   7. 个人 Bot 契约：bot_tokens.user_id 绑定、GET /api/bot/items?sort=score&personal=1、
 *      POST /api/bot/exposures、GET /api/bot/preferences、POST /api/bot/feedback；
 *   8. 自建站每日精选 pickDaily 自动承接个性化排序。
 */

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "test-admin";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { registerApi } = await import("../src/server/routes.ts");
const {
  buildPreferenceProfile,
  clearPersonalizeCache,
  COMBINED_MAX_MULTIPLIER,
  COMBINED_MIN_MULTIPLIER,
  loadManualOverrides,
  MANUAL_MAX_MULTIPLIER,
  MANUAL_MIN_MULTIPLIER,
  recordUserExposure,
  reorderWithPreference,
  resetManualOverrides,
  saveManualOverrides,
  scoreItemMultiplier,
  SELFHOST_USER_ID,
} = await import("../src/server/personalize.ts");
const { DEFAULT_RETENTION, cleanupTables, runCleanup } = await import("../src/server/retention.ts");
const { createBotToken, listBotTokens, updateBotTokenUser } = await import("../src/server/bot-token.ts");
const { DEFAULT_SETTINGS, savePushSettings } = await import("../src/server/push.ts");
const { userPushStats } = await import("../src/server/user-push.ts");
const { pickDaily } = await import("../src/server/digest.ts");
const { getAccessControl, saveAccessControl, setUserDisabled } = await import("../src/server/access.ts");

const DAY = 86_400_000;
const app = new Hono();

before(() => {
  db.migrate();
  registerApi(app, {});
});

beforeEach(() => {
  db.run("DELETE FROM items");
  db.run("DELETE FROM digests");
  db.run("DELETE FROM push_log");
  db.run("DELETE FROM user_push_logs");
  db.run("DELETE FROM user_push_deliveries");
  db.run("DELETE FROM user_exposures");
  db.run("DELETE FROM user_preference_overrides");
  db.run("DELETE FROM user_item_states");
  db.run("DELETE FROM sessions");
  db.run("DELETE FROM users");
  db.run("DELETE FROM bot_tokens");
  db.run("DELETE FROM block_rules");
  db.run("DELETE FROM blocked_items");
  savePushSettings({ ...DEFAULT_SETTINGS, aiFallbackMode: "ignore_ai", kinds: ["freebie"], obtainModes: ["free"] });
  clearPersonalizeCache();
});

after(() => {
  db.closeDb();
});

let seq = 0;
function insertItem(patch: {
  category?: string;
  kind?: string;
  obtain?: string;
  score?: number;
  title?: string;
  sourceId?: string;
  daysAgo?: number;
  status?: string;
  ignoredBy?: string | null;
} = {}): number {
  seq += 1;
  const ts = new Date(Date.now() - (patch.daysAgo ?? 0) * DAY).toISOString();
  db.run(
    `INSERT INTO items
       (source_id, external_id, url, url_key, title, title_key, category, kind, obtain, score,
        codes, price, is_free, ai, ai_keep, status, ignored_by, published_at, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, 1, ?, 1, ?, ?, ?, ?, ?)`,
    patch.sourceId ?? "test-src",
    `pc-ext-${seq}`,
    `https://example.com/pc/${seq}`,
    `example.com/pc/${seq}`,
    patch.title ?? `UniqueResource${seq} Free Offer`,
    `tk-pc-${seq}`,
    patch.category ?? "ai",
    patch.kind ?? "freebie",
    patch.obtain ?? "free",
    patch.score ?? 80,
    JSON.stringify({ keep: true, reason: `Reason ${seq}` }),
    patch.status ?? "active",
    patch.ignoredBy ?? null,
    ts,
    ts,
    ts,
  );
  return Number((db.get<{ id: number }>("SELECT last_insert_rowid() AS id") as { id: number }).id);
}

function makeUser(username = "tester"): { userId: number; cookie: string } {
  seq += 1;
  const now = new Date().toISOString();
  const res = db.run(
    "INSERT INTO users (linuxdo_id, username, rss_token, disabled, created_at, last_login_at) VALUES (?, ?, ?, 0, ?, ?)",
    880_000 + seq,
    `${username}-${seq}`,
    `rss-pc-${seq}`,
    now,
    now,
  );
  const userId = Number(res.lastInsertRowid);
  const sid = `sess-pc-${seq}`;
  db.run(
    "INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    sid,
    userId,
    new Date(Date.now() + DAY).toISOString(),
    now,
  );
  return { userId, cookie: `radar_session=${sid}` };
}

const adminHeaders = { authorization: "Bearer test-admin", "content-type": "application/json" };

/* ---------------- 1. 独立曝光表 + 保留策略 + 不污染推送配额 ---------------- */

test("独立曝光表 user_exposures 驱动画像且不污染 userPushStats，并受保留策略清理", () => {
  const { userId } = makeUser("exp-user");
  const aiIds = Array.from({ length: 12 }, () => insertItem({ category: "ai", score: 85 }));
  const gameIds = Array.from({ length: 12 }, () => insertItem({ category: "game", score: 90 }));

  const rec = recordUserExposure(userId, "bot_daily", [...aiIds, ...gameIds]);
  assert.equal(rec.recorded, 24);
  for (const id of aiIds.slice(0, 6)) {
    db.run(
      "INSERT INTO user_item_states (user_id, item_id, starred, starred_at, updated_at) VALUES (?, ?, 1, ?, ?)",
      userId,
      id,
      new Date().toISOString(),
      new Date().toISOString(),
    );
  }

  // 不碰 user_push_logs，个人推送每小时额度与统计保持 0
  const stats = userPushStats(userId);
  assert.equal(stats.sentLastHour, 0);
  assert.equal(stats.totalSent, 0);

  // 但个性化画像已凭 user_exposures 激活
  const profile = buildPreferenceProfile(userId, Date.now(), false);
  assert.equal(profile.active, true);
  assert.equal(profile.bayesianActive, true);
  assert.equal(profile.meta.exposureCount, 24);
  assert.ok((profile.categoryMultipliers.get("ai") ?? 1) > 1);
  assert.ok((profile.categoryMultipliers.get("game") ?? 1) < 1);

  // 保留策略覆盖 user_exposures，过期行被清理，新鲜行保留；且与 pushLogDays 解耦
  assert.ok(cleanupTables().includes("user_exposures"));
  recordUserExposure(userId, "web", [aiIds[0]!], new Date(Date.now() - 10 * DAY).toISOString());
  recordUserExposure(userId, "web", [aiIds[1]!], new Date(Date.now() - 90 * DAY).toISOString());
  db.run(
    "INSERT INTO user_push_logs (user_id, kind, item_ids, text, count, ok, created_at) VALUES (?, 'instant', ?, '', 1, 1, ?)",
    userId,
    JSON.stringify([aiIds[0]]),
    new Date(Date.now() - 10 * DAY).toISOString(),
  );
  // P2-3：把 pushLogDays 调成 1 天只删 10 天前的推送日志，不误删 10 天前的画像曝光（仍按 exposureDays=60）
  const report = runCleanup({ ...DEFAULT_RETENTION, pushLogDays: 1, exposureDays: 60 }, false);
  assert.equal(report.deleted["个人推送日志"], 1);
  assert.equal(report.deleted["个性化曝光记录"], 1, "只应删除超过 exposureDays=60 的 90 天旧曝光");
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_exposures")!.n, 2, "当天与 10 天前曝光均应保留");
});

test("自建站：push_log(ok=1) 纳入曝光，且已登录用户有 1 条 user_push_logs 时不丢弃历史 digests", () => {
  const { userId } = makeUser("sh-merge");
  const aiIds = Array.from({ length: 12 }, () => insertItem({ category: "ai", score: 82 }));
  const gameIds = Array.from({ length: 12 }, () => insertItem({ category: "game", score: 88 }));
  const now = new Date().toISOString();

  // 1) push_log(ok=1) 可直接为自建站长哨兵提供曝光；ok=0 不计入
  db.run(
    "INSERT INTO push_log (kind, item_ids, text, count, ok, created_at) VALUES ('batch', ?, '', ?, 1, ?)",
    JSON.stringify([...aiIds, ...gameIds]),
    24,
    now,
  );
  for (const id of aiIds.slice(0, 6)) {
    db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", now, id);
  }
  const shProfile = buildPreferenceProfile(SELFHOST_USER_ID, Date.now(), true);
  assert.equal(shProfile.bayesianActive, true);
  assert.ok((shProfile.categoryMultipliers.get("ai") ?? 1) > 1);

  // 2) 自建站已登录用户只有 1 条 1-item user_push_logs 时，必须仍并入 digests/push_log，不能退化冷启动
  db.run(
    "INSERT INTO user_push_logs (user_id, kind, item_ids, text, count, ok, created_at) VALUES (?, 'instant', ?, '', 1, 1, ?)",
    userId,
    JSON.stringify([aiIds[0]]),
    now,
  );
  const loggedProfile = buildPreferenceProfile(userId, Date.now(), true);
  assert.equal(loggedProfile.bayesianActive, true);
  assert.ok(loggedProfile.meta.exposureCount >= 24);
});

/* ---------------- 2. 手动分类微调（冷启动 + 叠加自动 + 钳制 + 重置） ---------------- */

test("手动微调：冷启动期立即生效；与自动贝叶斯叠乘并钳制；重置后回纯自动", () => {
  // 冷启动（0 曝光）下设置手动微调：立即激活（reason = manual_only）
  saveManualOverrides(SELFHOST_USER_ID, { ai: 1.25, game: 0.75, cloud: 9.99, goods: 0.1 });
  const loaded = loadManualOverrides(SELFHOST_USER_ID);
  assert.equal(loaded.get("ai"), 1.25);
  assert.equal(loaded.get("game"), 0.75);
  assert.equal(loaded.get("cloud"), MANUAL_MAX_MULTIPLIER);
  assert.equal(loaded.get("goods"), MANUAL_MIN_MULTIPLIER);

  const coldProfile = buildPreferenceProfile(SELFHOST_USER_ID, Date.now(), true);
  assert.equal(coldProfile.active, true);
  assert.equal(coldProfile.bayesianActive, false);
  assert.equal(coldProfile.meta.reason, "manual_only");
  assert.equal(scoreItemMultiplier(coldProfile, { category: "ai" }), 1.25);
  assert.equal(scoreItemMultiplier(coldProfile, { category: "game" }), 0.75);
  assert.equal(scoreItemMultiplier(coldProfile, { category: "dev" }), 1);

  // 加入足够曝光与收藏使自动贝叶斯也激活，验证 auto × manual 叠加且受 COMBINED 上下限钳制
  const aiIds = Array.from({ length: 12 }, () => insertItem({ category: "ai", score: 85 }));
  const gameIds = Array.from({ length: 12 }, () => insertItem({ category: "game", score: 90 }));
  const now = new Date().toISOString();
  for (const id of aiIds) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", now, id);
  for (const id of gameIds) db.run("UPDATE items SET status = 'ignored', ignored_at = ?, ignored_by = 'user' WHERE id = ?", now, id);
  recordUserExposure(SELFHOST_USER_ID, "bot_daily", [...aiIds, ...gameIds]);

  const combinedProfile = buildPreferenceProfile(SELFHOST_USER_ID, Date.now(), true);
  assert.equal(combinedProfile.bayesianActive, true);
  assert.equal(combinedProfile.meta.reason, "ok");
  const aiMult = scoreItemMultiplier(combinedProfile, { category: "ai" });
  const gameMult = scoreItemMultiplier(combinedProfile, { category: "game" });
  const expectedAi = Math.min(
    COMBINED_MAX_MULTIPLIER,
    Math.max(COMBINED_MIN_MULTIPLIER, (combinedProfile.autoCategoryMultipliers.get("ai") ?? 1) * 1.25),
  );
  const expectedGame = Math.min(
    COMBINED_MAX_MULTIPLIER,
    Math.max(COMBINED_MIN_MULTIPLIER, (combinedProfile.autoCategoryMultipliers.get("game") ?? 1) * 0.75),
  );
  assert.ok(Math.abs(aiMult - expectedAi) < 1e-12, `AI 叠乘精确值应为 ${expectedAi}，实际 ${aiMult}`);
  assert.ok(Math.abs(gameMult - expectedGame) < 1e-12, `Game 叠乘精确值应为 ${expectedGame}，实际 ${gameMult}`);

  // 单一分类候选页：顺序不变，但 reorderWithPreference 仍忠实返回每条的加权分与倍率
  const singleCat = reorderWithPreference(
    [{ id: 1, category: "ai", score: 80 }, { id: 2, category: "ai", score: 70 }],
    combinedProfile,
    (x) => x,
  );
  assert.deepEqual(singleCat.map((e) => e.item.id), [1, 2]);
  assert.ok(singleCat[0]!.personalMultiplier > 1.2);
  assert.ok(singleCat[0]!.personalScore > 95);

  // 重置清空后回落纯自动
  resetManualOverrides(SELFHOST_USER_ID);
  const autoOnly = buildPreferenceProfile(SELFHOST_USER_ID, Date.now(), true);
  assert.equal(autoOnly.manualOverrides.size, 0);
  assert.equal(scoreItemMultiplier(autoOnly, { category: "ai" }), autoOnly.autoCategoryMultipliers.get("ai"));
});

/* ---------------- 3. /api/items 透出加权分与冷启动状态 + /api/self & /api/me ---------------- */

test("GET /api/items?sort=score&personal=1 透出加权分与状态元数据，且不修改原始 score", async () => {
  const aiId = insertItem({ category: "ai", score: 85, title: "AI Free API Credits 100" });
  const gameId = insertItem({ category: "game", score: 90, title: "Game Key Bundle 200" });

  // 1) 冷启动未激活时：带 personal=1 返回 personal.active=false 且不附加 personalScore
  const coldRes = await app.request("/api/items?sort=score&personal=1&merge=0&limit=10", {
    headers: { authorization: "Bearer test-admin" },
  });
  assert.equal(coldRes.status, 200);
  const coldBody = (await coldRes.json()) as {
    personal?: { active: boolean; reason: string; exposureCount: number; minExposures: number };
    items: Array<{ id: number; score: number; personalScore?: number; personalMultiplier?: number }>;
  };
  assert.equal(coldBody.personal?.active, false);
  assert.equal(coldBody.personal?.reason, "cold_start");
  assert.equal(coldBody.items[0]!.id, gameId, "未激活时按原始分 90 > 85 排序");
  assert.equal(coldBody.items[0]!.personalScore, undefined);

  // 2) 通过 /api/self/preferences 设置手动微调后，两路 merge=0 / merge=1 均返回加权分并重排
  const patchPref = await app.request("/api/self/preferences", {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ overrides: { ai: 1.2, game: 0.8 } }),
  });
  assert.equal(patchPref.status, 200);

  for (const merge of [0, 1]) {
    const res = await app.request(`/api/items?sort=score&personal=1&merge=${merge}&limit=10`, {
      headers: { authorization: "Bearer test-admin" },
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      personal?: { active: boolean; reason: string; manualCount: number };
      items: Array<{ id: number; score: number; personalScore?: number; personalMultiplier?: number }>;
    };
    assert.equal(body.personal?.active, true);
    assert.equal(body.personal?.manualCount, 2);
    assert.equal(body.items[0]!.id, aiId, `merge=${merge} 时 AI(85×1.2=102) 应排在 Game(90×0.8=72) 前面`);
    assert.equal(body.items[0]!.score, 85, "原始 score 绝不能被污染");
    assert.equal(body.items[0]!.personalScore, 102);
    assert.equal(body.items[0]!.personalMultiplier, 1.2);
    assert.equal(body.items[1]!.score, 90);
    assert.equal(body.items[1]!.personalScore, 72);
    assert.equal(body.items[1]!.personalMultiplier, 0.8);
  }

  // 3) 不带 personal=1 时不输出 personal* 字段（向后兼容）
  const plainRes = await app.request("/api/items?sort=score&merge=0&limit=10");
  const plainBody = (await plainRes.json()) as Record<string, unknown> & { items: Array<Record<string, unknown>> };
  assert.equal("personal" in plainBody, false);
  assert.equal("personalScore" in plainBody.items[0]!, false);
  assert.equal("personalMultiplier" in plainBody.items[0]!, false);
});

test("/api/self/* 与 /api/me/* 偏好与曝光端点完整读写与输入校验", async () => {
  const id1 = insertItem({ category: "ai", score: 85 });

  // 未带 ADMIN_TOKEN 时 /api/self/preferences 被 401 拦住
  const unauth = await app.request("/api/self/preferences");
  assert.equal(unauth.status, 401);

  // 非法分类被 400 拒绝
  const badCat = await app.request("/api/self/preferences", {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ overrides: { not_a_cat: 1.1 } }),
  });
  assert.equal(badCat.status, 400);

  // 正常写入 + 读取 + 上报网页曝光
  const saveRes = await app.request("/api/self/preferences", {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ overrides: { ai: 1.15 } }),
  });
  assert.equal(saveRes.status, 200);
  const getRes = await app.request("/api/self/preferences", { headers: { authorization: "Bearer test-admin" } });
  const snap = (await getRes.json()) as { manualOverrides: Record<string, number>; active: boolean };
  assert.equal(snap.active, true);
  assert.equal(snap.manualOverrides.ai, 1.15);

  const expRes = await app.request("/api/self/exposures", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ itemIds: [id1], source: "web" }),
  });
  assert.equal(expRes.status, 200);
  assert.equal(((await expRes.json()) as { recorded: number }).recorded, 1);

  // 已登录用户走 /api/me/*，与站长哨兵手动微调相互隔离
  const { cookie } = makeUser("me-pref");
  const meGetBefore = await app.request("/api/me/preferences", { headers: { cookie } });
  assert.equal(meGetBefore.status, 200);
  assert.deepEqual(((await meGetBefore.json()) as { manualOverrides: Record<string, number> }).manualOverrides, {});

  const mePatch = await app.request("/api/me/preferences", {
    method: "PATCH",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ overrides: { vps: 1.2 } }),
  });
  assert.equal(mePatch.status, 200);
  assert.equal(((await mePatch.json()) as { manualOverrides: Record<string, number> }).manualOverrides.vps, 1.2);

  const meExp = await app.request("/api/me/exposures", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ itemIds: [id1], source: "web" }),
  });
  assert.equal(meExp.status, 200);
});

/* ---------------- 4. 个人 Bot 个性化契约（items / exposures / preferences / feedback） ---------------- */

test("个人 Bot 契约：personal=1 加权重排、曝光上报、画像查询、反馈同步与 userId 绑定", async () => {
  const aiId = insertItem({ category: "ai", score: 85, title: "AI Compute Credits Alpha" });
  const gameId = insertItem({ category: "game", score: 92, title: "Steam Free Game Beta" });
  const aiClosed = insertItem({ category: "ai", score: 70, title: "AI Noise Item", status: "ignored", ignoredBy: "ai" });

  // 自建站默认不传 userId → 自动归属站长哨兵 0
  const bot = createBotToken("personal-bot");
  assert.equal(bot.view.userId, null);
  const auth = { authorization: `Bearer ${bot.token}`, "content-type": "application/json" };

  saveManualOverrides(SELFHOST_USER_ID, { ai: 1.2, game: 0.8 });

  // 1) GET /api/bot/items?sort=score&personal=1：按个性分重排并附带 personal_score / personal_multiplier
  const dailyRes = await app.request("/api/bot/items?limit=10&sort=score&personal=1", { headers: auth });
  assert.equal(dailyRes.status, 200);
  const dailyBody = (await dailyRes.json()) as {
    personal_active: boolean;
    items: Array<{ id: number; score: number; personal_score: number; personal_multiplier: number }>;
  };
  assert.equal(dailyBody.personal_active, true);
  assert.equal(dailyBody.items[0]!.id, aiId, "AI(85×1.2=102) 应排在 Game(92×0.8=73.6) 前面");
  assert.equal(dailyBody.items[0]!.score, 85);
  assert.equal(dailyBody.items[0]!.personal_score, 102);
  assert.equal(dailyBody.items[0]!.personal_multiplier, 1.2);
  assert.equal(dailyBody.items[1]!.id, gameId);
  assert.equal(dailyBody.items[1]!.personal_score, 73.6);

  // 2) GET /api/bot/items?personal=1（默认 sort=id）：保留 id 倒序游标语义，同时带上加权分
  const streamRes = await app.request("/api/bot/items?limit=10&personal=1", { headers: auth });
  const streamBody = (await streamRes.json()) as {
    items: Array<{ id: number; personal_score: number; personal_multiplier: number }>;
  };
  assert.equal(streamBody.items[0]!.id, gameId, "sort=id 时保持最新 id 在前");
  assert.equal(streamBody.items[0]!.personal_multiplier, 0.8);
  assert.equal(streamBody.items[1]!.id, aiId);
  assert.equal(streamBody.items[1]!.personal_multiplier, 1.2);

  // 3) POST /api/bot/exposures（兼容 snake_case item_ids）写入 user_exposures
  const expRes = await app.request("/api/bot/exposures", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ kind: "daily", item_ids: [aiId, gameId] }),
  });
  assert.equal(expRes.status, 200);
  const expBody = (await expRes.json()) as { ok: boolean; recorded: number; userId: number };
  assert.equal(expBody.recorded, 2);
  assert.equal(expBody.userId, SELFHOST_USER_ID);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_push_logs")!.n, 0, "不得污染 user_push_logs");

  // 4) GET /api/bot/preferences 返回当前画像
  const prefRes = await app.request("/api/bot/preferences", { headers: auth });
  assert.equal(prefRes.status, 200);
  const prefBody = (await prefRes.json()) as { bound: boolean; active: boolean; manualOverrides: Record<string, number> };
  assert.equal(prefBody.bound, true);
  assert.equal(prefBody.active, true);
  assert.equal(prefBody.manualOverrides.ai, 1.2);

  // 5) POST /api/bot/feedback 写回 items 且遵守 AI 关闭保护红线
  const fbStar = await app.request("/api/bot/feedback", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ item_id: aiId, action: "star" }),
  });
  assert.equal(fbStar.status, 200);
  assert.equal(db.get<{ starred: number }>("SELECT starred FROM items WHERE id = ?", aiId)!.starred, 1);

  const fbAiRestore = await app.request("/api/bot/feedback", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ itemId: aiClosed, action: "restore" }),
  });
  assert.equal(fbAiRestore.status, 400, "Bot 反馈通道同样不得复活 AI 判噪关闭项");

  // 6) 绑定具体 userId 后切到该用户的隔离偏好与行为表
  const { userId } = makeUser("bound-user");
  const updated = updateBotTokenUser(bot.view.id, userId);
  assert.equal(updated?.userId, userId);
  assert.equal(listBotTokens()[0]!.userId, userId);

  saveManualOverrides(userId, { game: 1.3, ai: 0.7 });
  const boundDaily = await app.request("/api/bot/items?limit=10&sort=score&personal=1", { headers: auth });
  const boundBody = (await boundDaily.json()) as { items: Array<{ id: number; personal_multiplier: number }> };
  assert.equal(boundBody.items[0]!.id, gameId, "绑定用户后必须使用该用户的偏好（game ×1.3 > ai ×0.7）");

  const boundFb = await app.request("/api/bot/feedback", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ itemId: gameId, action: "like" }),
  });
  assert.equal(boundFb.status, 200);
  assert.equal(
    db.get<{ liked: number }>("SELECT liked FROM user_item_states WHERE user_id = ? AND item_id = ?", userId, gameId)!.liked,
    1,
  );
});

/* ---------------- 5. 自建站每日精选 pickDaily 接入个性化 ---------------- */

test("自建站 pickDaily：偏好激活时按个性化顺序选条", () => {
  const aiId = insertItem({ category: "ai", score: 78, title: "免费领 AI 编程额度 20 美元" });
  const gameId = insertItem({ category: "game", score: 88, title: "免费领 Epic 喜加一游戏" });
  saveManualOverrides(SELFHOST_USER_ID, { ai: 1.3, game: 0.7 });

  const picked = pickDaily(new Date(), 10);
  assert.ok(picked.length >= 2);
  assert.equal(picked[0]!.id, aiId, "自建站日报应把加权后更高的 AI 条目排在第一位");
  assert.equal(picked[1]!.id, gameId);
});

/* ---------------- 6. 审查 P1/P2/P3 专项回归 ---------------- */

test("P1-1：伪造/不存在/已删曝光 ID 不得刷满 20 条冷启动门槛，未知 source 返回 400", async () => {
  const realIds = Array.from({ length: 10 }, () => insertItem({ category: "ai", score: 85 }));
  const now = new Date().toISOString();
  for (const id of realIds) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", now, id);
  const fakeIds = Array.from({ length: 15 }, (_, i) => 990_000 + i);

  // 1) 写路径拦截不存在 ID（仅记录 10 条真实 ID，跳过 15 条伪造 ID）
  const res = await app.request("/api/self/exposures", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ itemIds: [...realIds, ...fakeIds], source: "web" }),
  });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { recorded: number; skipped: number };
  assert.equal(body.recorded, 10);
  assert.equal(body.skipped, 15);

  const profileAfterWrite = buildPreferenceProfile(SELFHOST_USER_ID, Date.now(), true);
  assert.equal(profileAfterWrite.active, false);
  assert.equal(profileAfterWrite.meta.reason, "cold_start");
  assert.equal(profileAfterWrite.meta.exposureCount, 10);
  assert.ok(
    profileAfterWrite.meta.totalActivity >= 9.5,
    `冷启动阶段应忠实展示已曝光条目的真实有效互动权重，实际 ${profileAfterWrite.meta.totalActivity}`,
  );

  // 2) 读路径纵深防御：即使旧库/直写残留不存在 ID，仍按真实在库条目计冷启动门槛
  db.run(
    "INSERT INTO user_exposures (user_id, source, item_ids, count, created_at) VALUES (?, 'bot', ?, ?, ?)",
    SELFHOST_USER_ID,
    JSON.stringify(fakeIds),
    fakeIds.length,
    now,
  );
  clearPersonalizeCache();
  const profileAfterDirtyDb = buildPreferenceProfile(SELFHOST_USER_ID, Date.now(), true);
  assert.equal(profileAfterDirtyDb.active, false, "不存在的残留 ID 不得击穿 20 条冷启动门槛");
  assert.equal(profileAfterDirtyDb.meta.exposureCount, 10);

  // 3) 未知 source/kind 必须 400 拒绝，不能静默回落
  const badSource = await app.request("/api/self/exposures", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ itemIds: [realIds[0]], source: "unknown_channel" }),
  });
  assert.equal(badSource.status, 400);
});

test("P1-2：Bot hide 不得给 AI 判噪项写 ignored_at，重复 hide 不得刷新人工关闭衰减时间", async () => {
  const aiNoiseId = insertItem({ category: "game", score: 70, status: "ignored", ignoredBy: "ai" });
  const userHiddenId = insertItem({ category: "game", score: 75, status: "ignored", ignoredBy: "user" });
  const oldTs = new Date(Date.now() - 20 * DAY).toISOString();
  db.run("UPDATE items SET ignored_at = NULL WHERE id = ?", aiNoiseId);
  db.run("UPDATE items SET ignored_at = ? WHERE id = ?", oldTs, userHiddenId);

  const bot = createBotToken("hide-guard");
  const auth = { authorization: `Bearer ${bot.token}`, "content-type": "application/json" };

  // 对 AI 判噪关闭项调用 hide：幂等 200，绝不写 ignored_at、不改 ignored_by
  const hideAi = await app.request("/api/bot/feedback", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ itemId: aiNoiseId, action: "hide" }),
  });
  assert.equal(hideAi.status, 200);
  const aiRow = db.get<{ status: string; ignored_at: string | null; ignored_by: string | null }>(
    "SELECT status, ignored_at, ignored_by FROM items WHERE id = ?",
    aiNoiseId,
  )!;
  assert.equal(aiRow.status, "ignored");
  assert.equal(aiRow.ignored_at, null, "AI 判噪关闭项不得被写入 ignored_at");
  assert.equal(aiRow.ignored_by, "ai");

  // 随后 restore 仍被 400 拦截
  const restoreAi = await app.request("/api/bot/feedback", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ itemId: aiNoiseId, action: "restore" }),
  });
  assert.equal(restoreAi.status, 400);

  // 对已人工关闭项重复 hide：保留 20 天前的原始 ignored_at，不刷新衰减时间
  const hideAgain = await app.request("/api/bot/feedback", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ itemId: userHiddenId, action: "hide" }),
  });
  assert.equal(hideAgain.status, 200);
  assert.equal(
    db.get<{ ignored_at: string | null }>("SELECT ignored_at FROM items WHERE id = ?", userHiddenId)!.ignored_at,
    oldTs,
    "重复 hide 不得刷新既有 ignored_at 衰减时间",
  );
});

test("P1-3：绑定用户被禁用或删除后，Bot 凭证立即拦截且不留孤儿数据 / 500", async () => {
  const itemId = insertItem({ category: "ai", score: 85 });
  const { userId } = makeUser("lifecycle-u");
  const bot = createBotToken("bound-bot", userId);
  const auth = { authorization: `Bearer ${bot.token}`, "content-type": "application/json" };

  recordUserExposure(userId, "bot_daily", [itemId]);
  saveManualOverrides(userId, { ai: 1.2 });

  // 1) 禁用用户：所有 /api/bot/* 端点立刻 403，且不允许再新绑该禁用用户
  setUserDisabled(userId, true);
  assert.equal((await app.request("/api/bot/items?personal=1", { headers: auth })).status, 403);
  assert.equal((await app.request("/api/bot/preferences", { headers: auth })).status, 403);
  assert.equal(
    (await app.request("/api/bot/exposures", { method: "POST", headers: auth, body: JSON.stringify({ itemIds: [itemId] }) })).status,
    403,
  );
  assert.equal(
    (await app.request("/api/bot/feedback", { method: "POST", headers: auth, body: JSON.stringify({ itemId, action: "star" }) })).status,
    403,
  );
  const bindDisabled = await app.request("/api/admin/bot-tokens", {
    method: "POST",
    headers: adminHeaders,
    body: JSON.stringify({ name: "should-fail", userId }),
  });
  assert.equal(bindDisabled.status, 400);

  // 2) 删除用户：触发器原子撤销绑定凭证并清理该用户的曝光与手动微调（绝不静默回落成站长 0）
  db.run("DELETE FROM users WHERE id = ?", userId);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_exposures WHERE user_id = ?", userId)!.n, 0);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM user_preference_overrides WHERE user_id = ?", userId)!.n, 0);
  const tokRow = db.get<{ user_id: number | null; revoked_at: string | null }>(
    "SELECT user_id, revoked_at FROM bot_tokens WHERE id = ?",
    bot.view.id,
  )!;
  assert.equal(tokRow.user_id, null);
  assert.ok(tokRow.revoked_at, "删号必须连带撤销绑定该用户的 Bot 凭证");
  assert.equal((await app.request("/api/bot/items?personal=1", { headers: auth })).status, 401);
  assert.equal(
    (await app.request("/api/bot/feedback", { method: "POST", headers: auth, body: JSON.stringify({ itemId, action: "star" }) })).status,
    401,
  );
});

test("P2-1：/api/bot/items?sort=score 使用 offset/next_offset 稳定翻页，无重复无丢条，并拒绝 after", async () => {
  // 复现审查构造：id=1..10，分数递减（最高分对应最小 id），用 after 会重复并丢失 6..10
  const ids: number[] = [];
  for (let i = 0; i < 10; i += 1) {
    ids.push(
      insertItem({
        category: i % 2 === 0 ? "ai" : "game",
        score: 95 - i * 2,
        title: `Ranked Distinct Deal Alpha${String(i).padStart(2, "0")}`,
      }),
    );
  }
  const bot = createBotToken("score-pager");
  const auth = { authorization: `Bearer ${bot.token}` };

  // 传 sort=score&after=... 必须明确 400；对称地，sort=id&offset=... 也必须明确 400
  const badAfter = await app.request(`/api/bot/items?sort=score&after=${ids[4]}`, { headers: auth });
  assert.equal(badAfter.status, 400);
  const badOffset = await app.request("/api/bot/items?sort=id&offset=5", { headers: auth });
  assert.equal(badOffset.status, 400);
  const badImplicitOffset = await app.request("/api/bot/items?offset=5", { headers: auth });
  assert.equal(badImplicitOffset.status, 400);

  // 原始 sort=score 两页翻完 10 条
  const p1 = (await (await app.request("/api/bot/items?sort=score&limit=5", { headers: auth })).json()) as {
    items: Array<{ id: number }>;
    next_cursor: number | null;
    next_offset: number | null;
    has_more: boolean;
  };
  assert.deepEqual(p1.items.map((x) => x.id), ids.slice(0, 5));
  assert.equal(p1.next_cursor, null);
  assert.equal(p1.next_offset, 5);
  assert.equal(p1.has_more, true);

  const p2 = (await (await app.request(`/api/bot/items?sort=score&limit=5&offset=${p1.next_offset}`, { headers: auth })).json()) as {
    items: Array<{ id: number }>;
    next_cursor: number | null;
    next_offset: number | null;
    has_more: boolean;
  };
  assert.deepEqual(p2.items.map((x) => x.id), ids.slice(5, 10));
  assert.equal(p2.next_cursor, null);
  assert.equal(p2.next_offset, null);
  assert.equal(p2.has_more, false);

  // 开启 personal=1 时同样无重复无丢条覆盖全部 10 条
  saveManualOverrides(SELFHOST_USER_ID, { game: 1.3, ai: 0.7 });
  const pp1 = (await (await app.request("/api/bot/items?sort=score&personal=1&limit=5", { headers: auth })).json()) as {
    items: Array<{ id: number }>;
    next_offset: number | null;
    has_more: boolean;
  };
  assert.equal(pp1.items.length, 5);
  assert.equal(pp1.next_offset, 5);
  assert.equal(pp1.has_more, true);

  const pp2 = (await (await app.request("/api/bot/items?sort=score&personal=1&limit=5&offset=5", { headers: auth })).json()) as {
    items: Array<{ id: number }>;
    next_offset: number | null;
    has_more: boolean;
  };
  assert.equal(pp2.items.length, 5);
  assert.equal(pp2.next_offset, null);
  assert.equal(pp2.has_more, false);
  const combined = [...pp1.items.map((x) => x.id), ...pp2.items.map((x) => x.id)];
  assert.equal(new Set(combined).size, 10, "personal=1 翻两页必须无重复地覆盖全部 10 条");
});

test("P2-2：user_version 已在最新一版时，外部误删 v60/v61 表与触发器后 migrate() 真能自愈", () => {
  assert.equal(db.get<{ user_version: number }>("PRAGMA user_version")!.user_version, db.MIGRATION_VERSION);
  db.run("DROP TABLE user_exposures");
  db.run("DROP TABLE user_preference_overrides");
  db.run("DROP TRIGGER cleanup_user_personalize_on_delete");

  assert.equal(db.migrate(), db.MIGRATION_VERSION);
  assert.ok(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='user_exposures'"));
  assert.ok(db.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='user_preference_overrides'"));
  assert.ok(db.get("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name='cleanup_user_personalize_on_delete'"));
});

test("P2-5：GET /api/items/:id?personal=1 详情接口返回与列表一致的加权分（热点深链一致）", async () => {
  const aiId = insertItem({ category: "ai", score: 85, title: "Hot Deep Link AI Item" });
  saveManualOverrides(SELFHOST_USER_ID, { ai: 1.2 });

  const withPersonal = (await (await app.request(`/api/items/${aiId}?personal=1`, {
    headers: { authorization: "Bearer test-admin" },
  })).json()) as { score: number; personalScore?: number; personalMultiplier?: number };
  assert.equal(withPersonal.score, 85);
  assert.equal(withPersonal.personalScore, 102);
  assert.equal(withPersonal.personalMultiplier, 1.2);

  const withoutPersonal = (await (await app.request(`/api/items/${aiId}`)).json()) as Record<string, unknown>;
  assert.equal(withoutPersonal.score, 85);
  assert.equal("personalScore" in withoutPersonal, false);
});

test("自审回归：personalSuspended 期间，已登录用户列表/详情与绑定用户的 Bot 均不读写个人画像", async () => {
  const aiId = insertItem({ category: "ai", score: 85, title: "Suspended Check AI Item" });
  const { userId, cookie } = makeUser("suspended-u");
  saveManualOverrides(userId, { ai: 1.25 });
  const bot = createBotToken("suspended-bot", userId);
  const botAuth = { authorization: `Bearer ${bot.token}`, "content-type": "application/json" };

  const prevAccess = getAccessControl();
  saveAccessControl({ loginEnabled: false, suspendUserSessionsOnClose: true });
  try {
    // 1) 已登录用户在维护暂停期拉列表与详情：不返回 personalScore / personal 元数据
    const listRes = await app.request("/api/items?sort=score&personal=1&merge=0&limit=10", {
      headers: { cookie },
    });
    assert.equal(listRes.status, 200);
    const listBody = (await listRes.json()) as {
      personal?: unknown;
      items: Array<{ id: number; personalScore?: number }>;
    };
    const row = listBody.items.find((x) => x.id === aiId);
    assert.ok(row);
    assert.equal(row?.personalScore, undefined, "维护暂停期不得对已暂停用户返回加权分");

    const detailRes = await app.request(`/api/items/${aiId}?personal=1`, { headers: { cookie } });
    assert.equal(detailRes.status, 200);
    const detailBody = (await detailRes.json()) as { personalScore?: number };
    assert.equal(detailBody.personalScore, undefined, "维护暂停期详情不得返回已暂停用户加权分");

    // 2) 绑定该用户的 Bot：个人读写接口全部 403；GET /api/bot/items?personal=1 不泄露个人画像
    assert.equal((await app.request("/api/bot/preferences", { headers: botAuth })).status, 403);
    assert.equal(
      (await app.request("/api/bot/exposures", { method: "POST", headers: botAuth, body: JSON.stringify({ itemIds: [aiId] }) })).status,
      403,
    );
    assert.equal(
      (await app.request("/api/bot/feedback", { method: "POST", headers: botAuth, body: JSON.stringify({ itemId: aiId, action: "star" }) })).status,
      403,
    );
    const botItemsRes = await app.request("/api/bot/items?sort=score&personal=1", { headers: botAuth });
    assert.equal(botItemsRes.status, 200);
    const botItemsBody = (await botItemsRes.json()) as { personal_active?: boolean; items: Array<{ personal_multiplier?: number }> };
    assert.equal(botItemsBody.personal_active, false, "维护暂停期 Bot 不应使用已暂停用户的画像");
    assert.equal(botItemsBody.items[0]?.personal_multiplier, 1);

    // 3) 自建站长哨兵（未绑定 userId 的 Bot）不受个人会话暂停影响
    saveManualOverrides(SELFHOST_USER_ID, { ai: 1.2 });
    const ownerBot = createBotToken("owner-bot");
    const ownerPref = await app.request("/api/bot/preferences", {
      headers: { authorization: `Bearer ${ownerBot.token}` },
    });
    assert.equal(ownerPref.status, 200);
    const ownerBody = (await ownerPref.json()) as { active: boolean; userId: number };
    assert.equal(ownerBody.userId, 0);
    assert.equal(ownerBody.active, true);
  } finally {
    saveAccessControl(prevAccess);
  }
});

test("自审回归：Bot feedback 拒绝布尔 itemId、restore 同步正则屏蔽缓存，且非法 sort 返回 400", async () => {
  const itemId = insertItem({ category: "ai", score: 85, title: "RegexSecretKeyword Deal" });
  const bot = createBotToken("strict-bot");
  const auth = { authorization: `Bearer ${bot.token}`, "content-type": "application/json" };

  // 1) 布尔 true 不得强转成 itemId = 1
  const boolRes = await app.request("/api/bot/feedback", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ itemId: true, action: "star" }),
  });
  assert.equal(boolRes.status, 400);

  // 2) 非法 sort 参数显式 400，不静默回退
  const badSort = await app.request("/api/bot/items?sort=newest", { headers: auth });
  assert.equal(badSort.status, 400);

  // 3) 自建站隐藏期间新增正则屏蔽词，再经 Bot feedback restore 恢复时同步写入 item_blocked
  const hideRes = await app.request("/api/bot/feedback", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ itemId, action: "hide" }),
  });
  assert.equal(hideRes.status, 200);
  const now = new Date().toISOString();
  db.run(
    "INSERT INTO block_rules (pattern, mode, scope, enabled, created_at) VALUES (?, 'regex', 'all', 1, ?)",
    "RegexSecretKeyword",
    now,
  );
  // 隐藏状态下先清理 blocked_items 模拟「隐藏期间新建规则未命中非 active 行」
  db.run("DELETE FROM blocked_items WHERE item_id = ?", itemId);

  const restoreRes = await app.request("/api/bot/feedback", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ itemId, action: "restore" }),
  });
  assert.equal(restoreRes.status, 200);
  const blocked = db.get<{ item_id: number }>("SELECT item_id FROM blocked_items WHERE item_id = ?", itemId);
  assert.ok(blocked, "Bot restore 恢复条目为 active 后必须同步正则屏蔽缓存 blocked_items");
});
