import assert from "node:assert/strict";
import { after, before, beforeEach, test } from "node:test";
import { Hono } from "hono";

/**
 * 领取门槛（friction）规则兜底、AI 一审顺风车融合、列表筛选与前端查询状态回归测试。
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
const { guessFriction, hasAnyFriction, resolveItemFriction } = await import("../src/server/enrich/friction.ts");
const { reviewItems, DEFAULT_AI_SETTINGS } = await import("../src/server/enrich/ai-settings.ts");
const {
  buildFeedQuery,
  countAdditionalFilters,
  DEFAULT_FEED_STATE,
  filtersAfterPresetSwitch,
  readFeedState,
  writeFeedSearch,
} = await import("../src/web/src/lib/feedQuery.ts");

const app = new Hono();

before(() => {
  db.migrate();
  registerApi(app, {});
});

beforeEach(() => {
  db.run("DELETE FROM items");
});

after(() => {
  db.closeDb();
});

let seq = 0;
function insertItem(patch: {
  title: string;
  summary?: string;
  category?: string;
  kind?: string;
  obtain?: string;
  score?: number;
  ai?: Record<string, unknown> | null;
}): number {
  seq += 1;
  const now = new Date().toISOString();
  db.run(
    `INSERT INTO items
       (source_id, external_id, url, url_key, title, title_key, summary, category, kind, obtain, score,
        codes, price, is_free, ai, ai_keep, status, published_at, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', 0, 1, ?, 1, 'active', ?, ?, ?)`,
    "test-src",
    `ff-ext-${seq}`,
    `https://example.com/ff/${seq}`,
    `example.com/ff/${seq}`,
    patch.title,
    `tk-ff-${seq}`,
    patch.summary ?? "",
    patch.category ?? "ai",
    patch.kind ?? "freebie",
    patch.obtain ?? "free",
    patch.score ?? 80,
    patch.ai === null ? null : JSON.stringify(patch.ai ?? { keep: true, reason: "ok" }),
    now,
    now,
    now,
  );
  return Number((db.get<{ id: number }>("SELECT last_insert_rowid() AS id") as { id: number }).id);
}

test("guessFriction 准确识别 6 类门槛并避开显式否定、非银行卡词、新闻与银行卡误报", () => {
  assert.deepEqual(
    guessFriction("某云送 100 刀试用金，需绑定海外信用卡，试用后自动续费"),
    ["card_required", "auto_renew"],
  );
  assert.deepEqual(
    guessFriction("国产云免费领算力券，需要国内实名认证和学生认证"),
    ["realname_cn", "edu_required"],
  );
  assert.deepEqual(
    guessFriction("免费领周边徽章，需填写收货地址邮费自理，邀请3人助力解锁"),
    ["physical_ship", "invite_only"],
  );

  // 显式否定短语与非银行卡的「卡」字（卡密/月卡/会员卡/打卡）不得误标
  assert.deepEqual(
    guessFriction("免绑卡注册即领 $10 API 额度，不会自动续费，无需实名、无需学生认证、无需邮寄、无需拉新"),
    [],
  );
  assert.deepEqual(
    guessFriction("Free $20 cloud credits - no credit card required, no auto-renew, no referral"),
    [],
  );
  assert.deepEqual(
    guessFriction("免费领取软件激活码，需提供卡密兑换，需打卡 3 天，无拉新不拉新，需要月卡用户"),
    [],
  );
  // Review P2-2 反例：含填充词的否定表达不得误标
  assert.deepEqual(guessFriction("无需进行实名认证即可领取"), []);
  assert.deepEqual(guessFriction("无需任何实名认证"), []);
  assert.deepEqual(guessFriction("无需提供信用卡"), []);
  assert.deepEqual(guessFriction("可随时取消自动续费"), []);

  // Review P2-2 正例：常见带量词 / 简称写法不得漏标
  assert.deepEqual(guessFriction("需要一张海外信用卡"), ["card_required"]);
  assert.deepEqual(guessFriction("绑卡送 20 元"), ["card_required"]);
  assert.deepEqual(guessFriction("需要实名"), ["realname_cn"]);
  assert.deepEqual(guessFriction("免绑卡送 20 元"), []);

  // 新闻/资讯不标门槛
  assert.deepEqual(
    guessFriction("工信部通报：多款 App 要求实名认证与绑定信用卡自动续费", "", { kind: "news" }),
    [],
  );
  assert.deepEqual(
    guessFriction("2026 学生认证与信用卡订阅指南", "", { kind: "info" }),
    [],
  );

  // 银行卡分类讨论信用卡优惠不误标 card_required（除非显式写「需绑卡」）
  assert.deepEqual(
    guessFriction("招商银行信用卡微信立减金 10 元", "", { category: "bankcard", kind: "freebie" }),
    [],
  );
  assert.deepEqual(
    guessFriction("某活动需绑卡领立减金", "", { category: "bankcard", kind: "freebie" }),
    ["card_required"],
  );
});

test("resolveItemFriction 合并 AI 标签与规则兜底，且拦截原文明确免绑卡时的模型幻觉", () => {
  assert.deepEqual(
    resolveItemFriction({
      ai: { keep: true, friction: ["card_required", "invalid_tag"] },
      title: "Acme Cloud Free Tier",
      summary: "Sign up and add a payment method on file",
      kind: "freebie",
    }),
    ["card_required"],
  );

  assert.deepEqual(
    resolveItemFriction({
      ai: { keep: true, friction: ["card_required"] },
      title: "OpenRouter 公益站免绑卡送 5 刀额度",
      kind: "freebie",
    }),
    [],
  );

  assert.equal(
    hasAnyFriction({
      ai: JSON.stringify({ keep: true, friction: ["edu_required"] }),
      title: "JetBrains Free License",
      kind: "freebie",
      targetsCsv: "card_required,edu_required",
    }),
    true,
  );
});

test("reviewItems 解析 AI 返回的 friction 白名单并静默过滤非法标签", async () => {
  const fakeFetch: typeof fetch = async () =>
    new Response(
      JSON.stringify({
        choices: [
          {
            message: {
              content: JSON.stringify([
                {
                  index: 0,
                  keep: true,
                  kind: "freebie",
                  category: "ai",
                  obtain: "trial",
                  quality: 4,
                  friction: ["card_required", "bogus_friction", "auto_renew"],
                  reason: "需绑卡的 7 天试用",
                },
              ]),
            },
          },
        ],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );

  const settings = {
    ...DEFAULT_AI_SETTINGS,
    enabled: true,
    baseUrl: "https://api.example.com/v1",
    apiKey: "sk-test",
    model: "test-model",
    learnFromFeedback: false,
  };
  const verdicts = await reviewItems(
    [{ externalId: "1", url: "https://example.com/1", title: "Test Trial", summary: "7-day trial" }],
    settings,
    { fetchImpl: fakeFetch },
  );
  assert.ok(verdicts);
  const verdict = verdicts.get(0);
  assert.ok(verdict);
  assert.deepEqual(verdict.friction, ["card_required", "auto_renew"]);
});

test("GET /api/items?excludeFriction 精确排除 AI 与规则命中的门槛条目且透出 friction 字段", async () => {
  const cleanId = insertItem({ title: "免绑卡直领 OpenRouter 5 刀额度", ai: null });
  const cardId = insertItem({ title: "某云免费主机，需绑定外币信用卡且自动续费", ai: null });
  const aiEduId = insertItem({
    title: "GitHub 开发者大礼包",
    ai: { keep: true, reason: "学生包", friction: ["edu_required"] },
  });

  const resAll = await app.request("/api/items?preset=all&limit=50");
  assert.equal(resAll.status, 200);
  const bodyAll = (await resAll.json()) as { total: number; items: Array<{ id: number; friction: string[] }> };
  assert.equal(bodyAll.total, 3);
  const byId = new Map(bodyAll.items.map((it) => [it.id, it.friction]));
  assert.deepEqual(byId.get(cleanId), []);
  assert.deepEqual(byId.get(cardId), ["card_required", "auto_renew"]);
  assert.deepEqual(byId.get(aiEduId), ["edu_required"]);

  for (const merge of ["1", "0"]) {
    const res = await app.request(`/api/items?preset=all&merge=${merge}&excludeFriction=card_required,edu_required`);
    assert.equal(res.status, 200);
    const body = (await res.json()) as { total: number; items: Array<{ id: number }> };
    assert.equal(body.total, 1);
    assert.deepEqual(
      body.items.map((it) => it.id),
      [cleanId],
    );
  }

  // 单传 /api/stats?excludeFriction=（不带 preset）时 byCategory 与列表口径一致
  const statsRes = await app.request("/api/stats?excludeFriction=card_required,edu_required");
  assert.equal(statsRes.status, 200);
  const statsBody = (await statsRes.json()) as { byCategory: Array<{ category: string | null; n: number }> };
  const aiCount = statsBody.byCategory.find((c) => c.category === "ai")?.n ?? 0;
  assert.equal(aiCount, 1);
});

test("长摘要（>200 字）下列表返回的 friction、详情返回的 friction 与 excludeFriction SQL 排除完全一致", async () => {
  const padding = "活动背景与玩法介绍。".repeat(30); // > 250 字，门槛词在第 200 字之后
  const longSummary = `${padding}注意：领取前需要一张海外信用卡用于验证，试用期满会自动续费。`;
  const longId = insertItem({
    title: "某云免费开发者额度（长说明）",
    summary: longSummary,
    ai: null,
  });
  const cleanId = insertItem({
    title: "普通免门槛开源工具",
    summary: "点开即用，无需绑定任何卡。",
    ai: null,
  });

  // 列表虽然截断 summary 到 200 字，但经由 SQL 投影 friction_csv 仍基于全量 summary 返回完整门槛徽章
  const listRes = await app.request("/api/items?preset=all&limit=20");
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as {
    items: Array<{ id: number; summary: string | null; friction: string[] }>;
  };
  const listedLong = listBody.items.find((it) => it.id === longId);
  assert.ok(listedLong);
  assert.equal(listedLong.summary?.length, 200);
  assert.deepEqual(listedLong.friction, ["card_required", "auto_renew"]);

  // 详情返回与列表完全一致
  const detailRes = await app.request(`/api/items/${longId}`);
  assert.equal(detailRes.status, 200);
  const detailBody = (await detailRes.json()) as { id: number; friction: string[] };
  assert.deepEqual(detailBody.friction, ["card_required", "auto_renew"]);

  // 排除需绑卡后该长摘要条目被一致过滤掉
  const filteredRes = await app.request("/api/items?preset=all&excludeFriction=card_required");
  assert.equal(filteredRes.status, 200);
  const filteredBody = (await filteredRes.json()) as { total: number; items: Array<{ id: number }> };
  assert.equal(filteredBody.total, 1);
  assert.deepEqual(
    filteredBody.items.map((it) => it.id),
    [cleanId],
  );
});

test("feedQuery 正确读写、统计并在切到 news/info 频道时清空 excludeFriction", () => {
  // 带空格逗号分隔与重复/非法值也能规范化解析（与后端 trim 口径一致）
  const parsed = readFeedState("?preset=verified&excludeFriction=card_required, invalid, auto_renew , card_required");
  assert.deepEqual(parsed.excludeFriction, ["card_required", "auto_renew"]);
  assert.equal(countAdditionalFilters(parsed), 1);

  const search = writeFeedSearch("", parsed);
  assert.match(search, /excludeFriction=card_required%2Cauto_renew/);

  const apiQuery = buildFeedQuery(parsed);
  assert.match(apiQuery, /excludeFriction=card_required%2Cauto_renew/);

  const cleared = writeFeedSearch(search, { ...DEFAULT_FEED_STATE, preset: "verified" });
  assert.doesNotMatch(cleared, /excludeFriction=/);

  assert.deepEqual(filtersAfterPresetSwitch(parsed, "news").excludeFriction, []);
  assert.deepEqual(filtersAfterPresetSwitch(parsed, "info").excludeFriction, []);
  assert.equal(filtersAfterPresetSwitch(parsed, "deal").excludeFriction, undefined);
});
