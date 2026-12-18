import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { after, before, test } from "node:test";
import { Hono } from "hono";
import type { HttpClient } from "../src/server/http.ts";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.AI_MODEL = "";
process.env.PUSH_CHANNEL = "telegram";
process.env.TELEGRAM_BOT_TOKEN = "123456:TEST_BOT_TOKEN_FOR_SILENCE_CHECK";
process.env.TELEGRAM_CHAT_ID = "999999";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { config } = await import("../src/server/config.ts");
const mutableConfig = config as { -readonly [K in keyof typeof config]: typeof config[K] };
const { createHttp, MaxBytesError } = await import("../src/server/http.ts");
const { flaresolverrGet, releaseFlareSession } = await import("../src/server/flaresolverr.ts");
const { rssCollector, parseFeed, DEFAULT_RSS_MAX_BYTES } = await import("../src/server/collectors/rss.ts");
const { normalizeUrl } = await import("../src/server/enrich/normalize.ts");
const {
  SEEDS,
  SOURCE_REGION_BY_ID,
  ensureSources,
  getSourceHealth,
  runSource,
} = await import("../src/server/collectors/index.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { saveAiSettings } = await import("../src/server/enrich/ai-settings.ts");
const { enqueueForAi, aiQueueStats } = await import("../src/server/enrich/ai-queue.ts");
const { flushBatch, previewPush, pushInstant, resetPushQueueForTests, restorePending, savePushSettings } = await import("../src/server/push.ts");
const { dispatchUserPush, previewUserPush, saveUserPushConfig } = await import("../src/server/user-push.ts");

function startLocalServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve) => {
    const server = createServer(handler);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address() as AddressInfo;
      resolve({
        port: addr.port,
        close: () => new Promise<void>((done) => server.close(() => done())),
      });
    });
  });
}

const app = new Hono();

before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
});

after(async () => {
  const prevFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ status: "ok" }), { status: 200 })) as typeof fetch;
  try {
    await releaseFlareSession();
  } finally {
    globalThis.fetch = prevFetch;
  }
  db.closeDb();
});

test("http：超限抛出 MaxBytesError 且 curl 不回退到 fetch 二次请求", async () => {
  let hits = 0;
  const srv = await startLocalServer((req, res) => {
    hits += 1;
    if (req.url === "/chunked") {
      res.writeHead(200, { "content-type": "application/xml" });
      for (let i = 0; i < 16; i += 1) res.write("X".repeat(1024));
      res.end();
      return;
    }
    const payload = "A".repeat(8192);
    res.writeHead(200, { "content-type": "text/plain", "content-length": String(payload.length) });
    res.end(payload);
  });
  try {
    const http = createHttp({ gapMs: 0, maxResponseBytes: 1024 });
    hits = 0;
    await assert.rejects(
      () => http.raw(`http://127.0.0.1:${srv.port}/sized`),
      (err: unknown) => err instanceof MaxBytesError && err.maxBytes === 1024,
    );
    assert.equal(hits, 1, "带 Content-Length 超限时不得回退 fetch 重拉第二遍");

    hits = 0;
    await assert.rejects(
      () => http.raw(`http://127.0.0.1:${srv.port}/chunked`),
      (err: unknown) => err instanceof MaxBytesError && err.maxBytes === 1024,
    );
    assert.equal(hits, 1, "分块流式超限时不得回退 fetch 重拉第二遍");
  } finally {
    await srv.close();
  }
});

test("flaresolverr：响应流超限时在 JSON.parse 前中止抛出 MaxBytesError 且不重放无 session 请求", async () => {
  const prevFetch = globalThis.fetch;
  const prevUrl = config.flaresolverrUrl;
  mutableConfig.flaresolverrUrl = "http://flare.maxbytes.local:8191/v1";
  let requestGetCalls = 0;

  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { cmd?: string };
    if (body.cmd === "sessions.create" || body.cmd === "sessions.destroy") {
      return new Response(JSON.stringify({ status: "ok" }), { status: 200 });
    }
    requestGetCalls += 1;
    const huge = JSON.stringify({ status: "ok", solution: { status: 200, url: "https://big.test/rss", response: "Z".repeat(8192) } });
    return new Response(huge, { status: 200, headers: { "content-type": "application/json" } });
  }) as typeof fetch;

  try {
    await releaseFlareSession();
    requestGetCalls = 0;
    await assert.rejects(
      () => flaresolverrGet("https://big.test/rss", 5_000, 1024),
      (err: unknown) => err instanceof MaxBytesError && err.maxBytes === 1024,
    );
    assert.equal(requestGetCalls, 1, "MaxBytesError 不得触发无 session 回退重试");
  } finally {
    await releaseFlareSession();
    globalThis.fetch = prevFetch;
    mutableConfig.flaresolverrUrl = prevUrl;
  }
});

test("rss：解码 <link> XML 实体（修复 &amp;utm_medium 残留）、支持 RDF 1.0（rdf:about / dc:subject）及 maxBytes 透传", async () => {
  assert.equal(DEFAULT_RSS_MAX_BYTES, 4 * 1024 * 1024);

  const openAltXml = `<?xml version="1.0" encoding="UTF-8"?>
    <rss version="2.0"><channel><title>OpenAlternative</title>
      <item>
        <title>Curbox</title>
        <link>https://openalternative.co/curbox?utm_source=openalternative.co&amp;utm_medium=rss&amp;ref=feed</link>
        <description>Open source alternative</description>
        <pubDate>Mon, 14 Dec 2026 15:00:00 GMT</pubDate>
      </item>
    </channel></rss>`;

  let seenMaxResponseBytes: number | undefined;
  const fakeHttp = {
    raw: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
    text: async (url: string, opts?: { maxResponseBytes?: number }) => {
      seenMaxResponseBytes = opts?.maxResponseBytes;
      return { status: 200, url, headers: new Headers(), bytes: Buffer.from(openAltXml), body: openAltXml, contentType: "application/xml" };
    },
  } as unknown as HttpClient;

  const out = await rssCollector.collect({
    sourceId: "rss-openalternative",
    config: { feeds: [{ id: "openalternative", url: "https://openalternative.co/rss.xml", limit: 10 }] },
    cursor: null,
    maxItems: 50,
    http: fakeHttp,
    log: () => {},
  });
  assert.equal(seenMaxResponseBytes, config.rssMaxBytes, "应默认透传 config.rssMaxBytes");
  assert.equal(out.items.length, 1);
  assert.equal(out.items[0]!.url, "https://openalternative.co/curbox?utm_source=openalternative.co&utm_medium=rss&ref=feed");
  assert.equal(normalizeUrl(out.items[0]!.url), "https://openalternative.co/curbox", "解码后 UTM/ref 全部剥干净，不残留 amp;utm_medium");

  // RDF 1.0：无 <link>，走 @_rdf:about，分类走 dc:subject，时间走 dc:date
  const rdfXml = `<?xml version="1.0" encoding="UTF-8"?>
    <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#"
             xmlns="http://purl.org/rss/1.0/"
             xmlns:dc="http://purl.org/dc/elements/1.1/">
      <channel rdf:about="https://rdf.example.test/"><title>RDF Feed</title></channel>
      <item rdf:about="https://rdf.example.test/post/1?a=1&amp;b=2">
        <title>RDF 限免测试条目</title>
        <description>免费领取测试</description>
        <dc:creator>tester</dc:creator>
        <dc:date>2026-12-15T05:41:11+09:00</dc:date>
        <dc:subject>deals</dc:subject>
      </item>
      <item rdf:about="https://rdf.example.test/post/2">
        <title>无关分类条目</title>
        <dc:subject>noise</dc:subject>
      </item>
    </rdf:RDF>`;

  const parsedRdf = parseFeed(rdfXml);
  assert.equal(parsedRdf.title, "RDF Feed");
  assert.equal(parsedRdf.items.length, 2);

  const rdfHttp = {
    raw: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
    text: async (url: string) => ({ status: 200, url, headers: new Headers(), bytes: Buffer.from(rdfXml), body: rdfXml, contentType: "application/rdf+xml" }),
  } as unknown as HttpClient;

  const rdfOut = await rssCollector.collect({
    sourceId: "rss-rdf-demo",
    config: { feeds: [{ id: "rdf-demo", url: "https://rdf.example.test/index.rdf", includeCategories: ["deals"] }] },
    cursor: null,
    maxItems: 20,
    http: rdfHttp,
    log: () => {},
  });
  assert.equal(rdfOut.items.length, 1);
  assert.equal(rdfOut.items[0]!.url, "https://rdf.example.test/post/1?a=1&b=2");
  assert.equal(rdfOut.items[0]!.author, "tester");
  assert.ok(rdfOut.items[0]!.publishedAt?.startsWith("2026-12-14T20:41:11"), `dc:date 应解析为 UTC ISO，实际 ${rdfOut.items[0]!.publishedAt}`);

  // 单 feed maxBytes 超限拦截（兜底未实现 maxResponseBytes 的 http mock）
  const hugeBody = "<rss><channel><title>Big</title><item><title>A</title><link>https://a.test/1</link><description>" + "X".repeat(2048) + "</description></item></channel></rss>";
  const hugeHttp = {
    raw: async () => { throw new Error("unused"); },
    json: async () => { throw new Error("unused"); },
    text: async (url: string) => ({ status: 200, url, headers: new Headers(), bytes: Buffer.from(hugeBody), body: hugeBody, contentType: "application/xml" }),
  } as unknown as HttpClient;
  await assert.rejects(
    () =>
      rssCollector.collect({
        sourceId: "rss-big-demo",
        config: { feeds: [{ id: "big", url: "https://big.test/rss", maxBytes: 512 }] },
        cursor: null,
        maxItems: 20,
        http: hugeHttp,
        log: () => {},
      }),
    /响应体超过上限/,
  );
});

test("source_health 与首轮静默：首轮失败不误标完成、首次成功静默不写 pushed_at、次轮恢复正常推送（含无日期条目）", async () => {
  const sourceId = "rss-first-run-test";
  db.run("DELETE FROM items WHERE source_id = ?", sourceId);
  db.run("DELETE FROM runs WHERE source_id = ?", sourceId);
  db.run("DELETE FROM source_health WHERE source_id = ?", sourceId);
  db.run("DELETE FROM sources WHERE id = ?", sourceId);
  db.run(
    "INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at) VALUES (?, '首轮测试源', 'rss', 1, ?, 1800, ?)",
    sourceId,
    JSON.stringify({ feeds: [{ id: "first-run", url: "https://first-run.test/rss" }] }),
    new Date().toISOString(),
  );

  savePushSettings({
    enabled: true,
    instantScore: 1,
    batchScore: 1,
    quietEnabled: false,
    kinds: [],
    obtainModes: [],
    categories: [],
    aiFallbackMode: "ignore_ai",
    onlyAiKeep: false,
  });

  let telegramSendCount = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("api.telegram.org")) {
      telegramSendCount += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: telegramSendCount } }), { status: 200 });
    }
    throw new Error("unexpected fetch: " + String(input));
  }) as typeof fetch;

  try {
    // 1) 第 1 轮失败：sources.last_run_at 被写入，但 source_health.first_ok_at 必须仍为 NULL
    const failingHttp = {
      raw: async () => { throw new Error("network down"); },
      json: async () => { throw new Error("network down"); },
      text: async () => { throw new Error("network down"); },
    } as unknown as HttpClient;
    const r1 = await runSource(sourceId, { http: failingHttp, log: () => {} });
    assert.equal(r1.status, "failed");
    const srcAfterFail = db.get<{ last_run_at: string | null }>("SELECT last_run_at FROM sources WHERE id = ?", sourceId)!;
    assert.ok(srcAfterFail.last_run_at, "失败轮次也会写入 sources.last_run_at");
    const healthAfterFail = getSourceHealth(sourceId)!;
    assert.equal(healthAfterFail.first_ok_at, null, "失败不能标记 first_ok_at");
    assert.equal(healthAfterFail.consecutive_fails, 1);

    // 2) 第 2 轮首次成功：条目入库但静默不推送，且绝不写 pushed_at
    const xmlRun2 = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>FirstRun</title>
        <item>
          <title>免费领取限时正版软件激活码 CODE-FIRST-1</title>
          <link>https://first-run.test/item-1</link>
          <description>0元免费领取，无需付款</description>
        </item>
      </channel></rss>`;
    const okHttp2 = {
      raw: async () => { throw new Error("unused"); },
      json: async () => { throw new Error("unused"); },
      text: async (url: string) => ({ status: 200, url, headers: new Headers(), bytes: Buffer.from(xmlRun2), body: xmlRun2, contentType: "application/xml" }),
    } as unknown as HttpClient;
    const r2 = await runSource(sourceId, { http: okHttp2, log: () => {} });
    assert.equal(r2.status, "ok");
    assert.equal(r2.inserted, 1);
    assert.equal(telegramSendCount, 0, "首次成功轮次必须静默，不得触发即时推送");

    const item1 = db.get<{ pushed_at: string | null }>("SELECT pushed_at FROM items WHERE source_id = ? AND url LIKE '%item-1'", sourceId)!;
    assert.equal(item1.pushed_at, null, "首轮静默绝不能写 pushed_at（否则会消耗 maxPerHour 配额）");
    const healthAfterOk = getSourceHealth(sourceId)!;
    assert.ok(healthAfterOk.first_ok_at, "首次成功后应写入 first_ok_at");
    assert.equal(healthAfterOk.consecutive_fails, 0, "成功后连续失败计数应清零");

    // 3) 第 3 轮新增一条无日期条目：基线已建好，应正常触发即时推送（同时验证无日期条目未被全局误杀）
    const xmlRun3 = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>FirstRun</title>
        <item>
          <title>免费领取限时正版软件激活码 CODE-FIRST-1</title>
          <link>https://first-run.test/item-1</link>
          <description>0元免费领取，无需付款</description>
        </item>
        <item>
          <title>免费领取无日期 Steam 喜加一激活码 CODE-SECOND-2</title>
          <link>https://first-run.test/item-2</link>
          <description>限时 0 元免费入库</description>
        </item>
      </channel></rss>`;
    const okHttp3 = {
      raw: async () => { throw new Error("unused"); },
      json: async () => { throw new Error("unused"); },
      text: async (url: string) => ({ status: 200, url, headers: new Headers(), bytes: Buffer.from(xmlRun3), body: xmlRun3, contentType: "application/xml" }),
    } as unknown as HttpClient;
    const r3 = await runSource(sourceId, { http: okHttp3, log: () => {} });
    assert.equal(r3.inserted, 1);
    assert.equal(telegramSendCount, 1, "次轮新发现的无日期条目应正常即时推送");
  } finally {
    globalThis.fetch = origFetch;
    savePushSettings({ enabled: false });
    db.run("DELETE FROM items WHERE source_id = ?", sourceId);
    db.run("DELETE FROM runs WHERE source_id = ?", sourceId);
    db.run("DELETE FROM source_health WHERE source_id = ?", sourceId);
    db.run("DELETE FROM sources WHERE id = ?", sourceId);
  }
});

test("ai-queue：双优先级队列始终先消费实时队列，低优队列溢出不挤丢实时条目", async () => {
  const stamp = new Date().toISOString();
  db.run("DELETE FROM items WHERE source_id = 'rss-queue-prio'");
  const insert = (ext: string, title: string) => {
    const res = db.run(
      `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, kind, score, status, is_free, obtain, first_seen_at, last_seen_at)
       VALUES ('rss-queue-prio', ?, ?, ?, ?, ?, 'software', 'freebie', 70, 'active', 1, 'free', ?, ?)`,
      ext,
      `https://queue-prio.test/${ext}`,
      `queue-prio.test/${ext}`,
      title,
      `key-${ext}`,
      stamp,
      stamp,
    );
    return Number(res.lastInsertRowid);
  };
  const idGate = insert("gate", "免费领取网关触发条目");
  const idLow = insert("low-1", "免费领取低优首轮条目");
  const idHigh = insert("high-1", "免费领取实时高优条目");

  const processedWaves: string[][] = [];
  let releaseFirstWave!: () => void;
  const firstWaveGate = new Promise<void>((resolve) => { releaseFirstWave = resolve; });
  let waveIdx = 0;

  saveAiSettings({ enabled: true, baseUrl: "http://127.0.0.1:9/v1", model: "prio-model", batchSize: 12, concurrency: 1, timeoutSec: 5, aiDedupEnabled: false });
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
    waveIdx += 1;
    const reqBody = JSON.parse(String(init?.body ?? "{}")) as { messages?: { content: string }[] };
    const userMsg = reqBody.messages?.find((m) => m.content.includes("免费领取"))?.content ?? "";
    const hits: string[] = [];
    if (userMsg.includes("网关触发")) hits.push("gate");
    if (userMsg.includes("实时高优")) hits.push("high");
    if (userMsg.includes("低优首轮")) hits.push("low");
    processedWaves.push(hits);
    if (waveIdx === 1) await firstWaveGate;
    return new Response(
      JSON.stringify({
        choices: [{
          message: {
            content: JSON.stringify([{ index: 0, keep: true, kind: "freebie", category: "software", obtain: "free", quality: 4, reason: "测试" }]),
          },
        }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    enqueueForAi([{ itemId: idGate, sourceId: "rss-queue-prio", url: "https://queue-prio.test/gate", title: "免费领取网关触发条目", summary: "免费" }]);
    await new Promise((r) => setTimeout(r, 25));

    // 在第 1 波执行期间，先塞低优再塞实时高优，并用 >500 条低优溢满低优队列验证绝不挤丢实时条目
    const lowFlood = Array.from({ length: 505 }, (_, i) => ({
      itemId: 900_000 + i,
      sourceId: "rss-queue-prio",
      url: `https://queue-prio.test/flood-${i}`,
      title: `低优占位 ${i}`,
      summary: "静默",
      priority: "low" as const,
    }));
    enqueueForAi([
      ...lowFlood,
      { itemId: idLow, sourceId: "rss-queue-prio", url: "https://queue-prio.test/low-1", title: "免费领取低优首轮条目", summary: "免费", priority: "low" },
    ]);
    enqueueForAi([{ itemId: idHigh, sourceId: "rss-queue-prio", url: "https://queue-prio.test/high-1", title: "免费领取实时高优条目", summary: "免费", priority: "normal" }]);

    const midStats = aiQueueStats();
    assert.equal(midStats.realtimeQueued, 1, "低优队列溢出绝不能挤丢实时条目");
    assert.equal(midStats.backfillQueued, 500, "低优队列应独立限制在 500 上限");

    releaseFirstWave();
    for (let i = 0; i < 40 && processedWaves.length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.deepEqual(processedWaves.slice(0, 2), [["gate"], ["high"]], "第 2 波必须先消费实时队列，绝不被 500 条低优条目阻塞");
    // 等待队列排空避免影响后续用例（模拟失败快速排空无需真实网络）
    saveAiSettings({ enabled: false, baseUrl: "", model: "" });
    for (let i = 0; i < 120 && (aiQueueStats().running || aiQueueStats().queued > 0); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
  } finally {
    releaseFirstWave();
    globalThis.fetch = origFetch;
    saveAiSettings({ enabled: false, baseUrl: "", model: "" });
    db.run("DELETE FROM items WHERE source_id = 'rss-queue-prio'");
  }
});

test("v55 迁移回填：老库已有成功运行或已有条目的源自动回填 first_ok_at，仅失败过的源保持 NULL 且重放幂等", () => {
  const now = new Date().toISOString();
  db.run("DELETE FROM source_health WHERE source_id IN ('v55-has-run', 'v55-has-item', 'v55-only-fail', 'v55-only-degraded')");
  db.run("DELETE FROM runs WHERE source_id IN ('v55-has-run', 'v55-has-item', 'v55-only-fail', 'v55-only-degraded')");
  db.run("DELETE FROM items WHERE source_id IN ('v55-has-run', 'v55-has-item', 'v55-only-fail', 'v55-only-degraded')");

  db.run("INSERT INTO runs (source_id, started_at, finished_at, status) VALUES ('v55-has-run', ?, ?, 'ok')", now, now);
  db.run("INSERT INTO runs (source_id, started_at, finished_at, status) VALUES ('v55-only-fail', ?, ?, 'failed')", now, now);
  db.run("INSERT INTO runs (source_id, started_at, finished_at, status) VALUES ('v55-only-degraded', ?, ?, 'degraded')", now, now);
  db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, kind, score, status, first_seen_at, last_seen_at)
     VALUES ('v55-has-item', 'e1', 'https://v55.test/1', 'v55.test/1', '老库已有条目', 'v55-k1', 'software', 'freebie', 60, 'active', ?, ?)`,
    now,
    now,
  );

  // 回拨 user_version 到 54 再跑 migrate()，验证 v55 回填与幂等性
  db.run("PRAGMA user_version = 54");
  const ver = db.migrate();
  assert.equal(ver, db.MIGRATION_VERSION);
  assert.ok(getSourceHealth("v55-has-run")?.first_ok_at, "老库已有 ok 运行记录的源必须回填 first_ok_at");
  assert.ok(getSourceHealth("v55-has-item")?.first_ok_at, "老库已有入库条目的源必须回填 first_ok_at");
  assert.equal(getSourceHealth("v55-only-fail"), null, "从未成功过的源不应被回填 first_ok_at");
  assert.equal(getSourceHealth("v55-only-degraded"), null, "仅有 degraded 且无入库条目的源不应被误回填 first_ok_at");

  // 再次回拨重放：幂等不报错
  db.run("PRAGMA user_version = 54");
  assert.equal(db.migrate(), db.MIGRATION_VERSION);

  db.run("DELETE FROM source_health WHERE source_id IN ('v55-has-run', 'v55-has-item', 'v55-only-fail', 'v55-only-degraded')");
  db.run("DELETE FROM runs WHERE source_id IN ('v55-has-run', 'v55-has-item', 'v55-only-fail', 'v55-only-degraded')");
  db.run("DELETE FROM items WHERE source_id IN ('v55-has-run', 'v55-has-item', 'v55-only-fail', 'v55-only-degraded')");
});

test("P0 SEEDS、rss-ggdeals 双 feed 拆分与 /api/sources region 元数据契约", async () => {
  const ids = SEEDS.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, "SEEDS 中不得有重复 id");
  assert.equal(SEEDS.length, 138, "基线 117 + P0 新增 19 + P1 新增 2 = 138");
  assert.equal(SEEDS.filter((s) => s.enabled !== false).length, 57, "默认开启：52 + 5 + 0 = 57");
  assert.equal(SEEDS.filter((s) => s.enabled === false).length, 81, "默认关闭：65 + 14 + 2 = 81");

  const bankcardIds = [
    "tg-tossichannel",
    "rss-flyformiles-hk",
    "rss-pointstalent",
    "rss-uscreditcardguide-zh",
    "rss-uscreditcards101",
    "rss-uscardforum-cc",
    "rss-uscardforum-bank",
    "rss-milelion-sg",
    "rss-doctorofcredit",
    "rss-dannydealguru",
    "rss-awardwallet",
  ];
  for (const id of bankcardIds) {
    const seed = SEEDS.find((s) => s.id === id);
    assert.ok(seed, `应包含银行卡源 ${id}`);
    assert.equal(seed.config?.categoryHint, "bankcard", `${id} 应挂独立第 27 分类 bankcard，严禁挂 finance`);
    assert.ok(seed.region && SOURCE_REGION_BY_ID.get(id) === seed.region, `${id} 必须声明顶层 region`);
    assert.equal("region" in (seed.config ?? {}), false, `${id} 的 region 不得塞入 config`);
  }

  const gg = SEEDS.find((s) => s.id === "rss-ggdeals")!;
  const ggFeeds = gg.config?.feeds as Array<{ id: string; url: string; kindHint?: string; categoryHint?: string }>;
  assert.equal(ggFeeds.length, 2);
  assert.equal(ggFeeds[0]!.id, "ggdeals-freebies");
  assert.equal(ggFeeds[0]!.kindHint, "freebie");
  assert.equal(ggFeeds[1]!.id, "ggdeals-bundles");
  assert.equal(ggFeeds[1]!.kindHint, "deal");

  const res = await app.request("/api/sources");
  assert.equal(res.status, 200);
  const body = (await res.json()) as { sources: Array<{ id: string; region?: string | null }> };
  assert.equal(body.sources.find((s) => s.id === "tg-tossichannel")?.region, "HK");
  assert.equal(body.sources.find((s) => s.id === "rss-flyformiles-hk")?.region, "HK");
  assert.equal(body.sources.find((s) => s.id === "rss-uscardforum-cc")?.region, "US");
  assert.equal(body.sources.find((s) => s.id === "rss-milelion-sg")?.region, "SG");
  assert.equal(body.sources.find((s) => s.id === "rss-openalternative")?.region, null);
});

test("http fetch 回退：凭据头（ITAD-API-Key）默认不跟随重定向，且 User-Agent 大小写无关覆盖", async () => {
  let targetHits = 0;
  let leakedKey: string | undefined;
  let seenUa: string | undefined;
  const targetSrv = await startLocalServer((req, res) => {
    targetHits += 1;
    leakedKey = typeof req.headers["itad-api-key"] === "string" ? req.headers["itad-api-key"] : undefined;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("target");
  });
  const srv = await startLocalServer((req, res) => {
    if (req.url === "/redir") {
      res.writeHead(302, { location: `http://127.0.0.1:${targetSrv.port}/leak` });
      res.end();
      return;
    }
    seenUa = typeof req.headers["user-agent"] === "string" ? req.headers["user-agent"] : undefined;
    res.writeHead(200, { "content-type": "text/plain" });
    res.end("ok");
  });
  try {
    const http = createHttp({ gapMs: 0, disableCurl: true });
    const r302 = await http.raw(`http://127.0.0.1:${srv.port}/redir`, {
      headers: { "ITAD-API-Key": "secret-itad-key" },
    });
    assert.equal(r302.status, 302, "携带 ITAD-API-Key 时 fetch 回退不得自动跟随重定向");
    assert.equal(targetHits, 0, "不得向重定向目标发起请求");
    assert.equal(leakedKey, undefined, "不得向重定向目标转发 ITAD-API-Key");

    const customUa = "smzdm_android_V10.4.1 rv:841";
    const rUa = await http.raw(`http://127.0.0.1:${srv.port}/ua`, {
      headers: { "User-Agent": customUa },
    });
    assert.equal(rUa.status, 200);
    assert.equal(seenUa, customUa, "User-Agent 应覆盖默认 user-agent，不得拼接成两个 UA");
  } finally {
    await srv.close();
    await targetSrv.close();
  }
});

test("首轮静默（AI 开启）：跳过同步审核与即时/补推，仅入低优队列", async () => {
  const sourceId = "rss-first-run-ai-test";
  db.run("DELETE FROM items WHERE source_id = ?", sourceId);
  db.run("DELETE FROM runs WHERE source_id = ?", sourceId);
  db.run("DELETE FROM source_health WHERE source_id = ?", sourceId);
  db.run("DELETE FROM sources WHERE id = ?", sourceId);
  db.run(
    "INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at) VALUES (?, 'AI首轮测试', 'rss', 1, ?, 1800, ?)",
    sourceId,
    JSON.stringify({ feeds: [{ id: "ai-first", url: "https://ai-first.test/rss" }] }),
    new Date().toISOString(),
  );
  savePushSettings({
    enabled: true,
    instantScore: 1,
    batchScore: 1,
    quietEnabled: false,
    kinds: [],
    obtainModes: [],
    categories: [],
    pushTiming: "wait_ai",
    pushAfterBackfill: true,
    onlyAiKeep: false,
  });
  saveAiSettings({ enabled: true, baseUrl: "http://127.0.0.1:9/v1", model: "silent-ai", batchSize: 10, concurrency: 1, timeoutSec: 5, aiDedupEnabled: false });

  let telegramCalls = 0;
  let releaseAi!: () => void;
  const aiGate = new Promise<void>((r) => { releaseAi = r; });
  let aiCalls = 0;
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    const u = String(input);
    if (u.includes("api.telegram.org")) {
      telegramCalls += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: telegramCalls } }), { status: 200 });
    }
    aiCalls += 1;
    await aiGate;
    return new Response(
      JSON.stringify({
        choices: [{ message: { content: JSON.stringify([{ index: 0, keep: true, kind: "freebie", category: "software", obtain: "free", quality: 5, reason: "ok" }]) } }],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;

  try {
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>T</title><item><title>免费领取 AI 首轮测试软件激活码</title><link>https://ai-first.test/1</link><description>0元免费领取</description></item></channel></rss>`;
    const fakeHttp = {
      raw: async () => { throw new Error("unused"); },
      json: async () => { throw new Error("unused"); },
      text: async (url: string) => ({ status: 200, url, headers: new Headers(), bytes: Buffer.from(xml), body: xml, contentType: "application/xml" }),
    } as unknown as HttpClient;

    // 即使 AI 响应尚未释放，runSource 也必须立即返回（证明走了异步低优队列而非同步 reviewFreshNow）
    const summary = await runSource(sourceId, { http: fakeHttp, log: () => {} });
    assert.equal(summary.status, "ok");
    assert.equal(summary.inserted, 1);
    assert.equal(telegramCalls, 0);

    releaseAi();
    for (let i = 0; i < 80 && (aiCalls === 0 || aiQueueStats().running || aiQueueStats().queued > 0); i += 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(aiCalls >= 1, "低优异步队列应完成审核");
    assert.equal(telegramCalls, 0, "首轮静默条目 pushOnApprove=false，AI 通过后也不得补推");
    const row = db.get<{ pushed_at: string | null; ai_keep: number | null }>("SELECT pushed_at, ai_keep FROM items WHERE source_id = ?", sourceId)!;
    assert.equal(row.pushed_at, null);
    assert.equal(row.ai_keep, 1);
  } finally {
    releaseAi();
    globalThis.fetch = origFetch;
    saveAiSettings({ enabled: false, baseUrl: "", model: "" });
    savePushSettings({ enabled: false });
    db.run("DELETE FROM items WHERE source_id = ?", sourceId);
    db.run("DELETE FROM runs WHERE source_id = ?", sourceId);
    db.run("DELETE FROM source_health WHERE source_id = ?", sourceId);
    db.run("DELETE FROM sources WHERE id = ?", sourceId);
  }
});

test("bankcard 周期去重：全局攒批/预览与个人推送/预览均命中 bc: 周期键且保留 title_key", async () => {
  resetPushQueueForTests();
  const src = "tg-tossichannel";
  const nowIso = new Date().toISOString();
  db.run("DELETE FROM user_push_deliveries");
  db.run("DELETE FROM user_push_configs");
  db.run("DELETE FROM users WHERE username = 'bc-dedup-user'");
  db.run("DELETE FROM items WHERE source_id = ?", src);

  const insertItem = (ext: string, title: string, score: number, pushedAt: string | null) =>
    Number(
      db.run(
        `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, kind, score, status, is_free, obtain, ai_keep, published_at, first_seen_at, last_seen_at, pushed_at)
         VALUES (?, ?, ?, ?, ?, '', 'bankcard', 'freebie', ?, 'active', 1, 'free', 1, ?, ?, ?, ?)`,
        src, ext, `https://bc-push.test/${ext}`, `bc-push.test/${ext}`, title, score, nowIso, nowIso, nowIso, pushedAt,
      ).lastInsertRowid,
    );

  const sentId = insertItem("p-sent", "招行 微信立减金 2 元活动", 90, nowIso);
  const dupBatchId = insertItem("p-dup", "招商银行 微信立减金 5 元领取", 65, null);
  const otherBankId = insertItem("p-icbc", "工商银行 微信立减金 5 元领取", 65, null);

  // 1) 全局预览 & 攒批去重
  savePushSettings({
    enabled: true,
    instantScore: 85,
    batchScore: 60,
    batchIntervalMin: 30,
    quietEnabled: false,
    dedupeByTitle: true,
    kinds: [],
    obtainModes: [],
    categories: [],
    aiFallbackMode: "ignore_ai",
    onlyAiKeep: false,
  });
  const globalPrev = previewPush(20);
  assert.ok(globalPrev.rejectedBy.duplicate >= 1, "全局预览应将同月同银行周期重复项计为 duplicate");

  const sentBodies: string[] = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).includes("api.telegram.org")) {
      sentBodies.push(String(init?.body ?? ""));
      return new Response(JSON.stringify({ ok: true, result: { message_id: sentBodies.length } }), { status: 200 });
    }
    throw new Error("unexpected fetch: " + String(input));
  }) as typeof fetch;

  try {
    // 直写 push_pending 绕过 pushInstant，验证 flushBatch 二次回查后会带上 category/publishedAt 与已推种子去重
    db.run("DELETE FROM push_pending");
    db.run("DELETE FROM push_pending_claims");
    resetPushQueueForTests();
    db.run(
      "INSERT INTO push_pending (item_id, source_id, payload, created_at) VALUES (?, ?, ?, ?)",
      dupBatchId,
      src,
      JSON.stringify({
        item: { id: dupBatchId, title: "招商银行 微信立减金 5 元领取", url: "https://bc-push.test/p-dup", score: 65, codes: [], expiresAt: null },
        subHits: [],
        route: null,
        reason: "batch",
      }),
      nowIso,
    );
    db.run(
      "INSERT INTO push_pending (item_id, source_id, payload, created_at) VALUES (?, ?, ?, ?)",
      otherBankId,
      src,
      JSON.stringify({
        item: { id: otherBankId, title: "工商银行 微信立减金 5 元领取", url: "https://bc-push.test/p-icbc", score: 65, codes: [], expiresAt: null },
        subHits: [],
        route: null,
        reason: "batch",
      }),
      nowIso,
    );
    restorePending();
    sentBodies.length = 0;
    const flushed = await flushBatch(true);
    assert.equal(flushed, 1, "全局攒批应拦截同月招行周期重复项，仅发送工行项");
    const dupRow = db.get<{ pushed_at: string | null }>("SELECT pushed_at FROM items WHERE id = ?", dupBatchId)!;
    const icbcRow = db.get<{ pushed_at: string | null; title_key: string | null }>("SELECT pushed_at, title_key FROM items WHERE id = ?", otherBankId)!;
    assert.equal(dupRow.pushed_at, null);
    assert.ok(icbcRow.pushed_at);
    assert.ok(icbcRow.title_key?.startsWith("bc:icbc:wx-lijianjin:"), `攒批推送落库应写入 bc: 周期键，实际 ${icbcRow.title_key}`);

    // 2) 个人推送 & 个人预览：recentUserSeeds 与 previewEntries 带上 category/publishedAt 且传同一引用
    const userId = Number(
      db.run(
        `INSERT INTO users (linuxdo_id, username, name, trust_level, disabled, rss_token, created_at, last_login_at)
         VALUES (88801, 'bc-dedup-user', 'BC User', 2, 0, 'tok-bc-dedup', ?, ?)`,
        nowIso, nowIso,
      ).lastInsertRowid,
    );
    saveUserPushConfig(userId, {
      enabled: true,
      botToken: "123456:fake_test_token_0123456789",
      chatId: "777777",
      instantScore: 60,
      batchScore: 50,
      quietEnabled: false,
      dedupeByTitle: true,
      kinds: [],
      obtainModes: [],
      categories: [],
      aiFallbackMode: "ignore_ai",
      onlyAiKeep: false,
    });
    db.run(
      `INSERT INTO user_push_deliveries (user_id, item_id, title_key, status, reason, route_name, queued_at, sent_at)
       VALUES (?, ?, 'bc:cmb', 'sent', 'instant', NULL, ?, ?)`,
      userId, sentId, nowIso, nowIso,
    );

    const userPrev = previewUserPush(userId, 20);
    assert.ok((userPrev.rejectedBy.duplicate ?? 0) >= 1, "个人预览应识别同月招行周期重复项");

    const userDupId = insertItem("p-user-dup", "招商银行 微信立减金 8 元", 90, null);
    sentBodies.length = 0;
    const userSent = await dispatchUserPush(src, [
      { id: userDupId, title: "招商银行 微信立减金 8 元", url: "https://bc-push.test/p-user-dup", score: 90, codes: [], expiresAt: null, isFree: true, aiKeep: true, kind: "freebie", category: "bankcard", obtain: "free", publishedAt: nowIso },
    ]);
    assert.equal(userSent, 0, "个人推送 recentUserSeeds 应拦截同月招行周期重复项");
    assert.equal(sentBodies.length, 0);
  } finally {
    globalThis.fetch = origFetch;
    resetPushQueueForTests();
    savePushSettings({ enabled: false });
    db.run("DELETE FROM user_push_deliveries");
    db.run("DELETE FROM user_push_configs");
    db.run("DELETE FROM users WHERE username = 'bc-dedup-user'");
    db.run("DELETE FROM items WHERE source_id = ?", src);
  }
});

test("push 落库保留既有非空 title_key（即时与攒批均不覆盖，空串仍回填）", async () => {
  const src = "tg-tossichannel";
  const nowIso = new Date().toISOString();
  db.run("DELETE FROM push_pending");
  db.run("DELETE FROM push_pending_claims");
  db.run("DELETE FROM items WHERE source_id = ?", src);
  resetPushQueueForTests();

  const insertItem = (ext: string, title: string, score: number, presetKey: string) =>
    Number(
      db.run(
        `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, kind, score, status, is_free, obtain, ai_keep, published_at, first_seen_at, last_seen_at, pushed_at)
         VALUES (?, ?, ?, ?, ?, ?, 'bankcard', 'freebie', ?, 'active', 1, 'free', 1, ?, ?, ?, NULL)`,
        src, ext, `https://bc-keep.test/${ext}`, `bc-keep.test/${ext}`, title, presetKey, score, nowIso, nowIso, nowIso,
      ).lastInsertRowid,
    );

  const instBcId = insertItem("k-inst-bc", "招商银行 微信立减金 6 元领取", 92, "bc:cmb:preset-keep");
  const instPlainId = insertItem("k-inst-plain", "交通银行 信用卡首刷达标免费领取 50 元", 92, "plain-key-inst");
  const instEmptyId = insertItem("k-inst-empty", "农业银行 微信立减金 3 元领取", 92, "");
  const batchBcId = insertItem("k-batch-bc", "工商银行 微信立减金 6 元领取", 68, "bc:icbc:preset-keep");
  const batchPlainId = insertItem("k-batch-plain", "浦发银行 信用卡消费达标免费领取 50 元", 68, "plain-key-batch");
  const batchEmptyId = insertItem("k-batch-empty", "建设银行 微信立减金 3 元领取", 68, "");

  savePushSettings({
    enabled: true,
    instantScore: 85,
    batchScore: 60,
    batchIntervalMin: 30,
    maxPerInstant: 10,
    maxPerHour: 100,
    quietEnabled: false,
    dedupeByTitle: true,
    kinds: [],
    obtainModes: [],
    categories: [],
    aiFallbackMode: "ignore_ai",
    onlyAiKeep: false,
  });

  const origFetch = globalThis.fetch;
  let msgSeq = 0;
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    if (String(input).includes("api.telegram.org")) {
      msgSeq += 1;
      return new Response(JSON.stringify({ ok: true, result: { message_id: msgSeq } }), { status: 200 });
    }
    throw new Error("unexpected fetch: " + String(input));
  }) as typeof fetch;

  try {
    // 1) 即时推送路径（push.ts:1301）
    const sent = await pushInstant(src, [
      { id: instBcId, title: "招商银行 微信立减金 6 元领取", url: "https://bc-keep.test/k-inst-bc", score: 92, codes: [], expiresAt: null, isFree: true, aiKeep: true, kind: "freebie", category: "bankcard", obtain: "free", publishedAt: nowIso },
      { id: instPlainId, title: "交通银行 信用卡首刷达标免费领取 50 元", url: "https://bc-keep.test/k-inst-plain", score: 92, codes: [], expiresAt: null, isFree: true, aiKeep: true, kind: "freebie", category: "bankcard", obtain: "free", publishedAt: nowIso },
      { id: instEmptyId, title: "农业银行 微信立减金 3 元领取", url: "https://bc-keep.test/k-inst-empty", score: 92, codes: [], expiresAt: null, isFree: true, aiKeep: true, kind: "freebie", category: "bankcard", obtain: "free", publishedAt: nowIso },
    ]);
    assert.equal(sent, 3);
    const getRow = (id: number) => db.get<{ pushed_at: string | null; title_key: string }>("SELECT pushed_at, title_key FROM items WHERE id = ?", id)!;
    assert.ok(getRow(instBcId).pushed_at);
    assert.equal(getRow(instBcId).title_key, "bc:cmb:preset-keep", "即时推送不得覆盖既有 bc: title_key");
    assert.equal(getRow(instPlainId).title_key, "plain-key-inst", "即时推送不得覆盖既有普通 title_key");
    assert.ok(getRow(instEmptyId).title_key.startsWith("bc:abc:wx-lijianjin:"), `即时推送应对空 title_key 回填，实际 ${getRow(instEmptyId).title_key}`);

    // 2) 攒批推送路径（push.ts:1579）
    for (const [id, ext, title] of [
      [batchBcId, "k-batch-bc", "工商银行 微信立减金 6 元领取"],
      [batchPlainId, "k-batch-plain", "浦发银行 信用卡消费达标免费领取 50 元"],
      [batchEmptyId, "k-batch-empty", "建设银行 微信立减金 3 元领取"],
    ] as const) {
      db.run(
        "INSERT INTO push_pending (item_id, source_id, payload, created_at) VALUES (?, ?, ?, ?)",
        id,
        src,
        JSON.stringify({ item: { id, title, url: `https://bc-keep.test/${ext}`, score: 68, codes: [], expiresAt: null }, subHits: [], route: null, reason: "batch" }),
        nowIso,
      );
    }
    restorePending();
    const flushed = await flushBatch(true);
    assert.equal(flushed, 3);
    assert.ok(getRow(batchBcId).pushed_at);
    assert.equal(getRow(batchBcId).title_key, "bc:icbc:preset-keep", "攒批推送不得覆盖既有 bc: title_key");
    assert.equal(getRow(batchPlainId).title_key, "plain-key-batch", "攒批推送不得覆盖既有普通 title_key");
    assert.ok(getRow(batchEmptyId).title_key.startsWith("bc:ccb:wx-lijianjin:"), `攒批推送应对空 title_key 回填，实际 ${getRow(batchEmptyId).title_key}`);
  } finally {
    globalThis.fetch = origFetch;
    db.run("DELETE FROM push_pending");
    db.run("DELETE FROM push_pending_claims");
    resetPushQueueForTests();
    savePushSettings({ enabled: false });
    db.run("DELETE FROM items WHERE source_id = ?", src);
  }
});
