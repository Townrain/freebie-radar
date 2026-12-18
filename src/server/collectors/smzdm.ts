import { config } from "../config.ts";
import { cleanText, parseDate, sanitizeImageUrl } from "../enrich/normalize.ts";
import type { Collector, RawItem } from "./types.ts";

const SMZDM_LIST_API = "https://api.smzdm.com/v1/list";
const SMZDM_APP_UA = "smzdm_android_V10.4.1 rv:841 (Redmi Note 12;Android13;zh)smzdmapp";

type SmzdmRow = {
  article_id?: string | number;
  article_channel_id?: string | number;
  article_channel_name?: string;
  article_title?: string;
  article_price?: string;
  article_mall?: string;
  article_url?: string;
  article_date?: string;
  article_format_date?: string;
  article_unix_date?: string | number;
  publish_date_lt?: string | number;
  article_pic?: string;
  article_filter_content?: string;
  article_category_name1?: string;
  article_worthy?: string | number;
  article_unworthy?: string | number;
  article_comment?: string | number;
  article_is_sold_out?: string | number;
  article_is_timeout?: string | number;
};

type SmzdmResponse = {
  error_code?: string | number;
  error_msg?: string;
  data?: {
    rows?: SmzdmRow[];
  } | unknown[];
};

function parseSmzdmDate(row: SmzdmRow): string | null {
  for (const candidate of [row.publish_date_lt, row.article_unix_date]) {
    if (candidate === undefined || candidate === null || candidate === "") continue;
    const n = Number(candidate);
    if (Number.isFinite(n) && n > 1_000_000_000) {
      return parseDate(n);
    }
  }
  const raw = typeof row.article_date === "string" ? row.article_date.trim() : "";
  if (!raw || raw.startsWith("0000-")) return null;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(:\d{2})?$/.test(raw)) {
    const normalized = raw.length === 16 ? `${raw}:00` : raw;
    return parseDate(`${normalized.replace(" ", "T")}+08:00`);
  }
  return null;
}

function isFlaggedTrue(v: unknown): boolean {
  return v === true || v === 1 || v === "1" || v === "true";
}

function normalizeSmzdmUrl(rawUrl: string, id: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return id ? `https://www.smzdm.com/p/${encodeURIComponent(id)}/` : null;
  try {
    const u = new URL(trimmed.startsWith("//") ? `https:${trimmed}` : trimmed);
    const host = u.hostname.toLowerCase();
    // 严格剔除长文/原创/社区文章（post.smzdm.com），避免好文混入好价频道
    if (host === "post.smzdm.com" || host.endsWith(".post.smzdm.com")) return null;
    if (/^\d+$/.test(id) && (host === "www.smzdm.com" || host === "faxian.smzdm.com" || host === "smzdm.com")) {
      return `https://www.smzdm.com/p/${id}/`;
    }
    if (u.protocol === "http:" && host.endsWith("smzdm.com")) u.protocol = "https:";
    return u.protocol === "http:" || u.protocol === "https:" ? u.toString() : null;
  } catch {
    return null;
  }
}

function normalizeChannels(raw: unknown): Set<string> {
  if (Array.isArray(raw)) {
    const list = raw.map((v) => String(v ?? "").trim()).filter((v) => v && v !== "11");
    if (list.length) return new Set(list);
  }
  // 默认严格限定 article_channel_id == "2"（发现好价频道）；管理员可按需配置 ["1", "2"] 纳入国内精选
  return new Set(["2"]);
}

function normalizeKeywords(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [""];
  const list = raw
    .filter((v): v is string => typeof v === "string")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 5);
  return list.length ? [...new Set(list)] : [""];
}

function cleanPrice(raw: unknown): string {
  const s = cleanText(typeof raw === "string" ? raw : "", 80);
  if (!s || s.startsWith("#")) return "";
  return s;
}

/**
 * 什么值得买（SMZDM）发现/好价公开列表 API 采集器。
 *
 * 实测（2026-12-16，本机国内直连）：
 * - 网页端 `faxian.smzdm.com/feed` 与 `json_more` 接口返回 HTTP 202 + `probe.js` JS 挑战；
 * - 移动端列表接口 `https://api.smzdm.com/v1/list?keyword=&order=time&limit=30&offset=0`
 *   在携带 App UA 时直接返回 HTTP 200 JSON（含 `article_channel_id`、`publish_date_lt`、`article_price`）。
 * - 因接口混排 `1`（国内精选）、`2`（发现好价）、`11`（原创文章/post.smzdm.com），
 *   默认严格过滤 `article_channel_id === "2"` 且显式剔除 `post.smzdm.com` 与售罄/过期条目。
 */
export const smzdmDealsCollector: Collector = {
  kind: "smzdm-deals",
  label: "什么值得买 · 发现好价 (API)",
  defaults: {
    config: {
      channels: ["2"],
      limit: 25,
      kindHint: "deal",
      categoryHint: "goods",
    },
  },
  async collect(ctx) {
    const limitRaw = Number(ctx.config.limit ?? 25);
    const limit = Math.min(Math.max(1, Number.isFinite(limitRaw) ? Math.round(limitRaw) : 25), ctx.maxItems, 50);
    const allowedChannels = normalizeChannels(ctx.config.channels);
    const keywords = normalizeKeywords(ctx.config.keywords);
    const minWorthyRaw = Number(ctx.config.minWorthy ?? 0);
    const minWorthy = Number.isFinite(minWorthyRaw) && minWorthyRaw > 0 ? Math.round(minWorthyRaw) : 0;
    const kindHint = typeof ctx.config.kindHint === "string" && ctx.config.kindHint.trim() ? ctx.config.kindHint.trim() : "deal";
    const categoryHint = typeof ctx.config.categoryHint === "string" && ctx.config.categoryHint.trim() ? ctx.config.categoryHint.trim() : "goods";
    // 接口混排多个频道，按目标条数 2 倍拉取（上限 50）保证过滤后有足够条目
    const fetchLimit = Math.min(50, Math.max(limit * 2, 20));

    const items: RawItem[] = [];
    const seen = new Set<string>();
    const problems: string[] = [];
    let okRequests = 0;

    for (const keyword of keywords) {
      const qs = new URLSearchParams({
        keyword,
        order: "time",
        limit: String(fetchLimit),
        offset: "0",
      });
      const url = `${SMZDM_LIST_API}?${qs.toString()}`;
      ctx.log(`GET ${url}`);

      let payload: SmzdmResponse;
      try {
        const res = await ctx.http.text(url, {
          headers: {
            "User-Agent": SMZDM_APP_UA,
            Accept: "application/json",
          },
          maxResponseBytes: config.rssMaxBytes,
        });

        if (res.status === 202 || res.status === 403 || res.status === 429) {
          const isProbe = /probe\.js|buid/i.test(res.body);
          throw new Error(`SMZDM 接口触发风控/限流 (HTTP ${res.status}${isProbe ? "，JS 挑战" : ""})`);
        }
        if (res.status !== 200) {
          throw new Error(`SMZDM 接口 HTTP ${res.status}`);
        }
        try {
          payload = JSON.parse(res.body) as SmzdmResponse;
        } catch {
          const isHtml = /^\s*</.test(res.body);
          throw new Error(`SMZDM 接口返回非 JSON 响应${isHtml ? "（疑似拦截页/JS 挑战）" : ""}`);
        }
        if (payload.error_code !== undefined && String(payload.error_code) !== "0") {
          throw new Error(`SMZDM API 错误 (${payload.error_code}): ${payload.error_msg ?? "unknown"}`);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        problems.push(keyword ? `[${keyword}] ${msg}` : msg);
        ctx.log(`FAILED ${keyword || "(all)"}: ${msg}`);
        continue;
      }
      okRequests += 1;

      const rows =
        payload.data && !Array.isArray(payload.data) && Array.isArray(payload.data.rows)
          ? payload.data.rows
          : [];

      for (const row of rows) {
        const channelId = String(row.article_channel_id ?? "").trim();
        if (!allowedChannels.has(channelId)) continue;
        if (isFlaggedTrue(row.article_is_sold_out) || isFlaggedTrue(row.article_is_timeout)) continue;

        const id = String(row.article_id ?? "").trim();
        const title = cleanText(row.article_title, 200);
        if (!id || !title || seen.has(id)) continue;

        const itemUrl = normalizeSmzdmUrl(String(row.article_url ?? ""), id);
        if (!itemUrl) continue;

        const worthy = Number(row.article_worthy ?? 0) || 0;
        const unworthy = Number(row.article_unworthy ?? 0) || 0;
        if (minWorthy > 0 && worthy < minWorthy) continue;

        const price = cleanPrice(row.article_price);
        const mall = cleanText(row.article_mall, 40);
        const desc = cleanText(row.article_filter_content, 240);
        const publishedAt = parseSmzdmDate(row);
        const rawPic = typeof row.article_pic === "string" ? row.article_pic.trim().replace(/^http:\/\//i, "https://") : "";
        const imageUrl = sanitizeImageUrl(rawPic);
        const fullTitle = price && !title.includes(price) ? `${title} · ${price}` : title;
        const summaryParts = [
          mall ? `商城：${mall}` : "",
          price ? `价格：${price}` : "",
          worthy > 0 || unworthy > 0 ? `值 ${worthy} / 不值 ${unworthy}` : "",
          desc,
        ].filter(Boolean);

        seen.add(id);
        items.push({
          externalId: `smzdm-${id}`,
          url: itemUrl,
          title: fullTitle,
          summary: summaryParts.join(" · ") || fullTitle,
          author: mall || "什么值得买",
          publishedAt,
          imageUrl,
          kindHint,
          categoryHint,
          tags: ["smzdm", "deal", `ch-${channelId}`, ...(mall ? [mall.toLowerCase()] : []), ...(keyword ? [keyword] : [])],
          raw: {
            article_id: id,
            channel_id: channelId,
            channel_name: row.article_channel_name ?? null,
            price: price || null,
            mall: mall || null,
            worthy,
            unworthy,
          },
        });
        if (items.length >= limit) break;
      }
      if (items.length >= limit) break;
    }

    if (!okRequests && problems.length) {
      throw new Error(problems.join("; "));
    }
    ctx.log(`parsed ${items.length} deals (channels=${[...allowedChannels].join(",")})`);
    return {
      items: items.slice(0, limit),
      cursor: null,
      degraded: problems.length ? problems.join("; ") : null,
    };
  },
};
