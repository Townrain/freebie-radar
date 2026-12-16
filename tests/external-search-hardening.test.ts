process.env.DATABASE_PATH = ":memory:";

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { resolve } from "node:path";
import { after, before, test } from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { tsImport } from "tsx/esm/api";
import type { HttpClient } from "../src/server/http.ts";
import type { ExternalEvent } from "../src/server/external/index.ts";

const { migrate, closeDb } = await import("../src/server/db.ts");
const { createGenericProvider } = await import("../src/server/external/generic.ts");
const { canonicalize, exportAllProviders, exportProvider, hashConfig, importProviders, saveProvider, searchExternal, testProvider } = await import("../src/server/external/index.ts");

let mockServer: Server;
let mockBaseUrl = "";
let serverHandler: ((req: IncomingMessage, res: ServerResponse) => void) | null = null;

before(async () => {
  migrate();
  mockServer = createServer((req, res) => {
    if (serverHandler) { serverHandler(req, res); return; }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [] }));
  });
  await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", () => r()));
  const addr = mockServer.address();
  assert.ok(addr && typeof addr === "object");
  mockBaseUrl = `http://127.0.0.1:${addr.port}`;
});

after(async () => {
  serverHandler = null;
  await new Promise<void>((r) => mockServer.close(() => r()));
  closeDb();
});

test("external/generic：保留 fieldMap.tags 数组，禁止 dig() 原型链遍历并拦截 CRLF 自定义头", async () => {
  let seenHeaders: Record<string, string> | undefined;
  const provider = createGenericProvider({
    id: "gen-hardening",
    label: "Gen Hardening",
    timeoutMs: 5_000,
    config: {
      url: "https://example.test/api?q={{query}}",
      headers: { "x-safe": "ok-value", "x-evil-val": "bad\r\nX-Injected: yes", "x-evil\r\nname": "1" },
      listPath: "items",
      fieldMap: { title: "name", url: "link", tags: "labels", summary: "{toString}" },
    },
  });

  const fakeHttp = {
    raw: async (_url: string, opts?: { headers?: Record<string, string> }) => {
      seenHeaders = opts?.headers;
      return {
        status: 200,
        url: "https://example.test/api?q=demo",
        headers: {},
        body: JSON.stringify({
          items: [{ name: "Tagged Resource", link: "https://example.test/r/1", labels: ["NoReq", "NoSplDrive", "Direct"] }],
        }),
      };
    },
  } as unknown as HttpClient;

  const hits = await provider.search({ query: "demo", limit: 10, config: {}, timeoutMs: 5_000, http: fakeHttp, log: () => {} });
  assert.equal(hits.length, 1);
  assert.deepEqual(hits[0]!.tags, ["NoReq", "NoSplDrive", "Direct"]);
  assert.equal(hits[0]!.summary, null);
  assert.deepEqual(seenHeaders, { "x-safe": "ok-value" });
});

test("external/index：嵌套配置（fieldMap）变更必须失效缓存，且不同 limit 互不污染", async () => {
  let upstreamCalls = 0;
  serverHandler = (_req, res) => {
    upstreamCalls += 1;
    const items = Array.from({ length: 12 }, (_, idx) => ({
      t1: `OldTitle-${idx + 1}`,
      t2: `NewTitle-${idx + 1}`,
      u: `https://example.test/res/${idx + 1}`,
    }));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items }));
  };

  saveProvider({
    id: "cache-probe", label: "Cache Probe", enabled: true,
    config: { url: `${mockBaseUrl}/s?q={{query}}`, listPath: "items", fieldMap: { title: "t1", url: "u" } },
  });

  const ev1: ExternalEvent[] = [];
  await searchExternal({ query: "nested-test", providerIds: ["cache-probe"], limit: 5 }, (e) => { ev1.push(e); });
  const p1 = ev1.find((e) => e.type === "provider");
  assert.ok(p1 && p1.type === "provider" && p1.value.ok && p1.value.hits.length === 5);

  const ev2: ExternalEvent[] = [];
  await searchExternal({ query: "nested-test", providerIds: ["cache-probe"], limit: 12 }, (e) => { ev2.push(e); });
  const p2 = ev2.find((e) => e.type === "provider");
  assert.ok(p2 && p2.type === "provider" && p2.value.ok && p2.value.hits.length === 12);

  saveProvider({
    id: "cache-probe", label: "Cache Probe", enabled: true,
    config: { url: `${mockBaseUrl}/s?q={{query}}`, listPath: "items", fieldMap: { title: "t2", url: "u" } },
  });
  const ev3: ExternalEvent[] = [];
  await searchExternal({ query: "nested-test", providerIds: ["cache-probe"], limit: 12 }, (e) => { ev3.push(e); });
  const p3 = ev3.find((e) => e.type === "provider");
  assert.ok(p3 && p3.type === "provider" && p3.value.ok);
  assert.equal(p3.value.cached ?? false, false);
  assert.equal(p3.value.hits[0]!.title, "NewTitle-1");
  assert.equal(upstreamCalls, 3);
});

test("external/index：exportProvider 脱敏覆盖 apiKey/api_key/secret/password 与敏感请求头", () => {
  saveProvider({
    id: "secret-probe", label: "Secret Probe", enabled: true,
    config: {
      url: "https://example.test/search?q={{query}}",
      token: "tok-1", apiKey: "key-2", api_key: "key-3", secret: "sec-4", password: "pwd-5",
      headers: { Authorization: "Bearer abc", "X-Auth-Token": "auth-tok", "X-Access-Token": "acc-tok", "Proxy-Authorization": "Basic xyz", Accept: "application/json" },
    },
  });
  const exported = exportProvider("secret-probe")!;
  assert.equal(exported.config.token, "");
  assert.equal(exported.config.apiKey, "");
  assert.equal(exported.config.api_key, "");
  assert.equal(exported.config.secret, "");
  assert.equal(exported.config.password, "");
  const headers = exported.config.headers as Record<string, string>;
  assert.equal(headers.Authorization, "");
  assert.equal(headers["X-Auth-Token"], "");
  assert.equal(headers["X-Access-Token"], "");
  assert.equal(headers["Proxy-Authorization"], "");
  assert.equal(headers.Accept, "application/json");
});

test("ExternalHitRow 与 SearchPage：标签查表防原型链展开，重新查询透传 skipCache", async () => {
  const { ExternalHitRow } = (await tsImport("../src/web/src/components/ExternalHitList.tsx", import.meta.url)) as typeof import("../src/web/src/components/ExternalHitList.tsx");
  const html = renderToStaticMarkup(
    React.createElement(ExternalHitRow, {
      hit: { title: "Proto Tag Check", url: "https://example.test/p", provider: "searchgal", providerLabel: "SearchGal", tags: ["toString", "constructor", "NoReq"] },
    }),
  );
  assert.doesNotMatch(html, /function toString|native code/i);
  assert.match(html, /toString/);
  assert.match(html, /constructor/);

  const searchPageSrc = readFileSync(resolve(import.meta.dirname, "../src/web/src/components/SearchPage.tsx"), "utf8");
  assert.match(searchPageSrc, /useExternalSearch\([\s\S]*?skipCache[\s\S]*?\)/);
});

/* ---- 轻量 hooks 运行时：Node 无 DOM，直接驱动 SearchPage 函数组件验证 SSE 连接行为 ---- */
type HookSlot = { deps?: unknown[]; cleanup?: (() => void) | void; value?: unknown; current?: unknown };

function createHooksHarness<P>(Component: (props: P) => unknown, props: P) {
  const hooks: HookSlot[] = [];
  let cursor = 0;
  let dirty = false;
  let pendingEffects: { index: number; fn: () => void | (() => void) }[] = [];
  const dispatcher = {
    useState(init: unknown) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { value: typeof init === "function" ? (init as () => unknown)() : init };
      const set = (next: unknown) => {
        const slot = hooks[i]!;
        const value = typeof next === "function" ? (next as (prev: unknown) => unknown)(slot.value) : next;
        if (!Object.is(slot.value, value)) {
          slot.value = value;
          dirty = true;
        }
      };
      return [hooks[i]!.value, set];
    },
    useRef(init: unknown) {
      const i = cursor++;
      if (!(i in hooks)) hooks[i] = { current: init };
      return hooks[i];
    },
    useMemo(factory: () => unknown, deps?: unknown[]) {
      const i = cursor++;
      const prev = hooks[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps![k]));
      if (changed) hooks[i] = { deps, value: factory() };
      return hooks[i]!.value;
    },
    useEffect(fn: () => void | (() => void), deps?: unknown[]) {
      const i = cursor++;
      const prev = hooks[i];
      const changed = !prev || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, k) => !Object.is(d, prev.deps![k]));
      if (changed) {
        hooks[i] = { deps, cleanup: prev?.cleanup };
        pendingEffects.push({ index: i, fn });
      }
    },
  };
  let tree: unknown;
  function flush() {
    let guard = 0;
    do {
      dirty = false;
      cursor = 0;
      pendingEffects = [];
      tree = Component(props);
      for (const { index, fn } of pendingEffects) {
        const slot = hooks[index]!;
        if (typeof slot.cleanup === "function") slot.cleanup();
        const cleanup = fn();
        slot.cleanup = typeof cleanup === "function" ? cleanup : undefined;
      }
    } while (dirty && ++guard < 20);
  }
  return { flush, get tree() { return tree; }, dispatcher };
}

type ElementLike = { type?: unknown; props?: { onClick?: () => void; children?: unknown } };

function findButton(node: unknown, label: string): ElementLike | null {
  if (Array.isArray(node)) {
    for (const item of node) {
      const hit = findButton(item, label);
      if (hit) return hit;
    }
    return null;
  }
  if (!node || typeof node !== "object") return null;
  const el = node as ElementLike;
  const children = el.props?.children;
  const text = typeof children === "string" ? children : Array.isArray(children) ? children.filter((c): c is string => typeof c === "string").join("") : "";
  if (el.type === "button" && text.includes(label) && typeof el.props?.onClick === "function") return el;
  if (children !== undefined) return findButton(children, label);
  return null;
}

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  url: string;
  closed = false;
  onmessage: ((event: { data: string }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }
  close() {
    this.closed = true;
  }
  emit(payload: unknown) {
    this.onmessage?.({ data: JSON.stringify(payload) });
  }
}

test("SearchPage：点击重查带 refresh=1，连点两次重建 EventSource 连接", async () => {
  const { SearchPage } = (await tsImport("../src/web/src/components/SearchPage.tsx", import.meta.url)) as typeof import("../src/web/src/components/SearchPage.tsx");
  const g = globalThis as unknown as Record<string, unknown>;
  const prevEventSource = g.EventSource;
  const prevFetch = g.fetch;
  const prevLocation = g.location;
  const prevHistory = g.history;
  const internals = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const prevDispatcher = internals.H;
  const harness = createHooksHarness(SearchPage, { initialQuery: "abc", initialSources: [] });
  FakeEventSource.instances = [];
  g.EventSource = FakeEventSource;
  g.fetch = async () => ({ ok: true, json: async () => ({ providers: [] }) });
  g.location = { pathname: "/", search: "" };
  g.history = { replaceState: () => {} };
  internals.H = harness.dispatcher;
  try {
    harness.flush();
    assert.equal(FakeEventSource.instances.length, 1);
    const first = FakeEventSource.instances[0]!;
    assert.equal(first.url, "/api/external/search?q=abc");

    const finishRound = (es: FakeEventSource) => {
      es.emit({ type: "provider", value: { provider: "p1", label: "P1", ok: true, hits: [] } });
      es.emit({ type: "done", providers: 1, hits: 0, existing: 0 });
      harness.flush();
    };

    finishRound(first);
    const btn1 = findButton(harness.tree, "重新查询");
    const onClick1 = btn1?.props?.onClick;
    assert.equal(typeof onClick1, "function", "搜索完成后应渲染重新查询按钮");
    onClick1!();
    harness.flush();
    assert.equal(FakeEventSource.instances.length, 2);
    assert.ok(first.closed, "重查应关闭旧连接");
    const second = FakeEventSource.instances[1]!;
    assert.match(second.url, /[?&]refresh=1(?:&|$)/);
    assert.match(second.url, /[?&]q=abc(?:&|$)/);

    finishRound(second);
    const btn2 = findButton(harness.tree, "重新查询");
    const onClick2 = btn2?.props?.onClick;
    assert.equal(typeof onClick2, "function", "第二轮完成后应再次出现重新查询按钮");
    onClick2!();
    harness.flush();
    assert.equal(FakeEventSource.instances.length, 3);
    assert.ok(second.closed, "连点重查应再次关闭旧连接并重建");
    assert.match(FakeEventSource.instances[2]!.url, /[?&]refresh=1(?:&|$)/);
  } finally {
    internals.H = prevDispatcher;
    g.EventSource = prevEventSource;
    g.fetch = prevFetch;
    g.location = prevLocation;
    g.history = prevHistory;
  }
});

test("external/index：同一配置同一 limit 命中缓存且与配置键序无关", async () => {
  let upstreamCalls = 0;
  serverHandler = (_req, res) => {
    upstreamCalls += 1;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [{ t: "Cached Title", u: "https://example.test/cache/1" }] }));
  };
  saveProvider({
    id: "cache-hit-probe", label: "Cache Hit Probe", enabled: true,
    config: { url: `${mockBaseUrl}/cache?q={{query}}`, listPath: "items", fieldMap: { title: "t", url: "u" } },
  });
  const run = async () => {
    const events: ExternalEvent[] = [];
    await searchExternal({ query: "cache-hit-query", providerIds: ["cache-hit-probe"], limit: 5 }, (e) => { events.push(e); });
    const ev = events.find((e) => e.type === "provider");
    assert.ok(ev && ev.type === "provider");
    return ev.value;
  };

  const first = await run();
  assert.equal(first.ok, true);
  assert.equal(first.cached ?? false, false);
  assert.equal(upstreamCalls, 1);

  const second = await run();
  assert.equal(second.ok, true);
  assert.equal(second.cached, true);
  assert.equal(second.hits[0]!.title, "Cached Title");
  assert.equal(upstreamCalls, 1);

  // 键序不同但值相同：命中同一缓存
  saveProvider({
    id: "cache-hit-probe", label: "Cache Hit Probe", enabled: true,
    config: { fieldMap: { url: "u", title: "t" }, listPath: "items", url: `${mockBaseUrl}/cache?q={{query}}` },
  });
  const third = await run();
  assert.equal(third.ok, true);
  assert.equal(third.cached, true);
  assert.equal(upstreamCalls, 1);
});

test("external/index：canonicalize 保留自有 __proto__ 键，只改该键值时缓存哈希变化", () => {
  const a = JSON.parse('{"__proto__":{"v":1},"url":"https://example.test/s?q={{query}}"}') as Record<string, unknown>;
  const b = JSON.parse('{"__proto__":{"v":2},"url":"https://example.test/s?q={{query}}"}') as Record<string, unknown>;
  const canon = canonicalize(a) as Record<string, unknown>;
  assert.ok(Object.keys(canon).includes("__proto__"));
  assert.match(JSON.stringify(canon), /"__proto__":\{"v":1\}/);
  assert.notEqual(hashConfig(a), hashConfig(b));
  assert.equal(JSON.stringify(canonicalize({ b: 1, a: 2 })), '{"a":2,"b":1}');
});

test("external/index：导出递归脱敏 URL query、嵌套对象与未列名 header，导出导入仍可用", () => {
  const secretPrefix = "P74SECRET";
  saveProvider({
    id: "deep-secret-probe", label: "Deep Secret Probe", enabled: true,
    config: {
      url: `https://example.test/search?key=${secretPrefix}-URL&q={{query}}&api_key=${secretPrefix}-Q2&page=2#frag`,
      headers: { "X-Goog-Api-Key": `${secretPrefix}-GOOG`, "X-API-Key": `${secretPrefix}-XAPI`, Accept: "application/json", "X-Trace": "keep-me" },
      auth: { token: `${secretPrefix}-NESTED`, user: `${secretPrefix}-USER` },
      token: `${secretPrefix}-TOKEN`,
      fieldMap: { title: "t", url: "u" },
    },
  });
  const exported = exportProvider("deep-secret-probe")!;
  const cfg = exported.config;
  assert.equal(cfg.url, "https://example.test/search?key=&q={{query}}&api_key=&page=2#frag");
  assert.equal(cfg.token, "");
  const headers = cfg.headers as Record<string, string>;
  assert.equal(headers["X-Goog-Api-Key"], "");
  assert.equal(headers["X-API-Key"], "");
  assert.equal(headers.Accept, "application/json");
  assert.equal(headers["X-Trace"], "keep-me");
  const auth = cfg.auth as Record<string, unknown>;
  assert.equal(typeof auth, "object");
  assert.equal(auth.token, "");
  assert.equal(auth.user, "");
  assert.doesNotMatch(JSON.stringify(exported), new RegExp(secretPrefix));

  // 合法 JSON 且回环导入后字段类型保持一致
  const parsed = JSON.parse(JSON.stringify(exported)) as Record<string, unknown>;
  const imported = importProviders(parsed);
  assert.equal(imported.imported, 1);
  assert.deepEqual(imported.skipped, []);
  const again = exportProvider("deep-secret-probe")!;
  assert.equal(again.config.url, cfg.url);
  assert.equal(typeof again.config.auth, "object");
  assert.deepEqual(again.config.headers, headers);

  // 全量导出同样脱敏
  const all = exportAllProviders();
  assert.doesNotMatch(JSON.stringify(all), new RegExp(secretPrefix));
  const source = all.sources.find((s) => s.id === "deep-secret-probe");
  assert.ok(source);
  assert.equal(source.config.url, cfg.url);
  assert.equal((source.config.auth as Record<string, unknown>).token, "");
});

test("external/index：provider 失败与 testProvider 的错误文本按当前配置脱敏", async () => {
  const secret = "P74ERRSECRET";
  serverHandler = (_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ items: [] }));
  };
  saveProvider({
    id: "err-secret-probe", label: "Err Secret Probe", enabled: true,
    config: { url: `${mockBaseUrl}/err?key=${secret}&q={{query}}`, listPath: secret, fieldMap: { title: "t", url: "u" } },
  });
  const events: ExternalEvent[] = [];
  await searchExternal({ query: "err-secret-query", providerIds: ["err-secret-probe"], limit: 5 }, (e) => { events.push(e); });
  const ev = events.find((e) => e.type === "provider");
  assert.ok(ev && ev.type === "provider");
  assert.equal(ev.value.ok, false);
  assert.match(ev.value.error ?? "", /\*\*\*/);
  assert.doesNotMatch(ev.value.error ?? "", new RegExp(secret));

  const tested = await testProvider("err-secret-probe");
  assert.equal(tested.ok, false);
  assert.match(tested.error ?? "", /\*\*\*/);
  assert.doesNotMatch(tested.error ?? "", new RegExp(secret));
  assert.match(tested.error ?? "", /listPath/);
});

test("ExternalHitList：已知上游标签翻译为中文文案", async () => {
  const { tagText } = (await tsImport("../src/web/src/components/ExternalHitList.tsx", import.meta.url)) as typeof import("../src/web/src/components/ExternalHitList.tsx");
  assert.equal(tagText("NoReq"), "免登录");
  assert.equal(tagText("Login"), "需登录");
  assert.equal(tagText("LoginPay"), "需付费");
  assert.equal(tagText("NoSplDrive"), "不限速盘");
  assert.equal(tagText("Direct"), "Direct");
});

test("SearchPage：只启用 SearchGal 时显示单源提示，来源筛选条仍可见", async () => {
  const { SearchPage } = (await tsImport("../src/web/src/components/SearchPage.tsx", import.meta.url)) as typeof import("../src/web/src/components/SearchPage.tsx");
  const g = globalThis as unknown as Record<string, unknown>;
  const prevEventSource = g.EventSource;
  const prevFetch = g.fetch;
  const prevLocation = g.location;
  const prevHistory = g.history;
  const internals = (React as unknown as { __CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE: { H: unknown } }).__CLIENT_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;
  const prevDispatcher = internals.H;
  const harness = createHooksHarness(SearchPage, { initialQuery: "", initialSources: [] });
  function treeText(node: unknown): string {
    if (typeof node === "string" || typeof node === "number") return String(node);
    if (Array.isArray(node)) return node.map(treeText).join(" ");
    if (node && typeof node === "object" && "props" in node) {
      const props = (node as { props?: { children?: unknown } }).props;
      return treeText(props?.children);
    }
    return "";
  }
  try {
    FakeEventSource.instances = [];
    g.EventSource = FakeEventSource;
    g.fetch = async () => ({ ok: true, json: async () => ({ providers: [
      { id: "searchgal", label: "SearchGal · Galgame", builtin: true, enabled: true },
      { id: "pansou", label: "PanSou · 网盘资源", builtin: true, enabled: false },
    ] }) });
    g.location = { pathname: "/", search: "" };
    g.history = { replaceState: () => {} };
    internals.H = harness.dispatcher;
    harness.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    harness.flush();
    const text = treeText(harness.tree);
    assert.match(text, /当前只启用了 Galgame 专用源 SearchGal/);
    assert.ok(findButton(harness.tree, "SearchGal · Galgame"), "单源时也要显示来源筛选条");
    assert.equal(findButton(harness.tree, "PanSou · 网盘资源"), null, "未启用源不应出现在筛选条");
    assert.equal(FakeEventSource.instances.length, 0, "空查询不应开 SSE");
  } finally {
    internals.H = prevDispatcher;
    g.EventSource = prevEventSource;
    g.fetch = prevFetch;
    g.location = prevLocation;
    g.history = prevHistory;
  }
});
