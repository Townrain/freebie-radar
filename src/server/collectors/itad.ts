import { config } from "../config.ts";
import { cleanText, parseDate, sanitizeImageUrl } from "../enrich/normalize.ts";
import { MaxBytesError } from "../http.ts";
import { rssCollector } from "./rss.ts";
import type { CollectContext, Collector, RawItem } from "./types.ts";

export const DEFAULT_ITAD_GIVEAWAYS_RSS = "https://isthereanydeal.com/feeds/US/giveaways.rss";
const ITAD_API_BASE = "https://api.isthereanydeal.com";

export type ItadMode = "giveaways" | "bundles" | "deals";

type ItadPrice = {
  amount?: number;
  amountInt?: number;
  currency?: string;
};

type ItadShop = {
  id?: number | string;
  name?: string;
};

type ItadGiveaway = {
  id?: number | string;
  title?: string;
  url?: string;
  details?: string;
  shop?: ItadShop | string | null;
  publish?: string | number | null;
  expiry?: string | number | null;
  isMature?: boolean;
};

type ItadBundleTier = {
  price?: ItadPrice | null;
  games?: Array<{ id?: string; title?: string }>;
};

type ItadBundle = {
  id?: number | string;
  title?: string;
  bundle_title?: string;
  url?: string;
  details?: string;
  page?: ItadShop | string | null;
  shop?: ItadShop | string | null;
  publish?: string | number | null;
  expiry?: string | number | null;
  start_at?: string | number | null;
  expiry_at?: string | number | null;
  counts?: { games?: number; media?: number } | null;
  game_count?: number;
  tiers?: ItadBundleTier[];
};

type ItadDealEntry = {
  id?: string;
  title?: string;
  slug?: string;
  assets?: {
    banner300?: string;
    banner400?: string;
    banner600?: string;
    boxart?: string;
  } | null;
  deal?: {
    shop?: ItadShop | string | null;
    price?: ItadPrice | null;
    regular?: ItadPrice | null;
    cut?: number;
    voucher?: string | null;
    expiry?: string | number | null;
    timestamp?: string | number | null;
    since?: string | number | null;
    url?: string;
  } | null;
};

/** 避免 ITAD API Key 被上游错误体或异常栈回显到 runs.error / sources.last_error。 */
export function redactItadSecret(text: string, secret: string): string {
  if (!secret) return text;
  let out = text.split(secret).join("[REDACTED]");
  const encoded = encodeURIComponent(secret);
  if (encoded && encoded !== secret) {
    out = out.split(encoded).join("[REDACTED]");
  }
  return out;
}

function shopNameOf(v: ItadShop | string | null | undefined): string {
  if (!v) return "";
  if (typeof v === "string") return v.trim();
  return typeof v.name === "string" ? v.name.trim() : "";
}

function formatMoney(p: ItadPrice | null | undefined): string {
  if (!p || typeof p.amount !== "number" || !Number.isFinite(p.amount)) return "";
  const cur = (p.currency ?? "USD").toUpperCase();
  const amount = p.amount === 0 ? "0" : p.amount.toFixed(Number.isInteger(p.amount) ? 0 : 2);
  if (cur === "USD") return `$${amount}`;
  if (cur === "EUR") return `€${amount}`;
  if (cur === "GBP") return `£${amount}`;
  if (cur === "CNY" || cur === "RMB") return `¥${amount}`;
  return `${amount} ${cur}`;
}

function resolveMode(cfg: Record<string, unknown>): ItadMode {
  if (cfg.mode === "bundles" || cfg.mode === "deals") return cfg.mode;
  return "giveaways";
}

function resolveApiKey(cfg: Record<string, unknown>): string {
  const fromCfg = typeof cfg.apiKey === "string" ? cfg.apiKey.trim() : "";
  const key = fromCfg || config.itadApiKey || "";
  if (key && /[\r\n]/.test(key)) {
    throw new Error("ITAD_API_KEY 格式非法（不可含换行符）");
  }
  return key;
}

function resolveFallbackRss(cfg: Record<string, unknown>): { url: string; limit?: number; via?: "direct" | "flaresolverr" } {
  const explicit = typeof cfg.fallbackRssUrl === "string" ? cfg.fallbackRssUrl.trim() : "";
  const feeds = Array.isArray(cfg.feeds) ? (cfg.feeds as Array<Record<string, unknown>>) : [];
  const first = feeds[0];
  const legacyUrl = first && typeof first.url === "string" ? first.url.trim() : "";
  const legacyLimit = first && typeof first.limit === "number" && Number.isFinite(first.limit) ? first.limit : undefined;
  const legacyVia = first && (first.via === "direct" || first.via === "flaresolverr") ? first.via : undefined;
  if (explicit && !/^https?:\/\//i.test(explicit)) {
    throw new Error("ITAD fallbackRssUrl 必须是合法的 http(s):// URL");
  }
  if (!explicit && legacyUrl && !/^https?:\/\//i.test(legacyUrl)) {
    throw new Error("ITAD legacy feeds[0].url 必须是合法的 http(s):// URL");
  }
  return {
    url: explicit || legacyUrl || DEFAULT_ITAD_GIVEAWAYS_RSS,
    limit: legacyLimit,
    via: legacyVia,
  };
}

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.round(n)));
}

function unwrapList<T>(data: unknown): T[] {
  if (Array.isArray(data)) return data as T[];
  if (data && typeof data === "object" && Array.isArray((data as { list?: unknown }).list)) {
    return (data as { list: T[] }).list;
  }
  return [];
}

function isExpired(iso: string | null, nowMs: number): boolean {
  if (!iso) return false;
  const ms = Date.parse(iso);
  return !Number.isNaN(ms) && ms <= nowMs;
}

async function fetchItadJson<T>(ctx: CollectContext, url: string, apiKey: string): Promise<T> {
  ctx.log(`GET ${redactItadSecret(url, apiKey)}`);
  try {
    const res = await ctx.http.text(url, {
      headers: {
        "ITAD-API-Key": apiKey,
        Accept: "application/json",
      },
      maxResponseBytes: config.rssMaxBytes,
    });
    if (res.status !== 200) {
      const snippet = redactItadSecret(res.body.replace(/\s+/g, " ").slice(0, 180), apiKey);
      if (res.status === 401 || res.status === 403) {
        throw new Error(`ITAD API 鉴权失败 (HTTP ${res.status}): ${snippet || "请检查 ITAD_API_KEY"}`);
      }
      throw new Error(`ITAD API HTTP ${res.status}${snippet ? `: ${snippet}` : ""}`);
    }
    try {
      return JSON.parse(res.body) as T;
    } catch {
      throw new Error(`ITAD API 返回非 JSON 响应 (${res.contentType || "unknown"})`);
    }
  } catch (err) {
    if (err instanceof MaxBytesError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(redactItadSecret(msg, apiKey));
  }
}

function parseGiveaways(data: unknown, nowMs: number): RawItem[] {
  const list = unwrapList<ItadGiveaway>(data);
  const items: RawItem[] = [];
  for (const g of list) {
    const title = cleanText(g.title, 200);
    const url = typeof g.url === "string" && g.url.trim() ? g.url.trim() : typeof g.details === "string" ? g.details.trim() : "";
    if (!title || !/^https?:\/\//i.test(url)) continue;
    const expiresAt = parseDate(g.expiry ?? null);
    if (isExpired(expiresAt, nowMs)) continue;
    const publishedAt = parseDate(g.publish ?? null);
    const shop = shopNameOf(g.shop);
    const idStr = g.id !== undefined && g.id !== null ? String(g.id).trim() : "";
    const detailsUrl = typeof g.details === "string" && g.details.trim() ? g.details.trim() : "";
    const summaryParts = [
      shop ? `商店：${shop}` : "",
      expiresAt ? `截止：${expiresAt.slice(0, 10)}` : "",
      detailsUrl && detailsUrl !== url ? `ITAD 详情：${detailsUrl}` : "",
    ].filter(Boolean);

    items.push({
      externalId: idStr ? `itad-giveaway-${idStr}` : url,
      url,
      title: `【免费领】 ${title}${shop ? ` (${shop})` : ""}`,
      summary: summaryParts.join(" · ") || "免费限时领取",
      author: shop || "IsThereAnyDeal",
      publishedAt,
      expiresAt,
      kindHint: "freebie",
      categoryHint: "game",
      tags: ["game", "free", "itad", ...(shop ? [shop.toLowerCase()] : [])],
      raw: { id: g.id, shop, details: detailsUrl || null, mode: "giveaways" },
    });
  }
  return items;
}

function parseBundles(data: unknown, nowMs: number, kindHint: string, categoryHint: string): RawItem[] {
  const list = unwrapList<ItadBundle>(data);
  const items: RawItem[] = [];
  for (const b of list) {
    const title = cleanText(b.title ?? b.bundle_title, 200);
    const url = typeof b.url === "string" && b.url.trim() ? b.url.trim() : typeof b.details === "string" ? b.details.trim() : "";
    if (!title || !/^https?:\/\//i.test(url)) continue;
    const expiresAt = parseDate(b.expiry ?? b.expiry_at ?? null);
    if (isExpired(expiresAt, nowMs)) continue;
    const publishedAt = parseDate(b.publish ?? b.start_at ?? null);
    const shop = shopNameOf(b.page) || shopNameOf(b.shop);
    const tiers = Array.isArray(b.tiers) ? b.tiers : [];

    let minPrice: ItadPrice | null = null;
    const gameTitles: string[] = [];
    for (const tier of tiers) {
      if (tier?.price && typeof tier.price.amount === "number" && Number.isFinite(tier.price.amount)) {
        if (!minPrice || tier.price.amount < (minPrice.amount ?? Infinity)) {
          minPrice = tier.price;
        }
      }
      if (Array.isArray(tier?.games)) {
        for (const gm of tier.games) {
          const gt = cleanText(gm?.title, 80);
          if (gt && !gameTitles.includes(gt)) gameTitles.push(gt);
        }
      }
    }
    const gameCount =
      typeof b.counts?.games === "number" && b.counts.games > 0
        ? b.counts.games
        : typeof b.game_count === "number" && b.game_count > 0
          ? b.game_count
          : gameTitles.length;
    const priceText = minPrice ? `${formatMoney(minPrice)} 起` : "";
    const idStr = b.id !== undefined && b.id !== null ? String(b.id).trim() : "";
    const summaryParts = [
      shop ? `平台：${shop}` : "",
      priceText ? `最低档 ${priceText}` : "",
      gameCount > 0 ? `含 ${gameCount} 款游戏` : "",
      tiers.length > 0 ? `${tiers.length} 个档位` : "",
      gameTitles.length > 0 ? `包含：${gameTitles.slice(0, 4).join(" / ")}${gameTitles.length > 4 ? " 等" : ""}` : "",
      expiresAt ? `截止：${expiresAt.slice(0, 10)}` : "",
    ].filter(Boolean);

    items.push({
      externalId: idStr ? `itad-bundle-${idStr}` : url,
      url,
      title: `【${priceText || "慈善包"}】 ${title}${shop ? ` (${shop})` : ""}`,
      summary: summaryParts.join(" · ") || "游戏慈善包",
      author: shop || "IsThereAnyDeal",
      publishedAt,
      expiresAt,
      kindHint,
      categoryHint,
      tags: ["game", "bundle", "deal", "itad", ...(shop ? [shop.toLowerCase()] : [])],
      raw: { id: b.id, shop, gameCount, minPrice, mode: "bundles" },
    });
  }
  return items;
}

function parseDeals(data: unknown, nowMs: number, kindHint: string, categoryHint: string): RawItem[] {
  const list = unwrapList<ItadDealEntry>(data);
  const items: RawItem[] = [];
  for (const entry of list) {
    const title = cleanText(entry.title, 200);
    const deal = entry.deal;
    const url = typeof deal?.url === "string" ? deal.url.trim() : "";
    if (!title || !deal || !/^https?:\/\//i.test(url)) continue;
    const expiresAt = parseDate(deal.expiry ?? null);
    if (isExpired(expiresAt, nowMs)) continue;
    const publishedAt = parseDate(deal.timestamp ?? deal.since ?? null);
    const shop = shopNameOf(deal.shop);
    const cut = typeof deal.cut === "number" && Number.isFinite(deal.cut) ? Math.round(deal.cut) : 0;
    const saleText = formatMoney(deal.price);
    const regularText = formatMoney(deal.regular);
    const isFree = cut >= 100 || (deal.price?.amount !== undefined && deal.price.amount === 0);
    const tag = isFree ? "【免费领】" : `【${cut > 0 ? `-${cut}% ` : ""}${saleText || "特惠"}】`;
    const voucher = typeof deal.voucher === "string" ? deal.voucher.trim() : "";
    const imageUrl = sanitizeImageUrl(
      entry.assets?.banner400 ?? entry.assets?.banner600 ?? entry.assets?.banner300 ?? entry.assets?.boxart,
    );
    const summaryParts = [
      isFree ? "100% 限免" : [cut > 0 ? `折扣 -${cut}%` : "", saleText ? `现价 ${saleText}` : "", regularText ? `原价 ${regularText}` : ""].filter(Boolean).join("，"),
      shop ? `商店：${shop}` : "",
      voucher ? `优惠码：${voucher}` : "",
      expiresAt ? `截止：${expiresAt.slice(0, 10)}` : "",
    ].filter(Boolean);
    const shopId = typeof deal.shop === "object" && deal.shop?.id != null ? String(deal.shop.id) : shop || "0";
    const idStr = typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : url;

    items.push({
      externalId: `itad-deal-${idStr}-${shopId}`,
      url,
      title: `${tag} ${title}${shop ? ` (${shop})` : ""}`,
      summary: summaryParts.join(" · ") || title,
      author: shop || "IsThereAnyDeal",
      publishedAt,
      expiresAt,
      imageUrl,
      kindHint: isFree ? "freebie" : kindHint,
      categoryHint,
      tags: ["game", "itad", isFree ? "free" : "deal", ...(shop ? [shop.toLowerCase()] : [])],
      raw: { id: entry.id, shop, cut, price: deal.price, regular: deal.regular, voucher: voucher || null, mode: "deals" },
    });
  }
  return items;
}

/**
 * IsThereAnyDeal (ITAD) API v2 采集器。
 *
 * - API Key 强制走 `ITAD-API-Key` 请求头，绝不拼进 URL `?key=`，且所有日志与异常均做脱敏；
 * - `mode: "giveaways"`（默认，兼容老库 legacy `{ feeds: [...] }` 配置）：拉 `GET /giveaways/v1`，
 *   未配置 `ITAD_API_KEY` 时自动回退官方 giveaways RSS，保持 `rss-isthereanydeal` 的纯白嫖语义与开箱可用；
 * - `mode: "bundles"` / `"deals"`：拉 `GET /bundles/v1` 或 `GET /deals/v2`（默认独立建源，不污染 `FREEBIE_ONLY_SOURCES`）。
 */
export const itadCollector: Collector = {
  kind: "itad",
  label: "IsThereAnyDeal API v2",
  defaults: {
    config: {
      mode: "giveaways",
      limit: 30,
      fallbackRssUrl: DEFAULT_ITAD_GIVEAWAYS_RSS,
    },
  },
  async collect(ctx) {
    const mode = resolveMode(ctx.config);
    const apiKey = resolveApiKey(ctx.config);
    const fallback = resolveFallbackRss(ctx.config);
    const maxAllowed = mode === "deals" ? 200 : 50;
    const limit = clampInt(ctx.config.limit ?? fallback.limit ?? ctx.maxItems, 30, 1, Math.min(maxAllowed, ctx.maxItems));

    if (!apiKey) {
      if (mode === "giveaways") {
        ctx.log(`ITAD_API_KEY 未配置，回退至官方 RSS: ${fallback.url}`);
        return rssCollector.collect({
          ...ctx,
          config: {
            feeds: [
              {
                id: "itad",
                url: fallback.url,
                limit,
                ...(fallback.via ? { via: fallback.via } : {}),
                kindHint: "freebie",
                categoryHint: "game",
              },
            ],
          },
        });
      }
      throw new Error(`未配置 ITAD_API_KEY（${mode} 模式需要环境变量 ITAD_API_KEY 或在源 JSON 配置中填写 apiKey）`);
    }

    const country =
      typeof ctx.config.country === "string" && /^[a-z]{2}$/i.test(ctx.config.country.trim())
        ? ctx.config.country.trim().toUpperCase()
        : "US";
    const mature = ctx.config.mature === true;
    const sort = typeof ctx.config.sort === "string" && ctx.config.sort.trim() ? ctx.config.sort.trim() : "";
    const kindHint = typeof ctx.config.kindHint === "string" && ctx.config.kindHint.trim() ? ctx.config.kindHint.trim() : "deal";
    const categoryHint = typeof ctx.config.categoryHint === "string" && ctx.config.categoryHint.trim() ? ctx.config.categoryHint.trim() : "game";
    const nowMs = Date.now();

    if (mode === "giveaways") {
      const qs = new URLSearchParams({
        limit: String(limit),
        offset: "0",
        expired: "false",
        mature: String(mature),
      });
      if (sort) qs.set("sort", sort);
      const data = await fetchItadJson<unknown>(ctx, `${ITAD_API_BASE}/giveaways/v1?${qs.toString()}`, apiKey);
      const items = parseGiveaways(data, nowMs).slice(0, limit);
      ctx.log(`parsed ${items.length} giveaways`);
      return { items, cursor: null };
    }

    if (mode === "bundles") {
      const qs = new URLSearchParams({
        country,
        limit: String(limit),
        offset: "0",
        expired: "false",
        mature: String(mature),
      });
      if (sort) qs.set("sort", sort);
      const data = await fetchItadJson<unknown>(ctx, `${ITAD_API_BASE}/bundles/v1?${qs.toString()}`, apiKey);
      const items = parseBundles(data, nowMs, kindHint, categoryHint).slice(0, limit);
      ctx.log(`parsed ${items.length} bundles`);
      return { items, cursor: null };
    }

    const qs = new URLSearchParams({
      country,
      limit: String(limit),
      offset: "0",
      nondeals: "false",
      mature: String(mature),
      sort: sort || "-cut",
    });
    if (Array.isArray(ctx.config.shops)) {
      const shops = ctx.config.shops
        .map((s) => Number(s))
        .filter((n) => Number.isInteger(n) && n > 0);
      if (shops.length) qs.set("shops", shops.join(","));
    }
    const data = await fetchItadJson<unknown>(ctx, `${ITAD_API_BASE}/deals/v2?${qs.toString()}`, apiKey);
    const items = parseDeals(data, nowMs, kindHint, categoryHint).slice(0, limit);
    ctx.log(`parsed ${items.length} deals`);
    return { items, cursor: null };
  },
};
