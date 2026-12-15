import { config } from "./config.ts";

const proxyAgents = new Map<string, import("undici").ProxyAgent>();
async function proxyFetch(proxy: string) {
  const undici = await import("undici");
  let agent = proxyAgents.get(proxy);
  if (!agent) { agent = new undici.ProxyAgent(proxy); proxyAgents.set(proxy, agent); }
  return { agent, fetch: undici.fetch as unknown as typeof fetch };
}

export type TelegramTarget = {
  botToken: string;
  chatId: string;
  apiBase?: string;
  proxy?: string;
};

/**
 * Telegram API 明确回了非 2xx：带上 HTTP 状态码，调用方才能区分「永久失败」与「可重试」。
 *
 * 4xx（400 文本超限 / 401 token 失效 / 403 bot 被踢出群 / 404 chat 不存在）重试多少次都一样，
 * 属于配置问题；429 是限流、5xx 是对方抖动，都该重试。没有状态码的错误（fetch 抛网络错、
 * AbortSignal 超时）同样算可重试。message 保持原来的 `Telegram HTTP <code> <body>` 文案不变，
 * 已有日志/测试的匹配规则不受影响。
 */
export class TelegramHttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "TelegramHttpError";
    this.status = status;
  }
}

/** 这个错误值重试还有没有意义：4xx 里除了 429（限流）都算永久失败。 */
export function isPermanentTelegramError(err: unknown): boolean {
  const status = (err as { status?: unknown } | null)?.status;
  if (typeof status !== "number") return false;
  return status >= 400 && status < 500 && status !== 429;
}

export type InlineKeyboardButton =
  | { text: string; callback_data: string }
  | { text: string; url: string };

export type InlineKeyboardMarkup = {
  inline_keyboard: InlineKeyboardButton[][];
};

export type TelegramSendOptions = {
  replyMarkup?: InlineKeyboardMarkup;
};

export type TelegramUpdate = {
  update_id: number;
  message?: {
    message_id: number;
    chat?: { id: number; type?: string };
    text?: string;
  };
  callback_query?: {
    id: string;
    data?: string;
    message?: {
      message_id: number;
      chat?: { id: number; type?: string };
    };
  };
};

async function telegramPost<T = unknown>(
  target: Pick<TelegramTarget, "botToken" | "apiBase" | "proxy">,
  method: string,
  payload: Record<string, unknown>,
  timeoutMs = 15_000,
  signal?: AbortSignal,
): Promise<T> {
  const base = (target.apiBase ?? config.telegramApiBase).replace(/\/+$/, "");
  const url = base + "/bot" + target.botToken + "/" + method;
  const timeout = AbortSignal.timeout(timeoutMs);
  const combinedSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const init: RequestInit & { dispatcher?: unknown } = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
    signal: combinedSignal,
  };
  const proxy = target.proxy ?? config.telegramProxy;
  let doFetch: typeof fetch = fetch;
  if (proxy) {
    // 必须用「包内 undici」自己的 fetch：Node 内置 undici(7.x) 与 node_modules 里的
    // undici(8.x) 的 dispatcher handler 协议不同，混用会抛
    // InvalidArgumentError: invalid onRequestStart method
    const client = await proxyFetch(proxy);
    init.dispatcher = client.agent;
    doFetch = client.fetch;
  }
  const res = await doFetch(url, init);
  if (!res.ok) throw new TelegramHttpError(res.status, "Telegram HTTP " + res.status + " " + (await res.text()).slice(0, 150));
  const json = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    result?: T;
    description?: string;
    error_code?: number;
  };
  if (json.ok === false) {
    const code = typeof json.error_code === "number" ? json.error_code : res.status;
    throw new TelegramHttpError(code, "Telegram API error: " + (json.description ?? "unknown"));
  }
  return json.result as T;
}

/**
 * 统一发送入口：全局 Bot 与个人 Bot 共用一套实现，
 * 区别只在 token / chat_id 从哪来（config 还是 user_push_configs 解密出来的）。
 */
export async function sendTelegramWith(
  target: TelegramTarget,
  text: string,
  options?: TelegramSendOptions,
): Promise<void> {
  await telegramPost(target, "sendMessage", {
    chat_id: target.chatId,
    text,
    disable_web_page_preview: true,
    ...(options?.replyMarkup ? { reply_markup: options.replyMarkup } : {}),
  });
}

export async function sendTelegram(text: string, options?: TelegramSendOptions): Promise<void> {
  await sendTelegramWith(
    { botToken: config.telegramBotToken, chatId: config.telegramChatId },
    text,
    options,
  );
}

export async function answerTelegramCallback(callbackQueryId: string, text?: string): Promise<void> {
  await telegramPost(
    { botToken: config.telegramBotToken },
    "answerCallbackQuery",
    { callback_query_id: callbackQueryId, ...(text ? { text } : {}) },
  );
}

export async function editTelegramReplyMarkup(
  chatId: string,
  messageId: number,
  replyMarkup: InlineKeyboardMarkup,
): Promise<void> {
  await telegramPost(
    { botToken: config.telegramBotToken },
    "editMessageReplyMarkup",
    { chat_id: chatId, message_id: messageId, reply_markup: replyMarkup },
  );
}

export async function editTelegramMessageText(
  chatId: string,
  messageId: number,
  text: string,
  replyMarkup?: InlineKeyboardMarkup,
): Promise<void> {
  await telegramPost(
    { botToken: config.telegramBotToken },
    "editMessageText",
    {
      chat_id: chatId,
      message_id: messageId,
      text,
      disable_web_page_preview: true,
      ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
    },
  );
}

export async function getTelegramUpdates(
  offset: number,
  timeoutSec = 25,
  signal?: AbortSignal,
): Promise<TelegramUpdate[]> {
  const updates = await telegramPost<TelegramUpdate[] | undefined>(
    { botToken: config.telegramBotToken },
    "getUpdates",
    {
      offset,
      timeout: timeoutSec,
      allowed_updates: ["message", "callback_query"],
    },
    (timeoutSec + 15) * 1000,
    signal,
  );
  return Array.isArray(updates) ? updates : [];
}

export type DetectedChat = { chatId: string; title: string; type: string };

/**
 * 让用户少踩「chat_id 填什么」的坑：调 getUpdates 把他最近跟这个 Bot 说过话的会话列出来。
 * 用户只需要先给自己的 Bot 发一句 /start。
 */
export async function detectTelegramChatIds(botToken: string): Promise<DetectedChat[]> {
  const base = config.telegramApiBase.replace(/\/+$/, "");
  const url = base + "/bot" + botToken + "/getUpdates?limit=20&allowed_updates=" + encodeURIComponent('["message","channel_post"]');
  const init: RequestInit & { dispatcher?: unknown } = {
    method: "GET",
    signal: AbortSignal.timeout(12_000),
  };
  let doFetch: typeof fetch = fetch;
  if (config.telegramProxy) {
    const client = await proxyFetch(config.telegramProxy);
    init.dispatcher = client.agent;
    doFetch = client.fetch;
  }
  const res = await doFetch(url, init);
  const body = (await res.json().catch(() => ({}))) as {
    ok?: boolean;
    description?: string;
    result?: Array<{
      message?: { chat?: { id?: number; title?: string; username?: string; type?: string } };
      channel_post?: { chat?: { id?: number; title?: string; username?: string; type?: string } };
    }>;
  };
  if (!res.ok || body.ok === false) {
    throw new Error(body.description ?? "Telegram getUpdates 失败（HTTP " + res.status + "）");
  }
  const seen = new Map<string, DetectedChat>();
  for (const upd of body.result ?? []) {
    const chat = upd.message?.chat ?? upd.channel_post?.chat;
    if (!chat?.id) continue;
    const chatId = String(chat.id);
    if (seen.has(chatId)) continue;
    seen.set(chatId, {
      chatId,
      title: chat.title ?? (chat.username ? "@" + chat.username : chatId),
      type: chat.type ?? "private",
    });
  }
  return [...seen.values()];
}
