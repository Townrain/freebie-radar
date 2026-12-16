process.env.DATABASE_PATH = ":memory:";

import assert from "node:assert/strict";
import { test } from "node:test";
import type { HttpClient } from "../src/server/http.ts";
import type { ExternalEvent } from "../src/server/external/index.ts";
import { queryTerms, searchgalProvider, titleMatchesQuery } from "../src/server/external/searchgal.ts";

/** 组装 SearchGal 风格的逐行 JSON SSE；空帧、坏行都会被 provider 忽略。 */
function sseBody(...frames: unknown[]): string {
  return ["", ...frames.map((f) => JSON.stringify(f)), ""].join("\n");
}

function fakeHttp(body: string, seenUrls: string[] = []): HttpClient {
  return {
    raw: async (url: string) => {
      seenUrls.push(url);
      return { status: 200, url, headers: {}, body };
    },
  } as unknown as HttpClient;
}

async function runSearch(query: string, body: string, config: Record<string, unknown> = {}) {
  return searchgalProvider.search({
    query,
    limit: 30,
    config: { baseUrl: "http://searchgal.test", perSite: 8, ...config },
    timeoutMs: 1000,
    http: fakeHttp(body),
    log: () => {},
  });
}

test("SearchGal 相关度：标题必须出现全部查询词（忽略大小写、全半角与词序）", () => {
  assert.deepEqual(queryTerms("DeepSeek-R1"), ["deepseek", "r1"]);
  assert.deepEqual(queryTerms("deepseek翻译补丁"), ["deepseek", "翻译补丁"]);
  assert.deepEqual(queryTerms("ＤｅｅｐＳｅｅｋ"), ["deepseek"]);
  const terms = queryTerms("deepseek r1");
  assert.equal(titleMatchesQuery("イロヨリドリDeepSeek R1翻译补丁.rar", terms), true);
  assert.equal(titleMatchesQuery("キミノオモイDeepSeek-R1翻译补丁.rar", terms), true);
  assert.equal(titleMatchesQuery("Deep One -ディープワン-.7z", terms), false);
  assert.equal(titleMatchesQuery("小登同居生活", terms), false);
  assert.equal(titleMatchesQuery("DeepSeek 蓝色大肥鱼", terms), false, "查询词必须全部命中，不能只中 deep");
  assert.equal(titleMatchesQuery("deepseek的日常生活", terms), false);
  // 标题里的装饰符号/连字符不该把本来匹配的结果挡掉
  assert.equal(titleMatchesQuery("千恋＊万花", queryTerms("千恋万花")), true);
  assert.equal(titleMatchesQuery("deep-seek翻译补丁.rar", queryTerms("deepseek")), true);
  assert.equal(titleMatchesQuery("deep seek v3 0324翻译补丁.rar", queryTerms("deepseek翻译补丁")), true);
  assert.equal(titleMatchesQuery("Deep One -ディープワン-.7z", queryTerms("deepseek")), false);
});

test("SearchGal 相关度：拉丁短词按整词边界匹配，C++ 保留符号不降级成 c", () => {
  for (const bad of ["Mai: 舞", "Detail 设定集", "HENTAI PRISON", "AIR", "HACKAI 测试"]) {
    assert.equal(titleMatchesQuery(bad, queryTerms("AI")), false, `AI 不应命中 ${bad}`);
  }
  assert.equal(titleMatchesQuery("AI汉化", queryTerms("AI")), true);
  assert.equal(titleMatchesQuery("AI 翻译补丁", queryTerms("AI")), true);
  assert.equal(titleMatchesQuery("R180 测试", queryTerms("R18")), false);
  assert.equal(titleMatchesQuery("R18 游戏", queryTerms("R18")), true);
  assert.equal(titleMatchesQuery("v2ex 精选", queryTerms("v2")), false);
  assert.equal(titleMatchesQuery("v2 版", queryTerms("v2")), true);
  assert.equal(titleMatchesQuery("DLsite 合集", queryTerms("DL")), false);
  assert.equal(titleMatchesQuery("DL版", queryTerms("DL")), true);
  assert.deepEqual(queryTerms("C++"), ["c++"]);
  assert.deepEqual(queryTerms("C#"), ["c#"]);
  assert.equal(titleMatchesQuery("C++ Primer", queryTerms("C++")), true);
  assert.equal(titleMatchesQuery("D.C.II", queryTerms("C++")), false);
  assert.equal(titleMatchesQuery("超超超C", queryTerms("C++")), false);
  // 仍然要允许 deep-seek / A.I. 这类被标点拆开的同一个词
  assert.equal(titleMatchesQuery("deep-seek翻译补丁.rar", queryTerms("deepseek")), true);
  assert.equal(titleMatchesQuery("A.I. 翻译", queryTerms("AI")), true);
  // 长词仍允许连写子串：DeepSeekR1 / ガンシスターdeepseek 是真实标题里最常见的写法
  assert.equal(titleMatchesQuery("DeepSeekR1翻译补丁.rar", queryTerms("deepseek")), true);
  assert.equal(titleMatchesQuery("ガンシスターdeepseek-V3翻译补丁.rar", queryTerms("deepseek")), true);
});

test("SearchGal 相关度：标题超过 200 字时用完整标题匹配，不因先截断而误滤", async () => {
  const longName = "x".repeat(260) + " DeepSeek 资源";
  const body = sseBody({ result: { name: "某站", tags: [], items: [{ name: longName, url: "https://site.test/long" }] } });
  const hits = await runSearch("deepseek", body);
  assert.equal(hits.length, 1);
  assert.equal(hits[0]!.title.length, 200);
});

test("SearchGal 相关度：过滤上游整站列表噪声，只留下标题真的命中 deepseek 的条目", async () => {
  const body = sseBody(
    { total: 28 },
    { progress: { completed: 1, total: 28 } },
    {
      result: {
        name: "猫猫网盘",
        tags: ["NoReq", "SuDrive"],
        items: [
          { name: "イロヨリドリDeepSeek R1翻译补丁.rar", url: "https://catcat.cloud/a/1" },
          { name: "MiMi-deepseek-V3翻译补丁.rar", url: "https://catcat.cloud/a/2" },
        ],
      },
    },
    {
      result: {
        name: "真红小站",
        tags: ["NoReq", "SuDrive"],
        // 实测：搜 deepseek 时该站把整站最新目录（200 条，0 条含 deepseek）当结果回给了我们
        items: [
          { name: "Deep One -ディープワン-.7z", url: "https://shinnku.test/1" },
          { name: "小登同居生活", url: "https://shinnku.test/2" },
          { name: "Bible Black.rar", url: "https://shinnku.test/3" },
        ],
      },
    },
    {
      result: {
        name: "鲲Galgame",
        tags: ["NoReq"],
        items: [{ name: "deepseek的日常生活", url: "https://kungal.test/1" }],
      },
    },
    { done: true },
  );
  const hits = await runSearch("deepseek", body);
  assert.deepEqual(hits.map((h) => h.title), [
    "イロヨリドリDeepSeek R1翻译补丁.rar",
    "MiMi-deepseek-V3翻译补丁.rar",
    "deepseek的日常生活",
  ]);
  assert.equal(hits.some((h) => h.summary === "真红小站"), false);
});

test("SearchGal 相关度：无匹配时返回空数组（上游却回了整站目录），不报错也不展示噪声", async () => {
  const body = sseBody(
    { progress: { completed: 1, total: 2 } },
    {
      result: {
        name: "真红小站",
        tags: ["NoReq"],
        items: [
          { name: "[141128][CYCLET] 駄作.rar", url: "https://shinnku.test/n1" },
          { name: "[001130][Cyc] 花历.rar", url: "https://shinnku.test/n2" },
        ],
      },
    },
    { done: true },
  );
  const hits = await runSearch("zzzzqqqq123", body);
  assert.deepEqual(hits, []);
});

test("SearchGal 相关度：无关条目在占 perSite 名额之前被丢掉，后面真正匹配的条目仍能入选", async () => {
  const body = sseBody({
    result: {
      name: "某站",
      tags: [],
      items: [
        { name: "无关的最新游戏 A", url: "https://site.test/a" },
        { name: "无关的最新游戏 B", url: "https://site.test/b" },
        { name: "DeepSeek 使用笔记", url: "https://site.test/c" },
        { name: "deepseek 资源整理", url: "https://site.test/d" },
      ],
    },
  });
  const hits = await runSearch("deepseek", body, { perSite: 2 });
  assert.deepEqual(hits.map((h) => h.title), ["DeepSeek 使用笔记", "deepseek 资源整理"]);
});

test("SearchGal 相关度：纯标点查询在发 HTTP 前就返回空，不吃配额也不拿挑战页当成功空结果", async () => {
  let called = 0;
  const hits = await searchgalProvider.search({
    query: "!!!",
    limit: 30,
    config: { baseUrl: "http://searchgal.test", perSite: 8 },
    timeoutMs: 1000,
    http: { raw: async () => { called += 1; throw new Error("不应发起 HTTP 请求"); } } as unknown as HttpClient,
    log: () => {},
  });
  assert.equal(called, 0);
  assert.deepEqual(hits, []);
  assert.equal(titleMatchesQuery("任何标题", []), false);
});

test("SearchGal 相关度：上游仍按查询词命中的普通 query 不被误伤（原神/中文/日文）", async () => {
  const body = sseBody({
    result: {
      name: "鲲Galgame",
      tags: [],
      items: [
        { name: "原神 甘雨 おっぱいクリッカー", url: "https://kungal.test/g1" },
        { name: "Divinity: Original Sin 2 - Definitive Edition", url: "https://playzip.test/g2" },
      ],
    },
  });
  const hits = await runSearch("原神", body);
  assert.deepEqual(hits.map((h) => h.title), ["原神 甘雨 おっぱいクリッカー"]);
});

test("external/index：相关度过滤上线后旧缓存（含噪声）必须失效，改走一次上游", async () => {
  const { createServer } = await import("node:http");
  const { migrate, run, all, closeDb } = await import("../src/server/db.ts");
  const { hashConfig, searchExternal } = await import("../src/server/external/index.ts");
  migrate();
  let upstreamCalls = 0;
  const upstream = createServer((req, res) => {
    upstreamCalls += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(sseBody(
        { result: { name: "猫猫网盘", tags: ["NoReq"], items: [
          { name: "DeepSeek R1翻译补丁.rar", url: "https://catcat.test/1" },
        ] } },
        { result: { name: "真红小站", tags: ["NoReq"], items: [
          { name: "Deep One -ディープワン-.7z", url: "https://shinnku.test/1" },
        ] } },
        { done: true },
      ));
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", () => resolve()));
  try {
    const address = upstream.address();
    assert.ok(address && typeof address === "object");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    const row = all<{ config: string }>("SELECT config FROM external_providers WHERE id = 'searchgal'")[0]!;
    const cfgWithBase = { ...(JSON.parse(row.config) as Record<string, unknown>), baseUrl };
    run("UPDATE external_providers SET config = ? WHERE id = 'searchgal'", JSON.stringify(cfgWithBase));
    const oldKey = `deepseek|30|${hashConfig(cfgWithBase)}`; // 改动前的旧缓存键（无修订号）
    const noisy = JSON.stringify([{ title: "Deep One -ディープワン-.7z", url: "https://shinnku.test/1", summary: "真红小站", provider: "searchgal", providerLabel: "SearchGal" }]);
    run("INSERT OR REPLACE INTO external_cache (provider, q_key, hits, fetched_at) VALUES (?,?,?,?)", "searchgal", oldKey, noisy, new Date().toISOString());
    const events: ExternalEvent[] = [];
    await searchExternal({ query: "deepseek", limit: 80 }, (ev) => { events.push(ev); });
    assert.equal(upstreamCalls, 1, "旧缓存键没有修订号，不应命中；必须走一次上游");
    const providerEvent = events.find((ev) => ev.type === "provider");
    assert.ok(providerEvent && providerEvent.type === "provider");
    assert.equal(providerEvent.value.cached ?? false, false);
    assert.deepEqual(providerEvent.value.hits.map((h) => h.title), ["DeepSeek R1翻译补丁.rar"]);
    const cachedKeys = all<{ q_key: string }>("SELECT q_key FROM external_cache WHERE provider = 'searchgal'").map((r) => r.q_key);
    assert.ok(cachedKeys.some((k) => k.endsWith("|r2")), "新结果要写到带修订号的缓存键");
  } finally {
    await new Promise<void>((resolve) => upstream.close(() => resolve()));
    closeDb();
  }
});
