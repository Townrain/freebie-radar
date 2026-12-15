import assert from "node:assert/strict";
import { after, before, test } from "node:test";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "telegram";
process.env.TELEGRAM_BOT_TOKEN = "123456:TEST_TOKEN_ABCDEFGHIJKLMNOP";
process.env.TELEGRAM_CHAT_ID = "99887766";
process.env.TELEGRAM_INTERACTIVE = "true";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { buildPreferenceProfile, clearPersonalizeCache, SELFHOST_USER_ID } = await import("../src/server/personalize.ts");
const { ensureSources } = await import("../src/server/collectors/index.ts");
const push = await import("../src/server/push.ts");
const digest = await import("../src/server/digest.ts");
const telegram = await import("../src/server/telegram.ts");
const {
  buildBatchFooterKeyboard,
  buildItemFeedbackKeyboard,
  handleTelegramUpdate,
  renderPrefsPanel,
  restoreSelfhostHiddenItem,
  safeTelegramWebUrl,
  telegramBotEnabled,
  toggleSelfhostItemFeedback,
} = await import("../src/server/telegram-bot.ts");
import type { TelegramBotDeps } from "../src/server/telegram-bot.ts";
import type { InlineKeyboardMarkup } from "../src/server/telegram.ts";

const DAY = 86_400_000;
const NOW = Date.now();
const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

before(() => {
  db.migrate();
  ensureSources();
});
after(() => db.closeDb());

let seq = 0;
function makeItem(category: string, title?: string): number {
  const n = ++seq;
  const published = iso(0);
  const res = db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, category, score, published_at, first_seen_at, last_seen_at)
     VALUES ('tg-test-src', ?, ?, ?, ?, ?, 75, ?, ?, ?)`,
    `tg-ext-${n}`,
    `https://example.com/tg/${n}`,
    `https://example.com/tg/${n}`,
    title ?? `TG 测试条目 #${n}`,
    category,
    published,
    published,
    published,
  );
  return Number(res.lastInsertRowid);
}

function createMockDeps(expectedChatId = "99887766") {
  const calls = {
    sent: [] as Array<{ text: string; replyMarkup?: InlineKeyboardMarkup }>,
    answered: [] as Array<{ id: string; text?: string }>,
    editedMarkup: [] as Array<{ chatId: string; messageId: number; replyMarkup: InlineKeyboardMarkup }>,
    editedText: [] as Array<{ chatId: string; messageId: number; text: string; replyMarkup?: InlineKeyboardMarkup }>,
  };
  const deps: TelegramBotDeps = {
    expectedChatId,
    sendMessage: async (text, replyMarkup) => { calls.sent.push({ text, replyMarkup }); },
    answerCallback: async (id, text) => { calls.answered.push({ id, text }); },
    editReplyMarkup: async (chatId, messageId, replyMarkup) => { calls.editedMarkup.push({ chatId, messageId, replyMarkup }); },
    editMessageText: async (chatId, messageId, text, replyMarkup) => { calls.editedText.push({ chatId, messageId, text, replyMarkup }); },
  };
  return { deps, calls };
}

test("自建站开启 TELEGRAM_INTERACTIVE 时启用交互 Bot 并生成合法按钮", () => {
  assert.equal(telegramBotEnabled(), true);
  const kb = buildItemFeedbackKeyboard(42);
  assert.equal(kb.inline_keyboard.length, 1);
  assert.deepEqual(
    kb.inline_keyboard[0]?.map((b) => ("callback_data" in b ? b.callback_data : "")),
    ["fb:l:42", "fb:s:42", "fb:h:42"],
  );
  const footer = buildBatchFooterKeyboard("");
  assert.equal(footer.inline_keyboard[0]?.[0]?.text, "🎛 我的偏好面板");
  assert.deepEqual(footer.inline_keyboard[0]?.[0], { text: "🎛 我的偏好面板", callback_data: "panel:open" });
  assert.equal(footer.inline_keyboard[0]?.length, 1);

  // 本地/非法 PUBLIC_BASE_URL 不得进 Telegram url 按钮，避免 400 BUTTON_URL_INVALID 永久失败
  assert.equal(safeTelegramWebUrl("http://localhost:8788"), null);
  assert.equal(safeTelegramWebUrl("http://127.0.0.1:8788"), null);
  assert.equal(safeTelegramWebUrl("http://[::1]:8788"), null);
  assert.equal(safeTelegramWebUrl("ftp://example.com"), null);
  assert.equal(safeTelegramWebUrl("not-a-url"), null);
  assert.equal(buildBatchFooterKeyboard("http://localhost:8788").inline_keyboard[0]?.length, 1);

  const footerWithWeb = buildBatchFooterKeyboard("https://radar.example.com");
  assert.equal(footerWithWeb.inline_keyboard[0]?.length, 2);
  assert.deepEqual(footerWithWeb.inline_keyboard[0]?.[1], { text: "🌐 打开工作台", url: "https://radar.example.com" });
});

test("toggleSelfhostItemFeedback 正确切换点赞/收藏/不想看并保持 routes.ts 字段口径", () => {
  const id = makeItem("ai", "免费 AI 额度");
  const t1 = iso(0);

  const rLike = toggleSelfhostItemFeedback(id, "l", t1);
  assert.equal(rLike.ok, true);
  let row = db.get<{ liked: number; liked_at: string | null; starred: number; starred_at: string | null; status: string; ignored_at: string | null; ignored_by: string | null; deleted_at: string | null }>(
    "SELECT liked, liked_at, starred, starred_at, status, ignored_at, ignored_by, deleted_at FROM items WHERE id = ?",
    id,
  );
  assert.equal(row?.liked, 1);
  assert.equal(row?.liked_at, t1);

  const rStar = toggleSelfhostItemFeedback(id, "s", t1);
  assert.equal(rStar.ok, true);
  row = db.get("SELECT liked, liked_at, starred, starred_at, status, ignored_at, ignored_by, deleted_at FROM items WHERE id = ?", id);
  assert.equal(row?.starred, 1);
  assert.equal(row?.starred_at, t1);

  const rHide = toggleSelfhostItemFeedback(id, "h", t1);
  assert.equal(rHide.ok, true);
  row = db.get("SELECT liked, liked_at, starred, starred_at, status, ignored_at, ignored_by, deleted_at FROM items WHERE id = ?", id);
  assert.equal(row?.status, "ignored");
  assert.equal(row?.ignored_at, t1);
  assert.equal(row?.ignored_by, "user");

  // 模拟软删后再通过 Bot 恢复，必须同步清掉 deleted_at / ignored_at / ignored_by
  db.run("UPDATE items SET deleted_at = ? WHERE id = ?", t1, id);
  const rRestore = toggleSelfhostItemFeedback(id, "h", t1);
  assert.equal(rRestore.ok, true);
  row = db.get("SELECT liked, liked_at, starred, starred_at, status, ignored_at, ignored_by, deleted_at FROM items WHERE id = ?", id);
  assert.equal(row?.status, "active");
  assert.equal(row?.ignored_at, null);
  assert.equal(row?.ignored_by, null);
  assert.equal(row?.deleted_at, null);

  const missing = toggleSelfhostItemFeedback(999999, "l");
  assert.equal(missing.ok, false);

  // expired / review 条目不允许通过反馈按钮翻转状态
  const expiredId = makeItem("ai", "已过期条目");
  db.run("UPDATE items SET status = 'expired' WHERE id = ?", expiredId);
  assert.equal(toggleSelfhostItemFeedback(expiredId, "h").ok, false);

  // 恢复时重判屏蔽集合（如隐藏期间新增的屏蔽规则）
  const blockedId = makeItem("ai", "命中新屏蔽词的福利");
  toggleSelfhostItemFeedback(blockedId, "h", t1);
  db.run(
    "INSERT INTO block_rules (pattern, mode, scope, enabled, created_at) VALUES ('命中新屏蔽词', 'keyword', 'all', 1, ?)",
    t1,
  );
  const restoredBlocked = restoreSelfhostHiddenItem(blockedId);
  assert.equal(restoredBlocked.ok, true);
  assert.equal(
    db.get<{ n: number }>("SELECT COUNT(*) AS n FROM blocked_keyword_items WHERE item_id = ?", blockedId)?.n,
    1,
  );
  db.run("DELETE FROM block_rules WHERE pattern = '命中新屏蔽词'");
  db.run("DELETE FROM blocked_keyword_items WHERE item_id = ?", blockedId);
});

test("handleTelegramUpdate 校验 chat_id 并支持 /prefs、内联反馈与撤销恢复", async () => {
  const id = makeItem("vps", "黑五特价 VPS");
  const { deps, calls } = createMockDeps("99887766");

  // 未授权会话发 /prefs 被忽略
  await handleTelegramUpdate(
    { update_id: 1, message: { message_id: 10, chat: { id: 111111 }, text: "/prefs" } },
    deps,
  );
  assert.equal(calls.sent.length, 0);

  // 授权会话发 /prefs 返回偏好面板
  await handleTelegramUpdate(
    { update_id: 2, message: { message_id: 11, chat: { id: 99887766 }, text: "/prefs@mybot" } },
    deps,
  );
  assert.equal(calls.sent.length, 1);
  assert.match(calls.sent[0]!.text, /个性化偏好面板/);

  // 未授权会话点回调按钮被拒绝且不写库
  await handleTelegramUpdate(
    {
      update_id: 3,
      callback_query: { id: "cb-unauth", data: "fb:l:" + id, message: { message_id: 20, chat: { id: 222222 } } },
    },
    deps,
  );
  assert.equal(calls.answered.at(-1)?.text, "无权限操作");
  assert.equal(db.get<{ liked: number }>("SELECT liked FROM items WHERE id = ?", id)?.liked, 0);

  // 授权会话点点赞与不想看
  await handleTelegramUpdate(
    {
      update_id: 4,
      callback_query: { id: "cb-like", data: "fb:l:" + id, message: { message_id: 21, chat: { id: 99887766 } } },
    },
    deps,
  );
  assert.equal(calls.editedMarkup.length, 1);
  assert.equal(calls.editedMarkup[0]!.replyMarkup.inline_keyboard[0]?.[0]?.text, "✅ 已点赞");

  await handleTelegramUpdate(
    {
      update_id: 5,
      callback_query: { id: "cb-hide", data: "fb:h:" + id, message: { message_id: 21, chat: { id: 99887766 } } },
    },
    deps,
  );
  assert.equal(db.get<{ status: string }>("SELECT status FROM items WHERE id = ?", id)?.status, "ignored");

  // 点击攒批/日报脚注「🎛 我的偏好面板」（panel:open）应新发面板消息，不能覆盖原消息正文
  const sentBefore = calls.sent.length;
  const editedBefore = calls.editedText.length;
  await handleTelegramUpdate(
    {
      update_id: 60,
      callback_query: { id: "cb-panel-open", data: "panel:open", message: { message_id: 21, chat: { id: 99887766 } } },
    },
    deps,
  );
  assert.equal(calls.sent.length, sentBefore + 1);
  assert.equal(calls.editedText.length, editedBefore, "panel:open 不得调用 editMessageText 覆盖原推送/日报");
  assert.match(calls.sent.at(-1)!.text, /个性化偏好面板/);

  // 打开最近不想看并一键恢复
  await handleTelegramUpdate(
    {
      update_id: 6,
      callback_query: { id: "cb-panel-hidden", data: "panel:hidden", message: { message_id: 22, chat: { id: 99887766 } } },
    },
    deps,
  );
  assert.match(calls.editedText.at(-1)!.text, /黑五特价 VPS/);

  await handleTelegramUpdate(
    {
      update_id: 7,
      callback_query: { id: "cb-undo", data: "undo:h:" + id, message: { message_id: 22, chat: { id: 99887766 } } },
    },
    deps,
  );
  assert.equal(db.get<{ status: string }>("SELECT status FROM items WHERE id = ?", id)?.status, "active");

  // 双击 / 重复点击 undo:h 必须幂等保持 active，不能反手重新拉黑
  await handleTelegramUpdate(
    {
      update_id: 8,
      callback_query: { id: "cb-undo-dup", data: "undo:h:" + id, message: { message_id: 22, chat: { id: 99887766 } } },
    },
    deps,
  );
  assert.equal(db.get<{ status: string }>("SELECT status FROM items WHERE id = ?", id)?.status, "active");
  assert.equal(calls.answered.at(-1)?.text, "该条目已处于显示状态");
});

test("通过 Bot 积累的反馈会直接驱动个性化偏好画像并在 /prefs 中展示", () => {
  const digestItemIds: number[] = [];
  for (let i = 0; i < 12; i += 1) {
    const id = makeItem("ai", `AI 福利 ${i}`);
    digestItemIds.push(id);
    if (i < 6) toggleSelfhostItemFeedback(id, "s", iso(1));
  }
  for (let i = 0; i < 12; i += 1) {
    const id = makeItem("game", `游戏福利 ${i}`);
    digestItemIds.push(id);
    if (i < 6) toggleSelfhostItemFeedback(id, "h", iso(1));
  }
  db.run(
    "INSERT INTO digests (date, item_ids, payload, created_at, pushed_at) VALUES (?, ?, '{}', ?, ?)",
    "2026-12-14",
    JSON.stringify(digestItemIds),
    iso(1),
    iso(1),
  );
  clearPersonalizeCache();
  const profile = buildPreferenceProfile(SELFHOST_USER_ID, NOW, true);
  assert.equal(profile.active, true);
  assert.ok((profile.categoryMultipliers.get("ai") ?? 1) > 1);
  assert.ok((profile.categoryMultipliers.get("game") ?? 1) < 1);

  const panel = renderPrefsPanel(NOW);
  assert.match(panel.text, /状态：已激活/);
  assert.match(panel.text, /ai/);
  assert.match(panel.text, /game/);
  // 微小门控（四舍五入后为 ×1.00）不应误导展示为降权门控
  assert.doesNotMatch(panel.text, /×1\.00/);
});

test("pushInstant / flushBatch / runDaily 在开启交互时附带对应 inline_keyboard，且 telegram API 正确处理错误码", async () => {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
    requests.push({ url: String(url), body });
    return new Response(JSON.stringify({ ok: true, result: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;

  try {
    push.savePushSettings({
      ...push.DEFAULT_SETTINGS,
      enabled: true,
      quietEnabled: false,
      dedupeByTitle: false,
      maxPerInstant: 5,
      maxPerHour: 100,
      maxPerBatch: 10,
      batchIntervalMin: 30,
      aiFallbackMode: "ignore_ai",
    });
    const nowIso = new Date().toISOString();
    const res = db.run(
      `INSERT INTO items (source_id, external_id, url, url_key, title, category, kind, score, is_free, obtain, ai_keep, status, published_at, first_seen_at, last_seen_at)
       VALUES ('linuxdo-welfare', 'tg-push-1', 'https://example.com/p1', 'example.com/p1', '免费领 1 年软件会员', 'software', 'freebie', 92, 1, 'free', 1, 'active', ?, ?, ?)`,
      nowIso,
      nowIso,
      nowIso,
    );
    const id = Number(res.lastInsertRowid);
    const sent = await push.pushInstant("linuxdo-welfare", [
      {
        id,
        title: "免费领 1 年软件会员",
        url: "https://example.com/p1",
        score: 92,
        codes: [],
        expiresAt: null,
        publishedAt: nowIso,
        price: 0,
        isFree: true,
        aiKeep: true,
        aiReason: null,
        kind: "freebie",
        category: "software",
        obtain: "free",
        summary: "",
      },
    ]);
    assert.equal(sent, 1);
    const instantPayload = requests.at(-1)!.body as { reply_markup?: InlineKeyboardMarkup };
    assert.equal(instantPayload.reply_markup?.inline_keyboard[0]?.[0]?.text, "👍 点赞");

    await digest.runDaily({ date: new Date("2026-12-15T08:30:00Z") });
    const dailyPayload = requests.at(-1)!.body as { reply_markup?: InlineKeyboardMarkup };
    assert.deepEqual(dailyPayload.reply_markup?.inline_keyboard[0]?.[0], {
      text: "🎛 我的偏好面板",
      callback_data: "panel:open",
    });

    await telegram.answerTelegramCallback("cb-1", "完成");
    assert.match(requests.at(-1)!.url, /\/answerCallbackQuery$/);
    await telegram.editTelegramReplyMarkup("99887766", 10, buildItemFeedbackKeyboard(id, { liked: true }));
    assert.match(requests.at(-1)!.url, /\/editMessageReplyMarkup$/);
    await telegram.editTelegramMessageText("99887766", 10, "新正文", buildBatchFooterKeyboard(""));
    assert.match(requests.at(-1)!.url, /\/editMessageText$/);
    const updates = await telegram.getTelegramUpdates(100, 5);
    assert.deepEqual(updates, []);

    // HTTP 200 包装 ok:false + error_code:400 时应识别为永久错误
    globalThis.fetch = (async () =>
      new Response(JSON.stringify({ ok: false, error_code: 400, description: "Bad Request: BUTTON_URL_INVALID" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      })) as typeof fetch;
    await assert.rejects(
      () => telegram.sendTelegram("test"),
      (err: unknown) => telegram.isPermanentTelegramError(err),
    );
  } finally {
    globalThis.fetch = origFetch;
  }
});
