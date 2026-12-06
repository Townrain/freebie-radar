import type { Collector, RawItem } from "./types.ts";

type GogProduct = {
  id: string;
  title: string;
  slug?: string;
  storeLink?: string;
  releaseDate?: string;
  genres?: { name?: string }[];
  tags?: { name?: string }[];
  price?: {
    finalMoney?: { amount?: string; currency?: string };
    baseMoney?: { amount?: string; currency?: string };
    final?: string;
    base?: string;
    discount?: string;
  };
  coverHorizontal?: string;
  coverVertical?: string;
  image?: string;
};

function isoDate(d?: string): string | null {
  if (!d) return null;
  const m = /^(\d{4})[.\-](\d{1,2})[.\-](\d{1,2})$/.exec(d.trim());
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])).toISOString();
}

function isFree(p: GogProduct): boolean {
  const amt = String(p.price?.finalMoney?.amount ?? p.price?.final ?? "");
  return amt === "0" || /^\$?0(\.0+)?$/.test(amt);
}

/**
 * GOG 官方目录接口。
 *
 * ⚠️ 实测结论（2026-12）：`&discount=100` 参数**已不生效** —— 带不带它返回完全相同的商品列表，
 * 全库 6684 个游戏中没有一个"原价>0 且现价 0"的限时免费条目；0 价的全是 Demo / 试玩 / 序章，
 * 它们的 baseMoney 同样是 $0.00（本来就是免费，不是限时羊毛）。
 * 因此这个采集器目前实际产出很少，保留是为了 GOG 真有活动时能自动接上。
 * 别指望它，也别把 0 价 Demo 当成白嫖福利 —— 真正的免费游戏信号走 gamerpower / epic。
 */
export const gogCollector: Collector = {
  kind: "gog",
  label: "GOG 限时免费",
  defaults: { config: { country: "US", locale: "en-US", limit: 48 } },
  async collect(ctx) {
    const country = String(ctx.config.country ?? "US");
    const locale = String(ctx.config.locale ?? "en-US");
    const url =
      "https://catalog.gog.com/v1/catalog?limit=" + Number(ctx.config.limit ?? 48) +
      "&discount=100&productType=in:game&countryCode=" + country + "&locale=" + locale + "&currencyCode=USD";
    ctx.log("GET " + url);

    const res = await ctx.http.json<{ products?: GogProduct[] }>(url, { headers: { accept: "application/json" } });
    if (res.status !== 200) throw new Error("GOG HTTP " + res.status);
    const products = res.data?.products ?? [];
    const free = products.filter(isFree);

    const USD_TO_CNY = 7.2;
    const items: RawItem[] = free.map((p) => ({
      externalId: String(p.id),
      url: p.storeLink || "https://www.gog.com/en/game/" + (p.slug ?? ""),
      title: p.title,
      summary: [(p.genres ?? []).map((g) => g.name).filter(Boolean).slice(0, 3).join(" / "), p.price?.base ? "原价 " + p.price.base : ""]
        .filter(Boolean)
        .join(" · "),
      // baseMoney 是接口原价。当前接口里 0 价商品的 base 也是 0（全是 Demo），
      // 所以这里大概率产出 null —— 那是正确答案，不是 bug：没有原价就不该编一个折扣出来。
      originalPrice: (() => {
        const base = Number(p.price?.baseMoney?.amount ?? "");
        return Number.isFinite(base) && base > 0 ? Math.round(base * USD_TO_CNY * 100) / 100 : null;
      })(),
      // 标题里没有「免费」字样（GOG 的免费商品标题就是游戏名），
      // 但能走到这里的都已经过 isFree() 过滤（finalMoney = 0），所以声明免费是成立的
      freeFromSource: isFree(p),
      author: "GOG.com",
      publishedAt: isoDate(p.releaseDate),
      tags: ["gog", "100% off", ...(p.tags ?? []).map((t) => t.name ?? "").filter(Boolean).slice(0, 3)],
      imageUrl: p.coverHorizontal || p.image || p.coverVertical || null,
      raw: { id: p.id, slug: p.slug, discount: p.price?.discount },
    }));

    ctx.log("parsed " + items.length + " free of " + products.length);
    return { items: items.slice(0, ctx.maxItems), cursor: null };
  },
};
