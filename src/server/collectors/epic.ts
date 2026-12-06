import type { Collector, RawItem } from "./types.ts";

type Offer = { startDate?: string; endDate?: string; discountSetting?: { discountPercentage?: number } };
type Promotion = { promotionalOffers?: Offer[] };
type Element = {
  id: string;
  title: string;
  description?: string;
  productSlug?: string | null;
  urlSlug?: string | null;
  url?: string | null;
  offerMappings?: { pageSlug?: string }[];
  price?: {
    totalPrice?: {
      discountPrice?: number;
      originalPrice?: number;
      /** 币种随 country 参数变化：US→USD，CN→CNY。不读它会把 ¥56 当成 $56 再乘 7.2 */
      currencyCode?: string;
      fmtPrice?: { originalPrice?: string };
    };
  };
  promotions?: { promotionalOffers?: Promotion[]; upcomingPromotionalOffers?: Promotion[] };
  keyImages?: { type?: string; url?: string }[];
};

function flatten(groups: Promotion[] | undefined): Offer[] {
  return (groups ?? []).flatMap((g) => g.promotionalOffers ?? []);
}

function slugOf(e: Element): string {
  const raw = e.productSlug || e.urlSlug || e.offerMappings?.[0]?.pageSlug || "";
  return raw.replace(/\/home$/, "");
}

/** Epic 官方免费游戏接口，能准确拿到「本周免费」与「即将免费」的起止时间。 */
export const epicCollector: Collector = {
  kind: "epic",
  label: "Epic Games 喜加一",
  defaults: { config: { includeUpcoming: false } },
  async collect(ctx) {
    const locale = String(ctx.config.locale ?? "zh-CN");
    const country = String(ctx.config.country ?? "CN");
    const url =
      "https://store-site-backend-static-ipv4.ak.epicgames.com/freeGamesPromotions?locale=" +
      encodeURIComponent(locale) +
      "&country=" +
      encodeURIComponent(country) +
      "&allowCountries=" +
      encodeURIComponent(country);
    ctx.log("GET " + url);

    const res = await ctx.http.json<{ data?: { Catalog?: { searchStore?: { elements?: Element[] } } } }>(url);
    if (res.status !== 200) throw new Error("Epic HTTP " + res.status);
    const elements = res.data?.data?.Catalog?.searchStore?.elements ?? [];

    const includeUpcoming = ctx.config.includeUpcoming === true;
    const items: RawItem[] = [];

    for (const e of elements) {
      const current = flatten(e.promotions?.promotionalOffers).filter(
        (o) => Number(o.discountSetting?.discountPercentage ?? -1) === 0,
      );
      const upcoming = includeUpcoming
        ? flatten(e.promotions?.upcomingPromotionalOffers).filter(
            (o) => Number(o.discountSetting?.discountPercentage ?? -1) === 0,
          )
        : [];

      if (!current.length && !upcoming.length) continue;
      // 跳过原本就永久免费（原价 0）的游戏，如常驻免费网游
      const origNum = e.price?.totalPrice?.originalPrice;
      if (typeof origNum === "number" && origNum === 0) continue;
      const slug = slugOf(e);
      const isNow = current.length > 0;
      const window0 = (isNow ? current[0] : upcoming[0]) ?? {};
      const original = e.price?.totalPrice?.fmtPrice?.originalPrice ?? "";

      const imgs = e.keyImages ?? [];
      const pickImg =
        imgs.find((k) => k.type === "OfferImageWide")?.url ||
        imgs.find((k) => k.type === "DieselStoreFrontWide")?.url ||
        imgs.find((k) => k.type === "Thumbnail")?.url ||
        imgs.find((k) => k.url)?.url ||
        null;

      // Epic 的 originalPrice 单位是「分」，但**币种随 country 参数变化**：
      // country=US → currencyCode=USD, originalPrice=1999 即 $19.99
      // country=CN → currencyCode=CNY, originalPrice=6000 即 ¥60.00
      // 所以不能硬编码 ×7.2，必须按 currencyCode 归一化（曾把 ¥56 算成 ¥403.2，错了 7.2 倍）
      const tp = e.price?.totalPrice;
      const origCents = Number(tp?.originalPrice ?? 0);
      const currency = String(tp?.currencyCode ?? "").toUpperCase();
      const toCny = (cents: number): number | null => {
        if (!Number.isFinite(cents) || cents <= 0) return null;
        const amount = cents / 100;
        const cny = currency === "CNY" ? amount : amount * 7.2;
        return Math.round(cny * 100) / 100;
      };
      items.push({
        externalId: e.id,
        url: "https://store.epicgames.com/zh-CN/p/" + (slug || e.id),
        title: (isNow ? "【本周免费】" : "【即将免费】") + (e.title ?? ""),
        summary: [e.description, original ? "原价 " + original : ""].filter(Boolean).join(" · "),
        originalPrice: toCny(origCents),
        freeFromSource: true,
        author: "Epic Games",
        publishedAt: window0.startDate ?? null,
        expiresAt: window0.endDate ?? null,
        imageUrl: pickImg,
        tags: ["epic", isNow ? "当前免费" : "即将免费"],
        raw: { slug, id: e.id, isNow, start: window0.startDate, end: window0.endDate },
      });
    }

    ctx.log("parsed " + items.length + " epic freebies");
    return { items: items.slice(0, ctx.maxItems), cursor: null };
  },
};
