import assert from "node:assert/strict";
import { join, resolve } from "node:path";
import { after, before, describe, test } from "node:test";
import { tsImport } from "tsx/esm/api";
function stubGlobals(overrides: Record<string, unknown>): () => void {
  const prev = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    prev.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    if (value === undefined) delete (globalThis as Record<string, unknown>)[key];
    else Object.defineProperty(globalThis, key, { value, configurable: true, writable: true, enumerable: true });
  }
  return () => {
    for (const [key, desc] of prev) {
      if (desc) Object.defineProperty(globalThis, key, desc);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  };
}

test("i18n：t() 与 interpolate() 防御 Object.prototype 键名，不崩溃也不泄漏原生函数", async () => {
  const restore = stubGlobals({
    window: {
      location: { search: "?lang=en", href: "https://radar.test/?lang=en", reload: () => {} },
      localStorage: { getItem: () => null, setItem: () => {} },
      navigator: { language: "en-US" },
    },
  });
  try {
    const i18n = (await tsImport("../src/web/src/lib/i18n.ts?b8=proto", import.meta.url)) as typeof import("../src/web/src/lib/i18n.ts");
    assert.equal(i18n.getLang(), "en");
    assert.doesNotThrow(() => {
      assert.equal(i18n.t("toString"), "toString");
      assert.equal(i18n.t("constructor"), "constructor");
    });
    assert.equal(i18n.t("val={toString} count={n}", { n: 3 }), "val={toString} count=3");
    assert.equal(i18n.t("ctor={constructor}", { n: 1 }), "ctor={constructor}");
  } finally {
    restore();
  }
});

test("clock：订阅者归零后重新订阅立即刷新 now，避免相对时间停滞", async () => {
  const origNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  try {
    const clock = (await tsImport("../src/web/src/lib/clock.ts?b8=resub", import.meta.url)) as typeof import("../src/web/src/lib/clock.ts");
    fakeNow += 120_000;
    const unsub1 = clock.subscribeClock(() => {});
    try { assert.equal(clock.getNowSnapshot(), fakeNow); } finally { unsub1(); }

    fakeNow += 300_000;
    const unsub2 = clock.subscribeClock(() => {});
    try { assert.equal(clock.getNowSnapshot(), fakeNow); } finally { unsub2(); }
  } finally {
    Date.now = origNow;
  }
});

test("clock：2 个订阅者只退订 1 个时保留监听与定时器，退订第 2 个才清理", async () => {
  const docListeners = new Set<() => void>();
  const doc = {
    visibilityState: "visible",
    addEventListener: (ev: string, cb: () => void) => { if (ev === "visibilitychange") docListeners.add(cb); },
    removeEventListener: (ev: string, cb: () => void) => { if (ev === "visibilitychange") docListeners.delete(cb); },
  };
  let intervalId = 0;
  let cleared = 0;
  const restore = stubGlobals({
    document: doc,
    setInterval: () => ++intervalId,
    clearInterval: () => { cleared += 1; },
  });
  const origNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  let aNotified = 0;
  let bNotified = 0;
  let unsubA: (() => void) | null = null;
  let unsubB: (() => void) | null = null;
  try {
    const clock = (await tsImport("../src/web/src/lib/clock.ts?b8=partial", import.meta.url)) as typeof import("../src/web/src/lib/clock.ts");
    unsubA = clock.subscribeClock(() => { aNotified += 1; });
    unsubB = clock.subscribeClock(() => { bNotified += 1; });
    assert.equal(docListeners.size, 1);

    unsubA();
    unsubA = null;
    assert.equal(docListeners.size, 1);
    assert.equal(cleared, 0);
    fakeNow += 5_000;
    for (const cb of docListeners) cb();
    assert.equal(aNotified, 0);
    assert.equal(bNotified, 1);
    assert.equal(clock.getNowSnapshot(), fakeNow);

    unsubB();
    unsubB = null;
    assert.equal(docListeners.size, 0);
    assert.equal(cleared, 1);
  } finally {
    if (unsubA) unsubA();
    if (unsubB) unsubB();
    Date.now = origNow;
    restore();
  }
});

test("theme：initTheme() 重复调用幂等，不累积重复 matchMedia 监听器", async () => {
  const mediaListeners: Array<() => void> = [];
  const root = { dataset: {} as Record<string, string>, style: { colorScheme: "" } };
  const restore = stubGlobals({
    localStorage: { getItem: () => null, setItem: () => {} },
    document: { documentElement: root, querySelector: () => null },
    window: {
      matchMedia: () => ({
        matches: false,
        addEventListener: (ev: string, cb: () => void) => { if (ev === "change") mediaListeners.push(cb); },
      }),
    },
  });
  try {
    const theme = (await tsImport("../src/web/src/lib/theme.ts?b8=idempotent", import.meta.url)) as typeof import("../src/web/src/lib/theme.ts");
    theme.initTheme();
    theme.initTheme();
    theme.initTheme();
    assert.equal(mediaListeners.length, 1);
  } finally {
    restore();
  }
});

test("i18n：中文分支原样返回中文并替换占位符", async () => {
  const i18n = (await tsImport("../src/web/src/lib/i18n.ts?b8=zh", import.meta.url)) as typeof import("../src/web/src/lib/i18n.ts");
  assert.equal(i18n.getLang(), "zh");
  assert.equal(i18n.t("真福利精选"), "真福利精选");
  assert.equal(i18n.t("上限 {n} 条/小时", { n: 24 }), "上限 24 条/小时");
  assert.equal(i18n.t("值={x} 未给={missing}", { x: 0 }), "值=0 未给={missing}");
});

test("clock：visibilitychange 回到前台立即刷新，退订归零后移除监听", async () => {
  const docListeners = new Set<() => void>();
  const doc = {
    visibilityState: "hidden",
    addEventListener: (ev: string, cb: () => void) => { if (ev === "visibilitychange") docListeners.add(cb); },
    removeEventListener: (ev: string, cb: () => void) => { if (ev === "visibilitychange") docListeners.delete(cb); },
  };
  const restore = stubGlobals({ document: doc });
  const origNow = Date.now;
  let fakeNow = 1_700_000_000_000;
  Date.now = () => fakeNow;
  let unsub: (() => void) | null = null;
  try {
    const clock = (await tsImport("../src/web/src/lib/clock.ts?b8=vis", import.meta.url)) as typeof import("../src/web/src/lib/clock.ts");
    fakeNow += 1_000;
    unsub = clock.subscribeClock(() => {});
    assert.equal(clock.getNowSnapshot(), fakeNow);
    assert.equal(docListeners.size, 1);

    // 后台停留 90s 定时器未触发；切回可见时应立刻补一次
    fakeNow += 90_000;
    doc.visibilityState = "visible";
    for (const cb of docListeners) cb();
    assert.equal(clock.getNowSnapshot(), fakeNow);

    // 不可见时不刷新
    fakeNow += 30_000;
    doc.visibilityState = "hidden";
    for (const cb of docListeners) cb();
    assert.equal(clock.getNowSnapshot(), fakeNow - 30_000);

    unsub();
    unsub = null;
    assert.equal(docListeners.size, 0);
  } finally {
    if (unsub) unsub();
    Date.now = origNow;
    restore();
  }
});

test("theme：change 回调只在 system 模式响应系统主题变化", async () => {
  const mediaListeners: Array<() => void> = [];
  const store = new Map<string, string>([["radar_theme", "system"]]);
  let matches = false;
  const root = { dataset: {} as Record<string, string>, style: { colorScheme: "" } };
  const restore = stubGlobals({
    localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } },
    document: { documentElement: root, querySelector: () => null },
    window: {
      matchMedia: () => ({
        get matches() { return matches; },
        addEventListener: (ev: string, cb: () => void) => { if (ev === "change") mediaListeners.push(cb); },
      }),
    },
  });
  try {
    const theme = (await tsImport("../src/web/src/lib/theme.ts?b8=change", import.meta.url)) as typeof import("../src/web/src/lib/theme.ts");
    theme.initTheme();
    assert.equal(mediaListeners.length, 1);
    assert.equal(theme.getCurrentTheme(), "light");

    let notified = 0;
    const unsub = theme.subscribeTheme(() => { notified += 1; });
    try {
      matches = true;
      for (const cb of mediaListeners) cb();
      assert.equal(theme.getCurrentTheme(), "dark");
      assert.equal(root.dataset.theme, "dark");
      assert.equal(notified, 1);

      // 手动 light 模式：系统变化不再覆盖
      store.set("radar_theme", "light");
      matches = false;
      theme.initTheme();
      assert.equal(theme.getCurrentTheme(), "light");
      matches = true;
      for (const cb of mediaListeners) cb();
      assert.equal(theme.getCurrentTheme(), "light");
      assert.equal(root.dataset.theme, "light");
      assert.equal(notified, 1);

      // 双风格切换正交于明暗模式，且写入 radar_palette / data-palette
      let paletteNotified = 0;
      const unsubPalette = theme.subscribePalette(() => { paletteNotified += 1; });
      try {
        assert.equal(theme.getCurrentPalette(), "classic");
        assert.equal(root.dataset.palette, "classic");
        theme.setPalette("liquid-glass");
        assert.equal(theme.getCurrentPalette(), "liquid-glass");
        assert.equal(root.dataset.palette, "liquid-glass");
        assert.equal(store.get("radar_palette"), "liquid-glass");
        assert.equal(root.dataset.theme, "light");
        assert.equal(paletteNotified, 1);
      } finally {
        unsubPalette();
      }
    } finally {
      unsub();
    }
  } finally {
    restore();
  }
});

test("theme：无实验开关标记的旧 liquid-glass 偏好安全回退 classic", async () => {
  const store = new Map<string, string>([["radar_palette", "liquid-glass"]]);
  const root = { dataset: {} as Record<string, string>, style: { colorScheme: "" } };
  const restore = stubGlobals({
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, v); },
      removeItem: (k: string) => { store.delete(k); },
    },
    document: { documentElement: root, querySelector: () => null },
    window: { matchMedia: () => ({ matches: false, addEventListener: () => {} }) },
  });
  try {
    const theme = (await tsImport("../src/web/src/lib/theme.ts?b8=legacy-fallback", import.meta.url)) as typeof import("../src/web/src/lib/theme.ts");
    theme.initTheme();
    assert.equal(theme.getCurrentPalette(), "classic");
    assert.equal(root.dataset.palette, "classic");
    assert.equal(store.get("radar_palette"), "classic");

    theme.setPalette("liquid-glass");
    assert.equal(theme.getCurrentPalette(), "liquid-glass");
    assert.equal(store.get("radar_experimental_visual"), "1");
    theme.setPalette("classic");
    assert.equal(theme.getCurrentPalette(), "classic");
    assert.equal(store.has("radar_experimental_visual"), false);
  } finally {
    restore();
  }
});

test("ConfirmDialog：danger 按钮使用 bg-alert-solid text-white 并具备 focus-visible / disabled 样式", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const src = readFileSync(resolve(import.meta.dirname, "../src/web/src/components/ConfirmDialog.tsx"), "utf8");
  assert.match(src, /bg-alert-solid/);
  assert.match(src, /hover:bg-alert-solid-hover/);
  assert.match(src, /focus-visible:outline/);
  assert.match(src, /disabled:cursor-not-allowed/);
  assert.doesNotMatch(src, /\bbg-alert\s+text-white\b/);
});

test("UserPushPanel：parseNumericSetting 不将 null/空串/布尔误转 0", async () => {
  const mod = (await tsImport("../src/web/src/components/UserPushPanel.tsx?b8=num", import.meta.url)) as typeof import("../src/web/src/components/UserPushPanel.tsx");
  assert.equal(mod.parseNumericSetting(null, 60), 60);
  assert.equal(mod.parseNumericSetting(undefined, 60), 60);
  assert.equal(mod.parseNumericSetting("", 60), 60);
  assert.equal(mod.parseNumericSetting("   ", 60), 60);
  assert.equal(mod.parseNumericSetting(false, 60), 60);
  assert.equal(mod.parseNumericSetting(0, 60), 0);
  assert.equal(mod.parseNumericSetting("45", 60), 45);
  assert.equal(mod.parseNumericSetting(Number.NaN, 60), 60);
});

test("UserPushPanel：onBlur 空值/非法输入不保存，有效值才提交", async () => {
  const mod = (await tsImport("../src/web/src/components/UserPushPanel.tsx?b8=onblur", import.meta.url)) as typeof import("../src/web/src/components/UserPushPanel.tsx");
  assert.equal(mod.numericSettingOnBlur(""), null);
  assert.equal(mod.numericSettingOnBlur("   "), null);
  assert.equal(mod.numericSettingOnBlur("abc"), null);
  assert.equal(mod.numericSettingOnBlur("NaN"), null);
  assert.equal(mod.numericSettingOnBlur("Infinity"), null);
  assert.equal(mod.numericSettingOnBlur("0"), 0);
  assert.equal(mod.numericSettingOnBlur("45"), 45);
  assert.equal(mod.numericSettingOnBlur(" 12 "), 12);

});

test("UserPushPanel：readErrorBody 在非 JSON 错误响应下回落 null，不抛异常", async () => {
  const mod = (await tsImport("../src/web/src/components/UserPushPanel.tsx?b8=errbody", import.meta.url)) as typeof import("../src/web/src/components/UserPushPanel.tsx");
  const nonJson = { json: async () => { throw new SyntaxError("Unexpected token <"); } } as unknown as Response;
  assert.equal(await mod.readErrorBody(nonJson), null);
  const json = { json: async () => ({ error: "配置加载失败" }) } as unknown as Response;
  assert.equal(await mod.readErrorBody(json), "配置加载失败");
  for (const body of [null, "oops", 42, [], { error: null }, { error: 123 }]) {
    const weird = { json: async () => body } as unknown as Response;
    assert.equal(await mod.readErrorBody(weird), null);
  }
});

test("PushPanel：numericFieldOnBlur 空值/非法输入返回 null，不把 Number(\"\") 夹到 min", async () => {
  const mod = (await tsImport("../src/web/src/components/PushPanel.tsx?b8=numfield", import.meta.url)) as typeof import("../src/web/src/components/PushPanel.tsx");
  assert.equal(mod.numericFieldOnBlur(""), null);
  assert.equal(mod.numericFieldOnBlur("   "), null);
  assert.equal(mod.numericFieldOnBlur("abc"), null);
  assert.equal(mod.numericFieldOnBlur("Infinity"), null);
  assert.equal(mod.numericFieldOnBlur("0"), 0);
  assert.equal(mod.numericFieldOnBlur("45"), 45);
});

let harnessUrl = "";
let appHarnessUrl = "";
let browser: import("playwright").Browser | null = null;
let viteServer: import("vite").ViteDevServer | null = null;
let viteCacheDir = "";

async function freePort(): Promise<number> {
  const { createServer } = await import("node:net");
  return await new Promise((resolvePort, reject) => {
    const srv = createServer();
    srv.once("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      const port = typeof address === "object" && address ? address.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

// 固定页面语言与时区，避免 CI（en-US / UTC）与本地中文环境行为不一致。
function newHarnessPage(browserInstance: import("playwright").Browser) {
  return browserInstance.newPage({ locale: "zh-CN", timezoneId: "Asia/Shanghai" });
}

async function launchBrowser(): Promise<import("playwright").Browser> {
  const { chromium } = await import("playwright");
  try {
    return await chromium.launch({ channel: "chrome", headless: true });
  } catch {
    return await chromium.launch({ headless: true });
  }
}

describe("推送面板组件行为（真实浏览器）", () => {
  before(async () => {
    const repoRoot = resolve(import.meta.dirname, "..");
    const port = await freePort();
    const { createServer } = await import("vite");
    const react = (await import("@vitejs/plugin-react")).default;
    // 放在仓库 node_modules/.vite-harness-*（Vite 默认缓存根，避免 Windows 临时目录权限/沙箱限制），
    // 并关闭 chokidar watch，防止一次性浏览器测试去监听 Chromium 锁住的临时文件导致 EBUSY。
    viteCacheDir = join(repoRoot, "node_modules", `.vite-harness-${process.pid}`);
    viteServer = await createServer({
      configFile: false,
      root: repoRoot,
      cacheDir: viteCacheDir,
      plugins: [react()],
      logLevel: "silent",
      server: {
        port,
        strictPort: true,
        host: "127.0.0.1",
        watch: null,
        fs: { allow: [repoRoot, resolve(repoRoot, "..")] },
      },
    });
    await viteServer.listen();
    harnessUrl = `http://127.0.0.1:${port}/tests/fixtures/push-panel-harness.html`;
    appHarnessUrl = `http://127.0.0.1:${port}/tests/fixtures/app-exposure-harness.html`;
    browser = await launchBrowser();
  });

  after(async () => {
    if (browser) await browser.close();
    if (viteServer) await viteServer.close();
    if (viteCacheDir) (await import("node:fs")).rmSync(viteCacheDir, { recursive: true, force: true });
  });

  test("PushPanel NumberField：清空保留空态，blur/Enter 不提交并回填当前值（syncPrePushLimit 真实用法）", async () => {
    assert.ok(browser, "浏览器未启动");
    const page = await newHarnessPage(browser);
    try {
      await page.goto(harnessUrl);
      const input = page.locator("#push-root input[type=number][min='5'][max='60']");
      await input.waitFor({ timeout: 30_000 });
      assert.equal(await input.inputValue(), "12");
      await input.fill("");
      assert.equal(await input.inputValue(), "", "清空后受控输入框必须保持空态，不能立刻变 0");
      await input.evaluate((el) => (el as HTMLInputElement).blur());
      assert.equal(await input.inputValue(), "12", "空值 blur 应回填当前值");
      assert.deepEqual(await page.evaluate(() => window.__pushCommits), [], "空值 blur 不应提交");
      await input.focus();
      await input.fill("");
      await input.press("Enter");
      assert.equal(await input.inputValue(), "12", "空值 Enter 应回填当前值");
      assert.deepEqual(await page.evaluate(() => window.__pushCommits), [], "空值 Enter 不应提交");
      await input.fill("20");
      await input.press("Enter");
      assert.deepEqual(await page.evaluate(() => window.__pushCommits), [], "Enter 仅进入草稿，不得立即写库");
      await page.locator("#push-root").getByRole("button", { name: "保存修改" }).click();
      await page.waitForFunction(() => (window as unknown as { __pushCommits: unknown[] }).__pushCommits.length === 1);
      assert.deepEqual(await page.evaluate(() => window.__pushCommits), [{ syncPrePushLimit: 20 }]);
    } finally {
      await page.close();
    }
  });

  test("UserPushPanel：三个数值输入清空 blur 回填当前值，不发起 PATCH", async () => {
    assert.ok(browser, "浏览器未启动");
    const page = await newHarnessPage(browser);
    try {
      await page.goto(harnessUrl);
      const fields = [
        { label: "立即单发阈值", initial: "70" },
        { label: "攒批阈值", initial: "60" },
        { label: "每小时推送上限", initial: "24" },
      ];
      for (const field of fields) {
        const input = page.locator("#user-push-root label", { hasText: field.label }).locator("input");
        await input.waitFor({ timeout: 30_000 });
        assert.equal(await input.inputValue(), field.initial);
        await input.fill("");
        assert.equal(await input.inputValue(), "", `${field.label} 清空应保持空态`);
        await input.evaluate((el) => (el as HTMLInputElement).blur());
        assert.equal(await input.inputValue(), field.initial, `${field.label} 空值 blur 应回填当前值`);
      }
      const patches = await page.evaluate(() => window.__fetchCalls.filter((c) => c.method === "PATCH"));
      assert.deepEqual(patches, [], "空值 blur 不应发起保存");
    } finally {
      await page.close();
    }
  });

  test("UserPushPanel save()：PATCH 错误体为 JSON null / error 非字符串时回落「保存失败」", async () => {
    assert.ok(browser, "浏览器未启动");
    for (const body of ["null", JSON.stringify({ error: 123 })]) {
      const page = await newHarnessPage(browser);
      try {
        await page.addInitScript((raw) => {
          (window as unknown as { __saveResponse?: { status: number; body: string } }).__saveResponse = {
            status: 500,
            body: raw,
          };
        }, body);
        await page.goto(harnessUrl);
        const toggle = page.locator("#user-push-root [role=switch]").first();
        await toggle.waitFor({ timeout: 30_000 });
        await toggle.click();
        await page.locator("#user-push-root [role=status]", { hasText: "保存失败" }).waitFor({ timeout: 5_000 });
        const text = await page.locator("#user-push-root").innerText();
        assert.ok(!text.includes("网络异常"), `错误体 ${body} 不应落到网络异常提示`);
        const patches = await page.evaluate(() => window.__fetchCalls.filter((c) => c.method === "PATCH"));
        assert.equal(patches.length, 1);
      } finally {
        await page.close();
      }
    }
  });
  // ---- 整页 App 的曝光上报（真实 Chrome，stub /api/me/preferences 与 /api/me/exposures） ----

  const appBootstrap = {
    siteMode: "public",
    loginEnabled: true,
    registrationMode: "open",
    suspendUserSessionsOnClose: false,
    minTrustLevel: 0,
    oauthConfigured: false,
    githubConfigured: false,
    devMockEnabled: false,
    adminConfigured: false,
    adminLocked: false,
    isAdmin: false,
    user: {
      id: 1,
      linuxdoId: null,
      username: "tester",
      name: "tester",
      avatarUrl: null,
      trustLevel: 0,
      rssToken: "rss-harness",
      disabled: false,
    },
    onboarding: { enabled: false, title: "", content: "", showGuideCards: false, version: 1, tourEnabled: false },
    features: { rss: true, userPush: true },
    guestHiddenCategories: [],
  };

  function appItem(id: number) {
    const ts = new Date().toISOString();
    return {
      id,
      source_id: "epic-free",
      external_id: `ext-${id}`,
      url: `https://example.com/${id}`,
      title: `Exposure Harness Item ${id}`,
      summary: "summary",
      author: null,
      category: "game",
      kind: "freebie",
      ai_quality: 80,
      image_url: null,
      tags: [],
      codes: [],
      content: null,
      price: 0,
      is_free: 1,
      obtain: "free",
      matched: [],
      score: 85,
      expires_at: null,
      published_at: ts,
      pushed_at: null,
      read_at: null,
      opened_at: null,
      read: false,
      opened: false,
      status: "active",
      starred: false,
      liked: false,
      ai: null,
      first_seen_at: ts,
      last_seen_at: ts,
    };
  }

  const appStats = {
    totals: {
      total: 2,
      active: 2,
      starred: 0,
      expired: 0,
      withCodes: 0,
      unread: 2,
      last24h: 2,
      blockRules: 0,
      aiKept: 2,
      aiRejected: 0,
      cleanFree: 2,
    },
    byCategory: [],
    bySource: [],
    features: { ai: false, push: false, pushChannel: "none" },
  };

  const prefSnapshot = {
    active: false,
    bayesianActive: false,
    reason: "cold_start",
    exposureCount: 12,
    minExposures: 20,
    totalActivity: 1.2,
    minActivity: 0.5,
    bounds: { autoMin: 0.85, autoMax: 1.15, manualMin: 0.7, manualMax: 1.3, combinedMin: 0.65, combinedMax: 1.35 },
    categories: [],
    manualOverrides: {},
    sourceClusterGates: [],
  };

  async function stubAppApi(
    page: import("playwright").Page,
    options: {
      items: ReturnType<typeof appItem>[];
      onExposure: (
        body: { itemIds: number[]; source?: string },
        attempt: number,
      ) => Promise<{ status: number; body: unknown }> | { status: number; body: unknown };
    },
  ) {
    const { DEFAULT_CHANNELS } = (await tsImport("../src/shared/channels.ts?b8=appharness", import.meta.url)) as typeof import("../src/shared/channels.ts");
    let attempt = 0;
    await page.route("**/api/**", async (route) => {
      const req = route.request();
      const path = new URL(req.url()).pathname;
      const json = (body: unknown, status = 200) =>
        route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
      if (path === "/api/auth/check") return json({ protected: false, isAdmin: false, adminHostAllowed: true });
      if (path === "/api/site/bootstrap") return json(appBootstrap);
      if (path === "/api/taxonomy")
        return json({
          categories: [],
          groups: [],
          channels: DEFAULT_CHANNELS,
          defaultChannels: DEFAULT_CHANNELS,
          channelsVersion: 0,
          channelsError: null,
          kinds: [],
          obtains: [],
        });
      if (path === "/api/items")
        return json({
          total: options.items.length,
          items: options.items,
          personal: { active: false, reason: "cold_start", exposureCount: 12, minExposures: 20 },
        });
      if (path === "/api/stats") return json(appStats);
      if (path === "/api/sources") return json({ sources: [] });
      if (path === "/api/digests") return json({ digests: [] });
      if (path === "/api/me/preferences") return json(prefSnapshot);
      if (path === "/api/me/exposures" && req.method() === "POST") {
        attempt += 1;
        const body = (req.postDataJSON() ?? {}) as { itemIds: number[]; source?: string };
        const out = await options.onExposure(body, attempt);
        return json(out.body, out.status);
      }
      // 未显式 stub 的接口（如 /api/me/push）返回 404，让 useApi 落到 error/null 而不是半截对象
      return json({ error: "not found" }, 404);
    });
  }

  test("App 曝光上报（真实 Chrome）：视口进入后 POST /api/me/exposures，偏好面板读取 /api/me/preferences stub", async () => {
    assert.ok(browser, "浏览器未启动");
    const page = await newHarnessPage(browser);
    await page.setViewportSize({ width: 1280, height: 900 });
    const posts: Array<{ itemIds: number[]; source?: string }> = [];
    try {
      await stubAppApi(page, {
        items: [appItem(101), appItem(102)],
        onExposure: (body) => {
          posts.push(body);
          return { status: 200, body: { ok: true, recorded: body.itemIds.length, skipped: 0 } };
        },
      });
      await page.goto(appHarnessUrl);
      await page.locator("[data-item-id]").first().waitFor({ timeout: 30_000 });
      const deadline = Date.now() + 12_000;
      while (!posts.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      assert.ok(posts.length > 0, "视口曝光应在 1.5s 防抖后 POST /api/me/exposures");
      assert.equal(posts[0]!.source, "web");
      assert.ok(
        posts[0]!.itemIds.includes(101) && posts[0]!.itemIds.includes(102),
        `曝光 itemIds 应包含视口内条目，实际 ${JSON.stringify(posts[0])}`,
      );

      // 打开偏好面板：触发 GET /api/me/preferences（stub），面板渲染 stub 的 exposureCount=12 / 20
      await page.getByLabel("更多操作").click();
      await page.getByRole("button", { name: "偏好画像与权重微调" }).click();
      const dialog = page.getByRole("dialog", { name: "个性化偏好与权重微调" });
      await dialog.waitFor({ timeout: 10_000 });
      await dialog.getByText("/ 20").waitFor({ timeout: 10_000 });
      const text = await dialog.innerText();
      assert.ok(text.includes("12"), `偏好面板应渲染 stub 的 exposureCount=12，实际：${text.slice(0, 200)}`);
    } finally {
      await page.close();
    }
  });

  test("App 曝光上报（真实 Chrome）：effect 重跑时在途请求失败不得让 batch 滞留在 inFlight", async () => {
    assert.ok(browser, "浏览器未启动");
    const page = await newHarnessPage(browser);
    await page.setViewportSize({ width: 1280, height: 900 });
    const posts: Array<{ itemIds: number[]; source?: string; attempt: number }> = [];
    let firstStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstStarted = resolve;
    });
    let secondResolved!: () => void;
    const secondPostPromise = new Promise<void>((resolve) => {
      secondResolved = resolve;
    });
    try {
      await stubAppApi(page, {
        items: [appItem(201), appItem(202)],
        onExposure: async (body, attempt) => {
          posts.push({ ...body, attempt });
          if (attempt === 1) {
            firstStarted();
            await new Promise((r) => setTimeout(r, 1500));
            return { status: 500, body: { error: "temporary" } };
          }
          secondResolved();
          return { status: 200, body: { ok: true, recorded: body.itemIds.length, skipped: 0 } };
        },
      });
      await page.goto(appHarnessUrl);
      await page.locator("[data-item-id]").first().waitFor({ timeout: 30_000 });
      await firstStartedPromise;
      // 触发曝光 effect 重跑（deps 含 viewMode）：旧 effect 被 disposed；在途请求 1.5s 后 500，
      // 未确认的 batch 必须回填 pending 并由新 effect 重发（修复前会滞留在 inFlight 里永不重发）。
      await page.locator("button[data-view='grid2']").click();
      await Promise.race([
        secondPostPromise,
        new Promise((_, reject) =>
          setTimeout(() => reject(new Error("旧 effect 在途失败后未重发（batch 滞留在 inFlight）")), 12_000),
        ),
      ]);
      const retry = posts.find((p) => p.attempt === 2);
      assert.ok(retry, `应发出第二次上报，实际 ${JSON.stringify(posts)}`);
      assert.equal(retry.source, "web");
      assert.ok(retry.itemIds.includes(201), `重发 batch 应包含原曝光条目，实际 ${JSON.stringify(retry)}`);
    } finally {
      await page.close();
    }
  });

  test("App 曝光上报（真实 Chrome）：700ms 内切后台再切回前台且不滚动，仍能补报视口曝光", async () => {
    assert.ok(browser, "浏览器未启动");
    const page = await newHarnessPage(browser);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.addInitScript(() => {
      let vis: DocumentVisibilityState = "visible";
      Object.defineProperty(document, "visibilityState", {
        configurable: true,
        get: () => vis,
      });
      (window as unknown as { __setVisibility: (next: DocumentVisibilityState) => void }).__setVisibility = (next) => {
        vis = next;
        document.dispatchEvent(new Event("visibilitychange"));
      };
    });
    const posts: Array<{ itemIds: number[]; source?: string }> = [];
    try {
      await stubAppApi(page, {
        items: [appItem(301), appItem(302)],
        onExposure: (body) => {
          posts.push(body);
          return { status: 200, body: { ok: true, recorded: body.itemIds.length, skipped: 0 } };
        },
      });
      await page.goto(appHarnessUrl);
      await page.locator("[data-item-id]").first().waitFor({ timeout: 30_000 });
      // 在 700ms 停留门槛到达之前立即切后台，取消挂起计时器
      await page.evaluate(() => (window as unknown as { __setVisibility: (v: DocumentVisibilityState) => void }).__setVisibility("hidden"));
      await new Promise((r) => setTimeout(r, 1100));
      assert.equal(posts.length, 0, `后台期间未满 700ms 不应上报曝光，实际 ${JSON.stringify(posts)}`);

      // 切回前台且不滚动：reobserve 触发新一轮 700ms 计时并在 1.5s 防抖后上报
      await page.evaluate(() => (window as unknown as { __setVisibility: (v: DocumentVisibilityState) => void }).__setVisibility("visible"));
      const deadline = Date.now() + 10_000;
      while (!posts.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      assert.ok(posts.length > 0, "切回前台不滚动也应在 700ms 停留后补报曝光");
      assert.equal(posts[0]!.source, "web");
      assert.ok(
        posts[0]!.itemIds.includes(301) && posts[0]!.itemIds.includes(302),
        `补报 itemIds 应包含视口内条目，实际 ${JSON.stringify(posts[0])}`,
      );
    } finally {
      await page.close();
    }
  });
});
