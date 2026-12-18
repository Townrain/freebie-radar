import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";
import type { HttpClient, HttpResponse } from "../src/server/http.ts";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.AI_MODEL = "";
process.env.PUSH_CHANNEL = "none";
process.env.TELEGRAM_BOT_TOKEN = "";
process.env.TELEGRAM_CHAT_ID = "";
process.env.ENABLE_SCHEDULER = "false";
process.env.ITAD_API_KEY = "";

const db = await import("../src/server/db.ts");
const { config } = await import("../src/server/config.ts");
const mutableConfig = config as { -readonly [K in keyof typeof config]: typeof config[K] };
const {
  SEEDS,
  BACKOFF_THRESHOLD_FAILS,
  MAX_BACKOFF_SEC,
  effectiveIntervalSec,
  ensureSources,
  getSourceHealth,
  maybeAlertFailingSource,
  resetSourceBackoff,
  runSource,
} = await import("../src/server/collectors/index.ts");
const { itadCollector, DEFAULT_ITAD_GIVEAWAYS_RSS, redactItadSecret } = await import("../src/server/collectors/itad.ts");
const { smzdmDealsCollector } = await import("../src/server/collectors/smzdm.ts");
const { listDueSourceIds } = await import("../src/server/cron.ts");
const { FREEBIE_ONLY_SOURCES } = await import("../src/server/enrich/index.ts");
const { enqueueForAi, aiQueueStats } = await import("../src/server/enrich/ai-queue.ts");
const { SOURCE_SHORT } = await import("../src/server/push.ts");
const { registerApi } = await import("../src/server/routes.ts");

function makeRes(url: string, body: string, status = 200, contentType = "application/json"): HttpResponse {
  return {
    status,
    url,
    headers: new Headers({ "content-type": contentType }),
    body,
    bytes: Buffer.from(body, "utf8"),
    contentType,
  };
}

const app = new Hono();

before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
});

after(() => {
  db.closeDb();
});

test("v56 迁移可重放幂等：source_health 含 first_fail_at 列且回拨 user_version 重放不报错", () => {
  const cols = (db.getDb().prepare("PRAGMA table_info(source_health)").all() as Array<{ name: string }>).map((c) => c.name);
  assert.ok(cols.includes("first_fail_at"), "v56 必须添加 source_health.first_fail_at 列");

  db.run("PRAGMA user_version = 55");
  assert.equal(db.migrate(), db.MIGRATION_VERSION);
  db.run("PRAGMA user_version = 54");
  assert.equal(db.migrate(), db.MIGRATION_VERSION);
});

test("effectiveIntervalSec：宽限期 (<3) + 指数退避 + 24h 封顶（不加速长周期源）", () => {
  assert.equal(BACKOFF_THRESHOLD_FAILS, 3);
  assert.equal(MAX_BACKOFF_SEC, 86_400);

  // 15 分钟源
  assert.equal(effectiveIntervalSec(900, 0), 900);
  assert.equal(effectiveIntervalSec(900, 1), 900);
  assert.equal(effectiveIntervalSec(900, 2), 900);
  assert.equal(effectiveIntervalSec(900, 3), 1800);
  assert.equal(effectiveIntervalSec(900, 4), 3600);
  assert.equal(effectiveIntervalSec(900, 5), 7200);
  assert.equal(effectiveIntervalSec(900, 6), 14400);
  assert.equal(effectiveIntervalSec(900, 7), 28800);
  assert.equal(effectiveIntervalSec(900, 20), 28800, "最大倍率封顶 32x");

  // 6 小时源（如 rss-ruanyifeng / rss-selfhst-weekly）不得退避到 8 天，必须封顶 24 小时
  assert.equal(effectiveIntervalSec(21600, 2), 21600);
  assert.equal(effectiveIntervalSec(21600, 3), 43200);
  assert.equal(effectiveIntervalSec(21600, 4), 86400);
  assert.equal(effectiveIntervalSec(21600, 9), 86400, "21600s 源必须封顶 24h");

  // 已有 48 小时源：不得被 24h 上限反向加速
  assert.equal(effectiveIntervalSec(172800, 5), 172800);
});

test("源健康熔断、listDueSourceIds 退避、degraded 清零、PATCH 重置与 24h 一次性告警", async () => {
  const sourceId = "rss-p1-circuit-test";
  db.run("DELETE FROM items WHERE source_id = ?", sourceId);
  db.run("DELETE FROM runs WHERE source_id = ?", sourceId);
  db.run("DELETE FROM source_health WHERE source_id = ?", sourceId);
  db.run("DELETE FROM sources WHERE id = ?", sourceId);

  const created = new Date().toISOString();
  db.run(
    "INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at) VALUES (?, 'P1 熔断测试源', 'rss', 1, ?, 900, ?)",
    sourceId,
    JSON.stringify({ feeds: [{ id: "f1", url: "https://p1-circuit.test/1" }, { id: "f2", url: "https://p1-circuit.test/2" }] }),
    created,
  );

  const failHttp = {
    raw: async () => { throw new Error("upstream 503"); },
    json: async () => { throw new Error("upstream 503"); },
    text: async () => { throw new Error("upstream 503"); },
  } as unknown as HttpClient;

  // 连续失败 3 次
  await runSource(sourceId, { http: failHttp, log: () => {} });
  await runSource(sourceId, { http: failHttp, log: () => {} });
  await runSource(sourceId, { http: failHttp, log: () => {} });

  const h3 = getSourceHealth(sourceId)!;
  assert.equal(h3.consecutive_fails, 3);
  assert.ok(h3.first_fail_at, "首次失败必须记录 first_fail_at");
  assert.equal(h3.alerted_at, null, "刚失败未满 24h 不得告警");

  // 绝不自动改写 sources.enabled
  const srcRow = db.get<{ enabled: number }>("SELECT enabled FROM sources WHERE id = ?", sourceId)!;
  assert.equal(srcRow.enabled, 1, "熔断绝不得自动改写 sources.enabled");

  // 3 次失败后 900s 源退避到 1800s：1000s 后未到期，1850s 后到期
  const baseMs = Date.parse("2026-12-18T10:00:00.000Z");
  db.run("UPDATE sources SET last_run_at = ? WHERE id = ?", new Date(baseMs).toISOString(), sourceId);
  assert.equal(listDueSourceIds(baseMs + 1000_000).includes(sourceId), false, "退避期内（1000s < 1800s）不得调度");
  assert.equal(listDueSourceIds(baseMs + 1850_000).includes(sourceId), true, "超过退避期（1850s > 1800s）应恢复调度");

  // 兼容旧式 SQLite datetime('now') 字符串（无 T/Z，应按 UTC 解析而非本地时区）
  db.run("UPDATE sources SET last_run_at = '2026-12-18 10:00:00' WHERE id = ?", sourceId);
  assert.equal(listDueSourceIds(baseMs + 1000_000).includes(sourceId), false);
  assert.equal(listDueSourceIds(baseMs + 1850_000).includes(sourceId), true);

  // GET /api/sources 返回健康与退避字段
  const listRes = await app.request("/api/sources");
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as {
    sources: Array<{ id: string; consecutive_fails?: number; backoff_sec?: number | null; alerted_at?: string | null }>;
  };
  const listed = listBody.sources.find((s) => s.id === sourceId)!;
  assert.equal(listed.consecutive_fails, 3);
  assert.equal(listed.backoff_sec, 1800);
  assert.equal(listed.alerted_at, null);

  // 模拟持续失败 ≥ 24h：发送一次告警，写入 alerted_at，二次调用去重不重复发
  const t24hAgo = new Date(baseMs - 25 * 3_600_000).toISOString();
  db.run("UPDATE source_health SET first_fail_at = ? WHERE source_id = ?", t24hAgo, sourceId);
  const sentAlerts: string[] = [];
  // 未配置全局 Telegram 推送（且未传入自定义 send）时：只打日志、不写 alerted_at，确保后续补配推送可补发
  const noChannelAlert = await maybeAlertFailingSource(
    sourceId,
    "P1 熔断测试源",
    900,
    "upstream 503",
    new Date(baseMs).toISOString(),
    { log: () => {} },
  );
  assert.equal(noChannelAlert, false);
  assert.equal(getSourceHealth(sourceId)!.alerted_at, null, "未配置推送通道时不得写入 alerted_at");

  // 发送失败时必须回滚 alerted_at，留待下次重试
  const failedAlert = await maybeAlertFailingSource(
    sourceId,
    "P1 熔断测试源",
    900,
    "upstream 503",
    new Date(baseMs).toISOString(),
    { send: async () => { throw new Error("telegram timeout"); }, log: () => {} },
  );
  assert.equal(failedAlert, false);
  assert.equal(getSourceHealth(sourceId)!.alerted_at, null, "告警发送失败必须回滚 alerted_at");

  const firstAlert = await maybeAlertFailingSource(
    sourceId,
    "P1 熔断测试源",
    900,
    "proxy http://alice:supersecret@proxy.test:8080/x?api_key=leakme upstream 503",
    new Date(baseMs).toISOString(),
    { send: async (msg) => { sentAlerts.push(msg); }, log: () => {} },
  );
  assert.equal(firstAlert, true);
  assert.equal(sentAlerts.length, 1);
  assert.match(sentAlerts[0]!, /P1 熔断测试源/);
  assert.match(sentAlerts[0]!, /不会自动停用/);
  assert.equal(sentAlerts[0]!.includes("supersecret"), false, "告警正文不得泄露代理密码");
  assert.equal(sentAlerts[0]!.includes("leakme"), false, "告警正文不得泄露 query api_key");

  const secondAlert = await maybeAlertFailingSource(
    sourceId,
    "P1 熔断测试源",
    900,
    "upstream 503",
    new Date(baseMs + 3600_000).toISOString(),
    { send: async (msg) => { sentAlerts.push(msg); }, log: () => {} },
  );
  assert.equal(secondAlert, false, "alerted_at 已写入，重启/重复失败不得重复告警");
  assert.equal(sentAlerts.length, 1);
  assert.equal(db.get<{ enabled: number }>("SELECT enabled FROM sources WHERE id = ?", sourceId)!.enabled, 1);

  // 写入一条 first_ok_at，确认 PATCH /api/sources/:id 重置退避但保留 first_ok_at
  const okAt = "2026-12-01T00:00:00.000Z";
  db.run("UPDATE source_health SET first_ok_at = ? WHERE source_id = ?", okAt, sourceId);
  const patchRes = await app.request(`/api/sources/${sourceId}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ interval_sec: 1200 }),
  });
  assert.equal(patchRes.status, 200);
  const afterPatch = getSourceHealth(sourceId)!;
  assert.equal(afterPatch.consecutive_fails, 0);
  assert.equal(afterPatch.first_fail_at, null);
  assert.equal(afterPatch.alerted_at, null);
  assert.equal(afterPatch.first_ok_at, okAt, "重置退避绝不得清空 first_ok_at");

  // 再次失败 1 次后，部分 feed 成功（degraded）应清零 consecutive_fails
  await runSource(sourceId, { http: failHttp, log: () => {} });
  assert.equal(getSourceHealth(sourceId)!.consecutive_fails, 1);
  const partialXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>OK</title><item><title>限免测试</title><link>https://p1-circuit.test/ok-1</link></item></channel></rss>`;
  const partialHttp = {
    raw: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
    text: async (url: string) => {
      if (url.endsWith("/1")) return makeRes(url, partialXml, 200, "application/xml");
      throw new Error("feed 2 down");
    },
  } as unknown as HttpClient;
  const degradedSummary = await runSource(sourceId, { http: partialHttp, log: () => {} });
  assert.equal(degradedSummary.status, "degraded");
  assert.equal(getSourceHealth(sourceId)!.consecutive_fails, 0, "degraded 说明至少部分成功，应清零连续失败");
  assert.equal(getSourceHealth(sourceId)!.first_fail_at, null);

  // resetSourceBackoff 独立验证
  resetSourceBackoff(sourceId);
  db.run("DELETE FROM items WHERE source_id = ?", sourceId);
  db.run("DELETE FROM runs WHERE source_id = ?", sourceId);
  db.run("DELETE FROM source_health WHERE source_id = ?", sourceId);
  db.run("DELETE FROM sources WHERE id = ?", sourceId);
});

test("ITAD 采集器：ITAD-API-Key 请求头鉴权、错误脱敏、无 Key RSS 回退（含老库 legacy feeds）与 bundles/deals 解析", async () => {
  const secret = "itad_live_secret_987654321+abc";
  assert.equal(redactItadSecret(`err key=${secret} enc=${encodeURIComponent(secret)}`, secret), "err key=[REDACTED] enc=[REDACTED]");

  // 1. giveaways API：Key 走 header，绝不进 URL
  let seenUrl = "";
  let seenHeaders: Record<string, string> | undefined;
  const futureIso = "2099-01-15T12:00:00Z";
  const pastIso = "2020-01-01T00:00:00Z";
  const giveawaysJson = JSON.stringify([
    {
      id: 42,
      title: "Celeste",
      shop: { id: 16, name: "Epic Game Store" },
      url: "https://isthereanydeal.com/out/giveaway/42",
      details: "https://isthereanydeal.com/giveaways/#42",
      publish: "2026-12-16T08:00:00Z",
      expiry: futureIso,
    },
    {
      id: 43,
      title: "Expired Game",
      shop: { id: 35, name: "GOG" },
      url: "https://isthereanydeal.com/out/giveaway/43",
      expiry: pastIso,
    },
  ]);

  const apiHttp = {
    raw: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
    text: async (url: string, opts?: { headers?: Record<string, string> }) => {
      seenUrl = url;
      seenHeaders = opts?.headers;
      return makeRes(url, giveawaysJson);
    },
  } as unknown as HttpClient;

  mutableConfig.itadApiKey = secret;
  try {
    const out = await itadCollector.collect({
      sourceId: "rss-isthereanydeal",
      config: { mode: "giveaways", limit: 20 },
      cursor: null,
      maxItems: 50,
      http: apiHttp,
      log: () => {},
    });
    assert.ok(seenUrl.startsWith("https://api.isthereanydeal.com/giveaways/v1?"));
    assert.equal(seenUrl.includes("key="), false, "API Key 严禁拼入 URL 查询参数");
    assert.equal(seenUrl.includes(secret), false);
    assert.equal(seenHeaders?.["ITAD-API-Key"], secret);
    assert.equal(out.items.length, 1, "已过期的 giveaway 应过滤");
    assert.equal(out.items[0]!.externalId, "itad-giveaway-42");
    assert.equal(out.items[0]!.kindHint, "freebie");
    assert.equal(out.items[0]!.categoryHint, "game");
    assert.equal(out.items[0]!.url, "https://isthereanydeal.com/out/giveaway/42");
    assert.equal(out.items[0]!.expiresAt, "2099-01-15T12:00:00.000Z");

    // 错误体包含密钥时必须脱敏
    const leakHttp = {
      raw: async () => { throw new Error("unused"); },
      json: async () => { throw new Error("unused"); },
      text: async (url: string) => makeRes(url, `invalid key ${secret}`, 403, "text/plain"),
    } as unknown as HttpClient;
    await assert.rejects(
      () =>
        itadCollector.collect({
          sourceId: "rss-isthereanydeal",
          config: { mode: "giveaways" },
          cursor: null,
          maxItems: 20,
          http: leakHttp,
          log: () => {},
        }),
      (err: unknown) => err instanceof Error && !err.message.includes(secret) && err.message.includes("[REDACTED]"),
    );

    // 2. bundles API 解析
    const bundlesJson = JSON.stringify([
      {
        id: 777,
        title: "Humble Indie Gems",
        page: { id: 1, name: "Humble Bundle" },
        url: "https://isthereanydeal.com/bundles/777/",
        publish: "2026-12-15T00:00:00Z",
        expiry: futureIso,
        counts: { games: 5 },
        tiers: [
          { price: { amount: 1, currency: "USD" }, games: [{ title: "Game A" }, { title: "Game B" }] },
          { price: { amount: 10, currency: "USD" }, games: [{ title: "Game C" }] },
        ],
      },
    ]);
    const bundlesHttp = {
      raw: async () => { throw new Error("unused"); },
      json: async () => { throw new Error("unused"); },
      text: async (url: string) => makeRes(url, bundlesJson),
    } as unknown as HttpClient;
    const bOut = await itadCollector.collect({
      sourceId: "itad-bundles",
      config: { mode: "bundles", country: "US", limit: 10, kindHint: "deal", categoryHint: "game" },
      cursor: null,
      maxItems: 20,
      http: bundlesHttp,
      log: () => {},
    });
    assert.equal(bOut.items.length, 1);
    assert.equal(bOut.items[0]!.externalId, "itad-bundle-777");
    assert.equal(bOut.items[0]!.kindHint, "deal");
    assert.match(bOut.items[0]!.title, /\$1 起/);
    assert.match(bOut.items[0]!.title, /Humble Bundle/);
    assert.match(bOut.items[0]!.summary ?? "", /含 5 款游戏/);

    // 3. deals API 解析（{ list: [...] } 包裹 + voucher + assets）
    const dealsJson = JSON.stringify({
      nextOffset: 1,
      list: [
        {
          id: "uuid-game-1",
          title: "Hades",
          assets: { banner400: "https://assets.isthereanydeal.com/hades.jpg" },
          deal: {
            shop: { id: 61, name: "Steam" },
            price: { amount: 6.24, currency: "USD" },
            regular: { amount: 24.99, currency: "USD" },
            cut: 75,
            voucher: "SAVE10",
            expiry: futureIso,
            timestamp: "2026-12-16T00:00:00Z",
            url: "https://isthereanydeal.com/out/deal/1",
          },
        },
      ],
    });
    const dealsHttp = {
      raw: async () => { throw new Error("unused"); },
      json: async () => { throw new Error("unused"); },
      text: async (url: string) => makeRes(url, dealsJson),
    } as unknown as HttpClient;
    const dOut = await itadCollector.collect({
      sourceId: "itad-bundles",
      config: { mode: "deals", country: "US", limit: 10 },
      cursor: null,
      maxItems: 20,
      http: dealsHttp,
      log: () => {},
    });
    assert.equal(dOut.items.length, 1);
    assert.equal(dOut.items[0]!.externalId, "itad-deal-uuid-game-1-61");
    assert.equal(dOut.items[0]!.imageUrl, "https://assets.isthereanydeal.com/hades.jpg");
    assert.match(dOut.items[0]!.summary ?? "", /SAVE10/);
    assert.equal(dOut.items[0]!.kindHint, "deal");
  } finally {
    mutableConfig.itadApiKey = "";
  }

  // 4. 无 Key 时 giveaways 自动回退 RSS（含老库 legacy { feeds: [...] } 配置）
  let fallbackHitUrl = "";
  const rssXml = `<?xml version="1.0"?><rss version="2.0"><channel><title>ITAD</title><item><title>Free Indie</title><link>https://isthereanydeal.com/giveaways/1</link></item></channel></rss>`;
  const rssHttp = {
    raw: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
    text: async (url: string) => {
      fallbackHitUrl = url;
      return makeRes(url, rssXml, 200, "application/rss+xml");
    },
  } as unknown as HttpClient;

  const legacyOut = await itadCollector.collect({
    sourceId: "rss-isthereanydeal",
    config: { feeds: [{ id: "itad", url: "https://isthereanydeal.com/feeds/CN/giveaways.rss", limit: 10 }] },
    cursor: null,
    maxItems: 20,
    http: rssHttp,
    log: () => {},
  });
  assert.equal(fallbackHitUrl, "https://isthereanydeal.com/feeds/CN/giveaways.rss");
  assert.equal(legacyOut.items.length, 1);
  assert.equal(legacyOut.degraded ?? null, null, "RSS 回退成功不应把默认开启源标为 degraded");

  // 无 Key 且未传 fallbackRssUrl 时走默认 giveaways RSS
  await itadCollector.collect({
    sourceId: "rss-isthereanydeal",
    config: { mode: "giveaways" },
    cursor: null,
    maxItems: 20,
    http: rssHttp,
    log: () => {},
  });
  assert.equal(fallbackHitUrl, DEFAULT_ITAD_GIVEAWAYS_RSS);

  // 无 Key 时 bundles 模式必须明确报错
  await assert.rejects(
    () =>
      itadCollector.collect({
        sourceId: "itad-bundles",
        config: { mode: "bundles" },
        cursor: null,
        maxItems: 20,
        http: rssHttp,
        log: () => {},
      }),
    /ITAD_API_KEY/,
  );

  // 非法 apiKey（含 CRLF）与非法 fallbackRssUrl 必须被拒绝
  await assert.rejects(
    () =>
      itadCollector.collect({
        sourceId: "rss-isthereanydeal",
        config: { mode: "giveaways", apiKey: "abc\r\nX-Injected: 1" },
        cursor: null,
        maxItems: 20,
        http: rssHttp,
        log: () => {},
      }),
    /不可含换行符/,
  );
  await assert.rejects(
    () =>
      itadCollector.collect({
        sourceId: "rss-isthereanydeal",
        config: { mode: "giveaways", fallbackRssUrl: "file:///etc/passwd" },
        cursor: null,
        maxItems: 20,
        http: rssHttp,
        log: () => {},
      }),
    /http\(s\):\/\//,
  );

  // 纯度校验：rss-isthereanydeal 仍在 FREEBIE_ONLY_SOURCES，itad-bundles 不在
  assert.equal(FREEBIE_ONLY_SOURCES.has("rss-isthereanydeal"), true);
  assert.equal(FREEBIE_ONLY_SOURCES.has("itad-bundles"), false);
  assert.equal(SEEDS.find((s) => s.id === "rss-isthereanydeal")?.kind, "itad");
  assert.equal(SEEDS.find((s) => s.id === "itad-bundles")?.enabled, false);
  assert.equal(SOURCE_SHORT["itad-bundles"], "ITAD 慈善包");
});

test("SMZDM 采集器：默认严格过滤 article_channel_id=='2'、剔除 post.smzdm.com 与售罄项、拦截 JS 挑战", async () => {
  const payload = JSON.stringify({
    error_code: "0",
    error_msg: "data",
    data: {
      rows: [
        {
          article_id: "1001",
          article_channel_id: "2",
          article_channel_name: "发现",
          article_title: "京造 抽纸 24包",
          article_price: "19.9元",
          article_mall: "京东",
          article_url: "http://faxian.smzdm.com/p/1001",
          article_date: "14:42",
          publish_date_lt: "1797403416",
          article_pic: "http://y.zdmimg.com/test.jpg",
          article_worthy: "12",
          article_unworthy: "1",
          article_is_sold_out: "",
          article_is_timeout: "",
        },
        {
          article_id: "1002",
          article_channel_id: "1",
          article_channel_name: "国内",
          article_title: "国内精选条目（默认过滤）",
          article_price: "9.9元",
          article_url: "https://www.smzdm.com/p/1002/",
        },
        {
          article_id: "1003",
          article_channel_id: "11",
          article_channel_name: "文章",
          article_title: "长文评测（严禁混入）",
          article_price: "#非P0兴趣规则调度",
          article_url: "https://post.smzdm.com/p/a5r03v8k/",
        },
        {
          article_id: "1004",
          article_channel_id: "2",
          article_title: "伪装 channel=2 的 post.smzdm.com",
          article_url: "https://post.smzdm.com/p/fake/",
        },
        {
          article_id: "1005",
          article_channel_id: "2",
          article_title: "已售罄商品",
          article_url: "https://www.smzdm.com/p/1005/",
          article_is_sold_out: "1",
        },
      ],
    },
  });

  const okHttp = {
    raw: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
    text: async (url: string) => makeRes(url, payload),
  } as unknown as HttpClient;

  const out = await smzdmDealsCollector.collect({
    sourceId: "api-smzdm-deals",
    config: { channels: ["2"], limit: 10 },
    cursor: null,
    maxItems: 25,
    http: okHttp,
    log: () => {},
  });
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0]!.externalId, "smzdm-1001");
  assert.equal(out.items[0]!.url, "https://www.smzdm.com/p/1001/");
  assert.equal(out.items[0]!.imageUrl, "https://y.zdmimg.com/test.jpg");
  assert.equal(out.items[0]!.publishedAt, new Date(1797403416 * 1000).toISOString());
  assert.match(out.items[0]!.title, /19\.9元/);

  // 202 JS 挑战必须明确抛错，不得静默返回空数组
  const shieldHttp = {
    raw: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
    text: async (url: string) => makeRes(url, `<script src="/C2WF946J0/probe.js"></script>`, 202, "text/html"),
  } as unknown as HttpClient;
  await assert.rejects(
    () =>
      smzdmDealsCollector.collect({
        sourceId: "api-smzdm-deals",
        config: { channels: ["2"], limit: 10 },
        cursor: null,
        maxItems: 25,
        http: shieldHttp,
        log: () => {},
      }),
    /风控\/限流.*JS 挑战/,
  );

  // 非零 error_code 必须报错
  const errHttp = {
    raw: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
    text: async (url: string) => makeRes(url, JSON.stringify({ error_code: "-1", error_msg: "Sign param not enough" })),
  } as unknown as HttpClient;
  await assert.rejects(
    () =>
      smzdmDealsCollector.collect({
        sourceId: "api-smzdm-deals",
        config: { channels: ["2"], limit: 10 },
        cursor: null,
        maxItems: 25,
        http: errHttp,
        log: () => {},
      }),
    /SMZDM API 错误/,
  );

  // 多关键词部分失败应返回 degraded 而非丢弃已成功抓到的条目
  const partialKwHttp = {
    raw: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
    text: async (url: string) => {
      if (url.includes(encodeURIComponent("立减金"))) return makeRes(url, payload);
      return makeRes(url, "rate limit", 429, "text/plain");
    },
  } as unknown as HttpClient;
  const partialOut = await smzdmDealsCollector.collect({
    sourceId: "api-smzdm-deals",
    config: { channels: ["2"], keywords: ["立减金", "云闪付"], limit: 10 },
    cursor: null,
    maxItems: 25,
    http: partialKwHttp,
    log: () => {},
  });
  assert.equal(partialOut.items.length, 1);
  assert.match(partialOut.degraded ?? "", /云闪付.*429/);

  assert.equal(SEEDS.find((s) => s.id === "api-smzdm-deals")?.enabled, false);
  assert.equal(SOURCE_SHORT["api-smzdm-deals"], "值得买好价");
});

test("PATCH /api/sources/:id 校验 itad/smzdm-deals 非法配置 & ai-queue 同批提级不重复", async () => {
  const badItadMode = await app.request("/api/sources/rss-isthereanydeal", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config: { mode: "unknown" } }),
  });
  assert.equal(badItadMode.status, 400);

  const badItadUrl = await app.request("/api/sources/rss-isthereanydeal", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config: { mode: "giveaways", fallbackRssUrl: "javascript:alert(1)" } }),
  });
  assert.equal(badItadUrl.status, 400);

  const badItadKey = await app.request("/api/sources/rss-isthereanydeal", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config: { mode: "giveaways", apiKey: "bad\nkey" } }),
  });
  assert.equal(badItadKey.status, 400);

  const badSmzdmCh = await app.request("/api/sources/api-smzdm-deals", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ config: { channels: ["2", "11"] } }),
  });
  assert.equal(badSmzdmCh.status, 400);

  // 同批先 low 后 normal 必须提级并从 freshBackfill 移除，不产生双队列重复
  const base = aiQueueStats();
  enqueueForAi([
    { itemId: 999901, url: "https://q.test/1", title: "same batch 1", summary: "", priority: "low" },
    { itemId: 999901, url: "https://q.test/1", title: "same batch 1", summary: "", priority: "normal" },
  ]);
  const mid = aiQueueStats();
  assert.ok(mid.realtimeQueued <= base.realtimeQueued + 1);
  assert.equal(mid.backfillQueued, base.backfillQueued, "同批 low+normal 提级后不得残留在 backfillQueue");
});
