import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Hono } from "hono";

/**
 * 重置自动学习（resetAuto）回归测试：
 * - 清空 user_exposures 并通过水位线截断历史 digests / push_log / user_push_logs；
 * - 完整保留手动分类微调与历史归档；
 * - 不递增 dbRevision() 打穿公共读缓存；
 * - 重置后新产生的曝光能立刻重新累计；删号时自动清理重置水位线。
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
  loadAutoResetAt,
  recordUserExposure,
  saveManualOverrides,
  SELFHOST_USER_ID,
} = await import("../src/server/personalize.ts");
const { deleteUser } = await import("../src/server/access.ts");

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
  db.run("DELETE FROM user_exposures");
  db.run("DELETE FROM user_preference_overrides");
  db.run("DELETE FROM user_item_states");
  db.run("DELETE FROM sessions");
  db.run("DELETE FROM users");
  db.run("DELETE FROM settings WHERE key LIKE 'personalize_reset_at:%'");
  clearPersonalizeCache();
});

after(() => {
  db.closeDb();
});

let seq = 0;
function insertItem(patch: { title: string; category?: string }): number {
  seq += 1;
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO items
       (source_id, external_id, url, url_key, title, title_key, summary, category, kind, obtain, score,
        codes, price, is_free, ai, ai_keep, status, published_at, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, '', ?, 'freebie', 'free', 80, '[]', 0, 1, ?, 1, 'active', ?, ?, ?)`,
    "test-src",
    `ra-ext-${seq}`,
    `https://example.com/ra/${seq}`,
    `example.com/ra/${seq}`,
    patch.title,
    `tk-ra-${seq}`,
    patch.category ?? "ai",
    JSON.stringify({ keep: true, reason: "ok" }),
    now,
    now,
    now,
  );
  return Number((db.get<{ id: number }>("SELECT last_insert_rowid() AS id") as { id: number }).id);
}

function makeUser(username = "ra-user"): { userId: number; cookie: string } {
  seq += 1;
  const now = new Date().toISOString();
  const res = db.run(
    "INSERT INTO users (linuxdo_id, username, rss_token, disabled, created_at, last_login_at) VALUES (?, ?, ?, 0, ?, ?)",
    920_000 + seq,
    `${username}-${seq}`,
    `rss-ra-${seq}`,
    now,
    now,
  );
  const userId = Number(res.lastInsertRowid);
  const sid = `sess-ra-${seq}`;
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

test("PATCH /api/self|me/preferences resetAuto 清零自动学习、保留手动微调与历史日报、且不抬高 dbRevision", async () => {
  const aiIds = Array.from({ length: 12 }, (_, i) => insertItem({ title: `AI Offer ${i}`, category: "ai" }));
  const gameIds = Array.from({ length: 12 }, (_, i) => insertItem({ title: `Game Offer ${i}`, category: "game" }));

  const pastIso = new Date(Date.now() - 2 * 60_000).toISOString();
  recordUserExposure(SELFHOST_USER_ID, "web", [...aiIds, ...gameIds], pastIso);
  db.run(
    "INSERT INTO digests (date, item_ids, payload, kind, created_at) VALUES (?, ?, ?, 'daily', ?)",
    "2026-12-25",
    JSON.stringify([...aiIds, ...gameIds]),
    JSON.stringify({ text: "digest" }),
    pastIso,
  );
  for (const id of aiIds.slice(0, 5)) {
    db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", pastIso, id);
  }
  saveManualOverrides(SELFHOST_USER_ID, { ai: 1.2 });

  const beforeProfile = buildPreferenceProfile(SELFHOST_USER_ID, Date.now(), true);
  assert.equal(beforeProfile.bayesianActive, true);
  assert.equal(beforeProfile.meta.exposureCount, 24);
  assert.equal(beforeProfile.manualOverrides.get("ai"), 1.2);

  const revBefore = db.dbRevision();
  const res = await app.request("/api/self/preferences", {
    method: "PATCH",
    headers: adminHeaders,
    body: JSON.stringify({ resetAuto: true }),
  });
  assert.equal(res.status, 200);
  const afterSnap = (await res.json()) as {
    active: boolean;
    bayesianActive: boolean;
    reason: string;
    exposureCount: number;
    manualOverrides: Record<string, number>;
  };
  assert.equal(db.dbRevision(), revBefore, "resetAuto 不得递增 dbRevision() 打穿公共缓存");
  assert.equal(afterSnap.exposureCount, 0);
  assert.equal(afterSnap.bayesianActive, false);
  assert.equal(afterSnap.active, true, "手动微调仍保持激活");
  assert.equal(afterSnap.reason, "manual_only");
  assert.deepEqual(afterSnap.manualOverrides, { ai: 1.2 });

  // 历史 digests 归档一行未删
  const digestCount = db.get<{ n: number }>("SELECT COUNT(*) AS n FROM digests")?.n ?? 0;
  assert.equal(digestCount, 1);

  // 重置后新产生的曝光能立刻重新累计
  recordUserExposure(SELFHOST_USER_ID, "web", aiIds.slice(0, 6));
  const resumed = buildPreferenceProfile(SELFHOST_USER_ID, Date.now(), true);
  assert.equal(resumed.meta.exposureCount, 6);

  // 登录用户路径 + 删号清理水位线
  const { userId, cookie } = makeUser("reset-me");
  recordUserExposure(userId, "web", [...aiIds, ...gameIds], pastIso);
  db.run(
    "INSERT INTO user_push_logs (user_id, kind, item_ids, ok, created_at) VALUES (?, 'daily', ?, 1, ?)",
    userId,
    JSON.stringify(gameIds),
    pastIso,
  );
  const meRes = await app.request("/api/me/preferences", {
    method: "PATCH",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ resetAuto: true }),
  });
  assert.equal(meRes.status, 200);
  const meSnap = (await meRes.json()) as { exposureCount: number; bayesianActive: boolean; reason: string };
  assert.equal(meSnap.exposureCount, 0);
  assert.equal(meSnap.bayesianActive, false);
  assert.equal(meSnap.reason, "cold_start");
  assert.ok(loadAutoResetAt(userId));

  assert.equal(deleteUser(userId), true);
  assert.equal(loadAutoResetAt(userId), null);
});
