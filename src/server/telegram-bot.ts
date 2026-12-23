import { config, isPublicSite, pushEnabled } from "./config.ts";
import { all, get, run } from "./db.ts";
import { syncBlockedForItems } from "./enrich/blocked-store.ts";
import { buildPreferenceProfile, SELFHOST_USER_ID } from "./personalize.ts";
import {
  answerTelegramCallback,
  editTelegramMessageText,
  editTelegramReplyMarkup,
  getTelegramUpdates,
  isPermanentTelegramError,
  sendTelegram,
  TelegramHttpError,
  type InlineKeyboardMarkup,
  type TelegramUpdate,
} from "./telegram.ts";

type ItemFeedbackRow = {
  id: number;
  source_id: string;
  title: string;
  summary: string | null;
  liked: number;
  starred: number;
  status: string;
  ignored_at: string | null;
  ignored_by: string | null;
};

export type ItemFeedbackState = {
  liked: boolean;
  starred: boolean;
  hidden: boolean;
};

export type TelegramBotDeps = {
  expectedChatId: string;
  sendMessage: (text: string, replyMarkup?: InlineKeyboardMarkup) => Promise<void>;
  answerCallback: (callbackQueryId: string, text?: string) => Promise<void>;
  editReplyMarkup: (chatId: string, messageId: number, replyMarkup: InlineKeyboardMarkup) => Promise<void>;
  editMessageText: (chatId: string, messageId: number, text: string, replyMarkup?: InlineKeyboardMarkup) => Promise<void>;
};

/** 仅在自建站启用全局交互 Bot */
export function telegramBotEnabled(): boolean {
  return !isPublicSite && config.enableScheduler && pushEnabled && config.telegramInteractive;
}

/** 单条推送消息下方的反馈按钮 */
export function buildItemFeedbackKeyboard(
  itemId: number,
  state?: Partial<ItemFeedbackState>,
): InlineKeyboardMarkup {
  return {
    inline_keyboard: [
      [
        { text: state?.liked ? "✅ 已点赞" : "👍 点赞", callback_data: "fb:l:" + itemId },
        { text: state?.starred ? "🌟 已收藏" : "⭐ 收藏", callback_data: "fb:s:" + itemId },
        { text: state?.hidden ? "↩️ 恢复" : "🚫 不想看", callback_data: "fb:h:" + itemId },
      ],
    ],
  };
}

function isLoopbackHostname(rawHost: string): boolean {
  const host = rawHost.toLowerCase().replace(/\.$/, "");
  const bare = host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
  if (!bare) return true;
  if (bare === "localhost" || bare.endsWith(".localhost") || bare.endsWith(".local")) return true;
  if (bare === "0.0.0.0" || /^127\./.test(bare)) return true;
  // ::1 / :: 以及 IPv4 映射回环（URL 会把 ::ffff:127.0.0.1 规范化成 ::ffff:7f00:1）
  if (bare === "::1" || bare === "::" || bare === "0:0:0:0:0:0:0:1" || bare === "0:0:0:0:0:0:0:0") return true;
  const mapped = /^::ffff:(.+)$/.exec(bare)?.[1];
  if (!mapped) return false;
  let ipv4: number | null = null;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) {
    const p = mapped.split(".").map(Number);
    ipv4 = ((p[0]! << 24) | (p[1]! << 16) | (p[2]! << 8) | p[3]!) >>> 0;
  } else {
    const hex = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(mapped);
    if (hex) ipv4 = (((parseInt(hex[1]!, 16) << 16) | parseInt(hex[2]!, 16)) >>> 0);
  }
  return ipv4 !== null && (ipv4 >>> 24 === 127 || ipv4 === 0);
}

/**
 * 校验并规范化 Telegram URL 按钮地址。
 * Telegram Bot API 会直接以 HTTP 400（BUTTON_URL_INVALID）拒绝 localhost / 回环或无效协议链接，
 * 而推送队列会把 4xx 判定为永久失败；因此非合法公网 http(s) 地址时跳过外链按钮。
 */
export function safeTelegramWebUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || isLoopbackHostname(host)) {
    return null;
  }
  return trimmed;
}

/** 攒批 / 日报消息底部的面板入口 */
export function buildBatchFooterKeyboard(publicBaseUrl = config.publicBaseUrl): InlineKeyboardMarkup {
  const row: InlineKeyboardMarkup["inline_keyboard"][number] = [
    { text: "🎛 我的偏好面板", callback_data: "panel:open" },
  ];
  const webUrl = safeTelegramWebUrl(publicBaseUrl);
  if (webUrl) {
    row.push({ text: "🌐 打开工作台", url: webUrl });
  }
  return { inline_keyboard: [row] };
}

function restoreItemToActive(row: Pick<ItemFeedbackRow, "id" | "source_id" | "title" | "summary">): void {
  run(
    "UPDATE items SET status = 'active', ignored_at = NULL, ignored_by = NULL, deleted_at = NULL WHERE id = ?",
    row.id,
  );
  try {
    syncBlockedForItems([{ id: row.id, source_id: row.source_id, title: row.title, summary: row.summary }]);
  } catch (err) {
    console.warn("[tg-bot] 恢复条目后同步屏蔽集合失败:", err instanceof Error ? err.message : String(err));
  }
}

/**
 * 切换自建站单条资源的全局反馈状态，严格对齐 routes.ts itemsStateAssignments 口径：
 * - 点赞写 liked / liked_at；收藏写 starred / starred_at；
 * - 关闭写 status='ignored'，仅在原状态非 ignored 时记录 ignored_at 与 ignored_by='user'；
 * - 恢复写 status='active' 并清空 ignored_at / ignored_by / deleted_at，同时重判屏蔽命中。
 */
export function toggleSelfhostItemFeedback(
  itemId: number,
  action: "l" | "s" | "h",
  now = new Date().toISOString(),
): { ok: true; state: ItemFeedbackState; toast: string } | { ok: false; toast: string } {
  const row = get<ItemFeedbackRow>(
    "SELECT id, source_id, title, summary, liked, starred, status, ignored_at, ignored_by FROM items WHERE id = ?",
    itemId,
  );
  if (!row) return { ok: false, toast: "该条目不存在或已被清理" };

  let liked = row.liked === 1;
  let starred = row.starred === 1;
  let hidden = row.status === "ignored";
  let toast = "";

  if (action === "l") {
    liked = !liked;
    run("UPDATE items SET liked = ?, liked_at = ? WHERE id = ?", liked ? 1 : 0, liked ? now : null, itemId);
    toast = liked ? "已点赞，将提高同类内容权重" : "已取消点赞";
  } else if (action === "s") {
    starred = !starred;
    run("UPDATE items SET starred = ?, starred_at = ? WHERE id = ?", starred ? 1 : 0, starred ? now : null, itemId);
    toast = starred ? "已收藏（永久保留并提高偏好）" : "已取消收藏";
  } else {
    if (row.status !== "active" && row.status !== "ignored") {
      return { ok: false, toast: "该条目已下线或待审核，无法切换" };
    }
    if (row.status === "ignored" && row.ignored_by === "ai") {
      return { ok: false, toast: "该条目是 AI 判定关闭的，不能从面板恢复" };
    }
    hidden = !hidden;
    if (hidden) {
      run(
        "UPDATE items SET status = 'ignored', ignored_at = CASE WHEN status = 'ignored' THEN ignored_at ELSE ? END, ignored_by = CASE WHEN status = 'ignored' THEN ignored_by ELSE 'user' END WHERE id = ?",
        now,
        itemId,
      );
      toast = "已标记不想看，将降低同类与同源权重";
    } else {
      restoreItemToActive(row);
      toast = "已恢复显示";
    }
  }

  return { ok: true, state: { liked, starred, hidden }, toast };
}

/** 幂等恢复已隐藏条目（专供撤销恢复按钮使用，避免双击反手重新拉黑） */
export function restoreSelfhostHiddenItem(
  itemId: number,
): { ok: true; alreadyActive: boolean; toast: string } | { ok: false; toast: string } {
  const row = get<ItemFeedbackRow>(
    "SELECT id, source_id, title, summary, liked, starred, status, ignored_at, ignored_by FROM items WHERE id = ?",
    itemId,
  );
  if (!row) return { ok: false, toast: "该条目不存在或已被清理" };
  if (row.status === "active") return { ok: true, alreadyActive: true, toast: "该条目已处于显示状态" };
  if (row.status !== "ignored") return { ok: false, toast: "该条目当前状态不可恢复" };
  if (row.ignored_by === "ai") return { ok: false, toast: "该条目是 AI 判定关闭的，不能从面板恢复" };
  restoreItemToActive(row);
  return { ok: true, alreadyActive: false, toast: "已恢复显示" };
}

/** 渲染 /prefs 偏好画像面板 */
export function renderPrefsPanel(now = Date.now()): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const profile = buildPreferenceProfile(SELFHOST_USER_ID, now, true);
  const lines: string[] = ["🎛 个性化偏好面板（自建站）", ""];

  if (!profile.active) {
    lines.push("状态：冷启动中（未激活）");
    lines.push(
      `说明：最近 60 天去重曝光需满 ${profile.meta.minExposures} 条（当前 ${profile.meta.exposureCount}），且衰减后有效互动 ≥ ${profile.meta.minActivity}（当前 ${profile.meta.totalActivity}）才会自动生效。`,
    );
    lines.push("提示：直接在推送消息下方点 👍 / ⭐ / 🚫，或在网页偏好面板中设置手动微调。");
  } else {
    const modeLabel =
      profile.bayesianActive && profile.manualOverrides.size > 0
        ? "（自动 + 手动微调）"
        : !profile.bayesianActive && profile.manualOverrides.size > 0
          ? "（仅手动微调，自动画像积累中）"
          : "";
    lines.push(`状态：已激活${modeLabel}`);
    const entries = [...profile.categoryMultipliers.entries()];
    const boosted = entries.filter(([, v]) => v > 1.005).sort((a, b) => b[1] - a[1]).slice(0, 5);
    const lowered = entries.filter(([, v]) => v < 0.995).sort((a, b) => a[1] - b[1]).slice(0, 5);
    const formatCat = (cat: string, mul: number) => {
      const manual = profile.manualOverrides.get(cat);
      return `• ${cat}  ×${mul.toFixed(2)}${manual !== undefined ? `（手动 ×${manual.toFixed(2)}）` : ""}`;
    };

    if (boosted.length) {
      lines.push("", "📈 偏爱分类：");
      for (const [cat, mul] of boosted) lines.push(formatCat(cat, mul));
    }
    if (lowered.length) {
      lines.push("", "📉 降权分类：");
      for (const [cat, mul] of lowered) lines.push(formatCat(cat, mul));
    }
    const gates = [...profile.sourceClusterGates.entries()]
      .filter(([, gate]) => gate < 0.995)
      .sort((a, b) => a[1] - b[1])
      .slice(0, 5);
    if (gates.length) {
      lines.push("", "🚧 来源降权门控：");
      for (const [key, gate] of gates) {
        const [sourceId, cluster] = key.split("\u0000");
        lines.push("• " + sourceId + " / " + cluster + "  ×" + gate.toFixed(2));
      }
    }
  }

  const replyMarkup: InlineKeyboardMarkup = {
    inline_keyboard: [
      [
        { text: "🔄 刷新画像", callback_data: "panel:prefs" },
        { text: "⭐ 最近收藏", callback_data: "panel:starred" },
        { text: "🚫 最近不想看", callback_data: "panel:hidden" },
      ],
    ],
  };
  return { text: lines.join("\n"), replyMarkup };
}

export function renderRecentListPanel(kind: "starred" | "hidden"): { text: string; replyMarkup: InlineKeyboardMarkup } {
  const rows =
    kind === "starred"
      ? all<{ id: number; title: string }>(
          "SELECT id, title FROM items WHERE starred = 1 AND deleted_at IS NULL ORDER BY COALESCE(starred_at, last_seen_at) DESC LIMIT 5",
        )
      : all<{ id: number; title: string }>(
          "SELECT id, title FROM items WHERE status = 'ignored' AND ignored_at IS NOT NULL AND ignored_by IS NOT 'ai' AND deleted_at IS NULL ORDER BY ignored_at DESC LIMIT 5",
        );

  const title = kind === "starred" ? "⭐ 最近收藏（前 5 条）" : "🚫 最近不想看（前 5 条，点击可恢复）";
  const lines = [title, ""];
  const keyboard: InlineKeyboardMarkup["inline_keyboard"] = [];

  if (!rows.length) {
    lines.push("暂无记录。");
  } else {
    rows.forEach((r, idx) => {
      const short = r.title.length > 36 ? r.title.slice(0, 36) + "…" : r.title;
      lines.push((idx + 1) + ". " + short);
      if (kind === "hidden") {
        keyboard.push([{ text: "↩️ 恢复 #" + (idx + 1), callback_data: "undo:h:" + r.id }]);
      }
    });
  }
  keyboard.push([{ text: "⬅️ 返回偏好面板", callback_data: "panel:prefs" }]);
  return { text: lines.join("\n"), replyMarkup: { inline_keyboard: keyboard } };
}

function defaultDeps(): TelegramBotDeps {
  return {
    expectedChatId: config.telegramChatId,
    sendMessage: (text, replyMarkup) => sendTelegram(text, replyMarkup ? { replyMarkup } : undefined),
    answerCallback: answerTelegramCallback,
    editReplyMarkup: editTelegramReplyMarkup,
    editMessageText: editTelegramMessageText,
  };
}

/** 处理单条 Telegram Update（支持依赖注入，便于单元测试） */
export async function handleTelegramUpdate(
  update: TelegramUpdate,
  deps: TelegramBotDeps = defaultDeps(),
): Promise<void> {
  const expectedChat = deps.expectedChatId;

  // 1. 文本命令：/prefs 或 /start
  const msg = update.message;
  if (msg) {
    if (msg.chat?.id !== undefined && String(msg.chat.id) === expectedChat) {
      const cmd = (msg.text ?? "").trim().split(/\s+/)[0]?.split("@")[0];
      if (cmd === "/prefs" || cmd === "/start") {
        const panel = renderPrefsPanel();
        await deps.sendMessage(panel.text, panel.replyMarkup);
      }
    }
    return;
  }

  // 2. 内联按钮回调
  const cb = update.callback_query;
  if (!cb?.data || !cb.message?.chat?.id) return;
  const chatId = String(cb.message.chat.id);
  if (chatId !== expectedChat) {
    await deps.answerCallback(cb.id, "无权限操作").catch(() => {});
    return;
  }

  const msgId = cb.message.message_id;
  const parts = cb.data.split(":");

  if (parts.length === 3 && parts[0] === "fb" && (parts[1] === "l" || parts[1] === "s" || parts[1] === "h")) {
    const itemId = Number(parts[2]);
    if (!Number.isSafeInteger(itemId) || itemId <= 0) {
      await deps.answerCallback(cb.id, "无效条目").catch(() => {});
      return;
    }
    const res = toggleSelfhostItemFeedback(itemId, parts[1]);
    await deps.answerCallback(cb.id, res.toast).catch(() => {});
    if (res.ok) {
      await deps.editReplyMarkup(chatId, msgId, buildItemFeedbackKeyboard(itemId, res.state)).catch(() => {});
    }
    return;
  }

  if (parts.length === 3 && parts[0] === "undo" && parts[1] === "h") {
    const itemId = Number(parts[2]);
    const res = Number.isSafeInteger(itemId) && itemId > 0 ? restoreSelfhostHiddenItem(itemId) : null;
    await deps.answerCallback(cb.id, res?.toast ?? "无效条目").catch(() => {});
    const panel = renderRecentListPanel("hidden");
    await deps.editMessageText(chatId, msgId, panel.text, panel.replyMarkup).catch(() => {});
    return;
  }

  if (parts[0] === "panel") {
    if (parts[1] === "open") {
      // 从攒批/日报脚注打开偏好面板时新发一条消息，避免原地覆盖销毁原推送内容
      const panel = renderPrefsPanel();
      await deps.answerCallback(cb.id).catch(() => {});
      await deps.sendMessage(panel.text, panel.replyMarkup).catch(() => {});
      return;
    }
    const panel =
      parts[1] === "starred"
        ? renderRecentListPanel("starred")
        : parts[1] === "hidden"
          ? renderRecentListPanel("hidden")
          : renderPrefsPanel();
    await deps.answerCallback(cb.id, parts[1] === "prefs" ? "已刷新" : undefined).catch(() => {});
    await deps.editMessageText(chatId, msgId, panel.text, panel.replyMarkup).catch(() => {});
  }
}

let abortCtrl: AbortController | null = null;
const MAX_CONFLICT_RETRIES = 3;

function sleepAbortable(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal.addEventListener("abort", onAbort, { once: true });
  });
}
const OFFSET_SETTINGS_KEY = "telegram_bot_offset";

/** offset 落 settings 表：重启后不再重放已处理的 update（内存 offset 归 0 会让非幂等 fb:* 回调反手切换） */
function readTelegramBotOffset(): number {
  const row = get<{ value: string }>("SELECT value FROM settings WHERE key = ?", OFFSET_SETTINGS_KEY);
  const n = Number(row?.value ?? 0);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

function saveTelegramBotOffset(offset: number): void {
  if (offset <= 0) return;
  run(
    "INSERT INTO settings(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    OFFSET_SETTINGS_KEY,
    String(offset),
    new Date().toISOString(),
  );
}

/** 启动自建站全局 Bot 长轮询 */
export function startTelegramBot(options: { retryBaseMs?: number } = {}): void {
  if (!telegramBotEnabled() || abortCtrl) return;
  const ctrl = new AbortController();
  abortCtrl = ctrl;
  const signal = ctrl.signal;
  console.log("[tg-bot] 自建站全局交互 Bot 已启动（getUpdates 长轮询）");

  void (async () => {
    let offset = readTelegramBotOffset();
    const retryBaseMs = options.retryBaseMs ?? 2_000;
    let backoffMs = retryBaseMs;
    let conflictCount = 0;
    try {
      while (!signal.aborted) {
        try {
          const updates = await getTelegramUpdates(offset, 25, signal);
          backoffMs = retryBaseMs;
          conflictCount = 0;
          for (const upd of updates) {
            offset = Math.max(offset, upd.update_id + 1);
            await handleTelegramUpdate(upd).catch((err) => {
              console.warn("[tg-bot] 处理更新失败:", err instanceof Error ? err.message : String(err));
            });
            saveTelegramBotOffset(offset);
          }
        } catch (err) {
          if (signal.aborted) break;
          const msg = err instanceof Error ? err.message : String(err);
          const isConflict = err instanceof TelegramHttpError && err.status === 409;
          if (isPermanentTelegramError(err)) {
            // 409 可能是容器滚动重启时上一个长轮询尚未断开，允许有限次退避重试，持续冲突再停机
            if (isConflict && conflictCount < MAX_CONFLICT_RETRIES) {
              conflictCount += 1;
              console.warn(
                `[tg-bot] 轮询冲突 (409，第 ${conflictCount}/${MAX_CONFLICT_RETRIES} 次)，${backoffMs / 1000}s 后重试:`,
                msg,
              );
              await sleepAbortable(backoffMs, signal);
              backoffMs = Math.min(backoffMs * 2, 30_000);
              continue;
            }
            console.error("[tg-bot] 命中不可恢复错误（检查 Token 或是否与 Webhook/其他轮询冲突），已停止:", msg);
            break;
          }
          conflictCount = 0;
          console.warn("[tg-bot] 轮询异常，" + backoffMs / 1000 + "s 后重试:", msg);
          await sleepAbortable(backoffMs, signal);
          backoffMs = Math.min(backoffMs * 2, 30_000);
        }
      }
    } finally {
      if (abortCtrl === ctrl) abortCtrl = null;
    }
  })();
}

export function stopTelegramBot(): void {
  abortCtrl?.abort();
  abortCtrl = null;
}
