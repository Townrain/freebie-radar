import assert from "node:assert/strict";
import { test } from "node:test";
import { formatCapacity, normalizeModelProfile, parseCapacity, resolveReasoningValue } from "../src/shared/ai-model.ts";
import { discoverModels, discoveryUrl, ModelDiscoveryError, readModelListing } from "../src/server/enrich/model-catalog.ts";

function jsonResponse(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" }, ...init });
}

test("容量文本：K/M 后缀按十进制换算，空白表示未填", () => {
  assert.equal(parseCapacity("131072"), 131072);
  assert.equal(parseCapacity("256K"), 256_000);
  assert.equal(parseCapacity("1M"), 1_000_000);
  assert.equal(parseCapacity(" 1.5M "), 1_500_000);
  assert.equal(parseCapacity(""), undefined);
  assert.ok(Number.isNaN(parseCapacity("很多")));
});

test("容量回写：整数倍写成最短后缀，其余原样", () => {
  assert.equal(formatCapacity(1_000_000), "1M");
  assert.equal(formatCapacity(128_000), "128K");
  assert.equal(formatCapacity(131_072), "131072");
  assert.equal(formatCapacity(undefined), "");
});

test("模型档案：非法字段逐个丢弃，不影响其余字段", () => {
  const profile = normalizeModelProfile({
    contextWindow: 200_000,
    maxOutputTokens: -1,
    vision: true,
    reasoningEfforts: [
      { level: "off", value: "" },
      { level: "high", value: "high" },
      { level: "high", value: "dup" },
      { level: "medium", value: "" },
      { value: "missing-level" },
    ],
  });
  assert.equal(profile.contextWindow, 200_000);
  assert.equal(profile.maxOutputTokens, undefined, "负数不是合法容量");
  assert.equal(profile.vision, true);
  assert.deepEqual(profile.reasoningEfforts, [
    { level: "off", value: "" },
    { level: "high", value: "high" },
  ]);
});

test("思考档位解析：off 解析为 null，未声明档位返回 undefined", () => {
  const profile = normalizeModelProfile({
    reasoningEfforts: [{ level: "off", value: "" }, { level: "high", value: "high" }],
  });
  assert.deepEqual(resolveReasoningValue(profile, "off"), { level: "off", value: null });
  assert.deepEqual(resolveReasoningValue(profile, "high"), { level: "high", value: "high" });
  assert.equal(resolveReasoningValue(profile, "medium"), undefined);
  assert.equal(resolveReasoningValue(profile, ""), undefined);
});

test("列表地址：OpenAI 兼容走 /models，Anthropic 归一到 /v1/models", () => {
  assert.equal(discoveryUrl("https://gw.example/v1/", ""), "https://gw.example/v1/models");
  assert.equal(discoveryUrl("https://api.anthropic.com/v1", "anthropic"), "https://api.anthropic.com/v1/models?limit=1000");
  assert.equal(discoveryUrl("https://api.anthropic.com", "anthropic"), "https://api.anthropic.com/v1/models?limit=1000");
});

test("读列表：data 数组的容量字段多种写法都能认", () => {
  const models = readModelListing({
    data: [
      { id: "a", context_window: 200_000, max_output_tokens: 8_192 },
      { id: "b", context_length: 128_000, max_tokens: 4_096, modalities: { input: ["text", "image"] } },
      { id: "c", display_name: "C 模型", capabilities: { vision: false } },
      { no_id: true },
      { id: "" },
    ],
  });
  assert.deepEqual(models.map((m) => m.id), ["a", "b", "c"]);
  assert.equal(models[0]!.profile.contextWindow, 200_000);
  assert.equal(models[0]!.profile.maxOutputTokens, 8_192);
  assert.equal(models[1]!.profile.vision, true);
  assert.equal(models[1]!.profile.contextWindow, 128_000);
  assert.equal(models[2]!.name, "C 模型");
  assert.equal(models[2]!.profile.vision, false);
});

test("读列表：models 映射用键当 id，嵌套字段仍参与读数", () => {
  const models = readModelListing({
    models: {
      "vendor/model-a": { context_window: 64_000 },
      "vendor/model-b": { id: "canonical-b", max_output_tokens: 2_048 },
    },
  });
  assert.deepEqual(models.map((m) => m.id), ["vendor/model-a", "vendor/model-b"]);
  assert.equal(models[0]!.profile.contextWindow, 64_000);
  assert.equal(models[1]!.profile.maxOutputTokens, 2_048);
});

test("读列表：两种格式都没有时抛可展示的错误", () => {
  assert.throws(() => readModelListing({ error: "nope" }), ModelDiscoveryError);
  assert.throws(() => readModelListing(null), ModelDiscoveryError);
});

test("探测：OpenAI 协议发 Bearer，Anthropic 协议带版本头与两个鉴权头", async (t) => {
  const seen: { url: string; headers: Record<string, string> }[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    seen.push({ url: String(input), headers: Object.fromEntries(headers.entries()) });
    return jsonResponse({ data: [{ id: "m", context_window: 8_192 }] });
  }) as typeof fetch;

  const openai = await discoverModels({ baseUrl: "https://gw.example/v1", apiKey: "sk-1" }, { fetchImpl });
  assert.equal(seen[0]!.url, "https://gw.example/v1/models");
  assert.equal(seen[0]!.headers["authorization"], "Bearer sk-1");
  assert.equal(seen[0]!.headers["x-api-key"], undefined);
  assert.equal(openai.length, 1);

  const anthropic = await discoverModels(
    { baseUrl: "https://api.anthropic.com/v1", apiKey: "sk-2", protocol: "anthropic" },
    { fetchImpl },
  );
  assert.equal(seen[1]!.url, "https://api.anthropic.com/v1/models?limit=1000");
  assert.equal(seen[1]!.headers["x-api-key"], "sk-2");
  assert.equal(seen[1]!.headers["authorization"], "Bearer sk-2");
  assert.equal(seen[1]!.headers["anthropic-version"], "2023-06-01");
  assert.equal(anthropic[0]!.profile.contextWindow, 8_192);
});

test("探测：端点拒绝或非 JSON 时给出带地址与状态的错误", async (t) => {
  const unauthorized = (async () => new Response("nope", { status: 401 })) as unknown as typeof fetch;
  await assert.rejects(
    () => discoverModels({ baseUrl: "https://gw.example/v1", apiKey: "bad" }, { fetchImpl: unauthorized }),
    (err: unknown) => err instanceof ModelDiscoveryError && /401/.test(err.message) && /API Key/.test(err.message),
  );
  const html = (async () => new Response("<html>", { status: 200 })) as unknown as typeof fetch;
  await assert.rejects(
    () => discoverModels({ baseUrl: "https://gw.example/v1", apiKey: "" }, { fetchImpl: html }),
    (err: unknown) => err instanceof ModelDiscoveryError && /不是 JSON/.test(err.message),
  );
});

test("探测：地址为空时不发请求", async () => {
  let called = 0;
  const fetchImpl = (async () => {
    called += 1;
    return jsonResponse({ data: [] });
  }) as typeof fetch;
  await assert.rejects(
    () => discoverModels({ baseUrl: "  ", apiKey: "k" }, { fetchImpl }),
    (err: unknown) => err instanceof ModelDiscoveryError && /API 端点/.test(err.message),
  );
  assert.equal(called, 0);
});
