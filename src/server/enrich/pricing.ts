import { REVOKED_FREE } from "./evidence.ts";
/** 从标题/摘要里判定「要花多少钱」，用于「最高 willing to pay」筛选。 */

export type PriceInfo = {
  /** 归一化到人民币的金额；null 表示未知（不是 0） */
  price: number | null;
  /** 原始币种，便于展示 */
  currency: "CNY" | "USD" | null;
  /** 明确免费/白嫖 */
  isFree: boolean;
  /**
   * 原价（归一化到人民币）。只用来展示「省多少 / 打几折」，从不参与「最高能付多少」筛选。
   * 采集器能给出结构化原价时直接传 `original`；否则从文案的「原价 $X」里捞。
   */
  originalPrice: number | null;
  /** 折扣率 0-1（0.83 = 省 83%）；原价缺失、或原价 <= 现价时为 null */
  discountPct: number | null;
  /**
   * 明确的「永久免费」（而非限时免费）。
   * 区分这两者是这个项目的老问题：GOG 上 55 个 ¥0 老游戏曾被全部当成 100% 折扣。
   */
  isPermanentFree: boolean;
};

const USD_TO_CNY = 7.2;

/** 明确的免费说法。注意这里不含「原价」，否则「原价￥99，现价 0」会被判成原价免费。 */
const FREE = /免费|白嫖|(?:^|[^\d.])0(?:\.0+)?\s*元|零元|[$¥￥]\s*0(?:\.0+)?(?![\d.])|限免|白送|白给|免单|不要钱|免费领|报名领|免费送|每天送|每日送|\bfree(?:bie)?\b/i;
const FAKE_FREE = /\bfree\s+(?:shipping|delivery|returns?|pickup|update|cancellation)\b|免运费|免邮|包邮|免费更新|免费升级|免费取消|免费退改/gi;

/** 只有这几种表达才是「你要付的钱」，避免把「省 30 块」「200 元耳机怎么选」当成价格。 */
const PATTERNS: { re: RegExp; currency: "CNY" | "USD" }[] = [
  { re: /[¥￥]\s*(\d+(?:\.\d+)?)/g, currency: "CNY" },
  { re: /(?:最低|仅需|只需|只要|低至|原价\s*)?\s*(\d+(?:\.\d+)?)\s*元\s*(?:起|购|入手|到手|拿下|带走)/g, currency: "CNY" },
  { re: /(?:最低|仅需|只需|只要|低至)\s*(\d+(?:\.\d+)?)\s*元/g, currency: "CNY" },
  { re: /(\d+(?:\.\d+)?)\s*元\s*[/每]\s*(?:月|年|季)/g, currency: "CNY" },
  { re: /(\d+(?:\.\d+)?)\s*(?:美元|USD\b)/gi, currency: "USD" },
  { re: /\$\s*(\d+(?:\.\d+)?)/g, currency: "USD" },
];

/** 命中位置前面出现这些词，说明这个数字不是售价。 */
const NEGATIVE = /省|贵|涨|降|价值|原价|满|返|抵|券|优惠|股价|市值|卖掉|售价为|售价约|收入|亏|送|赠|抽|奖|赢|领取|获得|累计|最高/;

/**
 * 原价专用模式：只在明确写了「原价 / 划线价 / 价值」时才认。
 * 与售价模式分开，是因为售价那边必须把「原价」当负向词（否则省钱金额会被当成实付），
 * 而这里反过来只认它 —— 同一段文字里的同一个数字，两种用途需要两套口径。
 */
const ORIGINAL_PATTERNS: { re: RegExp; currency: "CNY" | "USD" }[] = [
  { re: /原价\s*[¥￥]\s*(\d+(?:\.\d+)?)/g, currency: "CNY" },
  { re: /原价\s*(?:为|是|约)?\s*(\d+(?:\.\d+)?)\s*元/g, currency: "CNY" },
  { re: /原价\s*\$\s*(\d+(?:\.\d+)?)/gi, currency: "USD" },
  { re: /原价\s*(\d+(?:\.\d+)?)\s*(?:美元|USD\b)/gi, currency: "USD" },
];

/** 永久免费信号：这类条目「免费」不是羊毛，是天经地义的常态。 */
const PERMANENT_FREE =
  /永久免费|完全免费(?!\s*领取)|常驻免费|一直免费|本来就是免费|免费网游|free\s*to\s*play|\bf2p\b|永免/i;

/**
 * 限时信号：出现任何一种都说明这是**有时效的活动**，不是永久免费。
 * 必须优先于 PERMANENT_FREE —— Steam 的 "FREE WEEKEND ... Have a F2P Event" 同时含 F2P 和限时语义，
 * 只看 PERMANENT_FREE 会把限时白嫖误判成永久免费，进而被推送侧整条拦掉（真羊毛丢失）。
 */
const LIMITED_TIME =
  /限时|限免|免费周末|free\s*weekend|free\s*play\s*weekend|仅限|截止|ends?\s|until\s|活动|领取|喜加一|giveaway|限时免费|试玩/i;

function contextIsNegative(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 8), index);
  if (NEGATIVE.test(before)) return true;
  const beforeEnglish = text.slice(Math.max(0, index - 36), index);
  return /(?:original(?:\s+price)?|normally|worth|valued\s+at|(?:retail|regular)(?:\s+price)?|value\s*(?:of|:)?)\s*$/i.test(beforeEnglish) ||
    /^(?:[$￥¥]\s*)?\d+(?:\.\d+)?\s*(?:美元|USD)?\s*(?:价值|\bvalue\b|\bworth\b)/i.test(text.slice(index, index + 60));
}

const toCny = (value: number, currency: "CNY" | "USD") => (currency === "USD" ? value * USD_TO_CNY : value);

/** 从文案里捞「原价」，只在明确标注时命中。 */
export function extractOriginalPrice(title: string, summary?: string | null): { value: number; currency: "CNY" | "USD" } | null {
  const text = title + " " + (summary ?? "");
  let best: { value: number; currency: "CNY" | "USD" } | null = null;
  for (const { re, currency } of ORIGINAL_PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(text))) {
      const raw = Number(m[1]);
      if (!Number.isFinite(raw) || raw <= 0 || raw > 1_000_000) continue;
      const cny = toCny(raw, currency);
      if (!best || cny > best.value) best = { value: cny, currency };
    }
  }
  return best;
}

/** 折扣率；原价缺失或原价不高于现价时返回 null（不打折不是折扣 0%）。 */
export function discountRatio(price: number | null, originalPrice: number | null): number | null {
  if (typeof price !== "number" || typeof originalPrice !== "number") return null;
  if (originalPrice <= 0 || price < 0 || price >= originalPrice) return null;
  return Math.round((1 - price / originalPrice) * 1000) / 1000;
}

export type ExtractPriceOptions = {
  /**
   * 采集器自带的结构化原价（人民币）。
   * CheapShark 的 normalPrice、GOG 的 baseMoney、Epic 的 originalPrice 都是可信数值，
   * 优先级高于从文案里正则捞到的「原价 $X」—— 后者是二手转述，前者是接口一手数据。
   */
  original?: number | null;
  /**
   * 采集器明确声明「本次是限时免费 / 100% off」。
   * GOG 的 `discount=100` 接口和 Epic 的 `discountPercentage === 0` 属于这一档。
   */
  freeFromSource?: boolean;
};

export function extractPrice(title: string, summary?: string | null, options: ExtractPriceOptions = {}): PriceInfo {
  const text = title + " " + (summary ?? "");
  // 免费只从标题确认；撤销通知可来自摘要，不能继续存成零元。
  const strippedTitle = title.replace(FAKE_FREE, " ");
  const revoked = REVOKED_FREE.test(text);
  // 永久免费 = 命中永久信号 **且** 没有任何限时语义；否则就是限时白嫖，不能当"不是羊毛"处理
  const isPermanentFree = !revoked && PERMANENT_FREE.test(strippedTitle) && !LIMITED_TIME.test(text);
  const isFree = !revoked && (FREE.test(strippedTitle) || options.freeFromSource === true);
  // 恢复原价是当前价；仍保留对赠品价值、历史原价和优惠额的排除。
  const priceText = revoked ? text.replace(/恢复\s*(?:原价|正常价)/g, "现价") : text;
  const freeTrial = isFree && /免费试用|免费体验|首月免费|free\s+trial/i.test(title) && /到期|之后|试用后|次月|\b(?:then|thereafter|after)\b/i.test(text);
  let best: { value: number; currency: "CNY" | "USD" } | null = null;
  for (const { re, currency } of PATTERNS) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(priceText))) {
      const raw = Number(m[1]);
      if (!Number.isFinite(raw) || raw <= 0 || raw > 1_000_000) continue;
      if (contextIsNegative(priceText, m.index)) continue;
      const cny = toCny(raw, currency);
      if (!best || cny < best.value) best = { value: cny, currency };
    }
  }

  // 原价：接口一手数据优先，其次文案里的「原价 $X」。
  const scraped = extractOriginalPrice(title, summary);
  const originalPrice =
    typeof options.original === "number" && Number.isFinite(options.original) && options.original > 0
      ? Math.round(options.original * 100) / 100
      : scraped
        ? Math.round(scraped.value * 100) / 100
        : null;
  const currency = best?.currency ?? scraped?.currency ?? "CNY";

  // 实付价格优先于附赠免费；明确在试用之后才收费的仍按当前零元。
  if (isFree && (!best || freeTrial)) {
    return {
      price: 0,
      currency,
      isFree: true,
      originalPrice,
      discountPct: discountRatio(0, originalPrice),
      isPermanentFree,
    };
  }
  if (!best) {
    // 没抓到售价但接口声明了免费（GOG discount=100 的标题里没有「免费」二字）
    if (options.freeFromSource === true && !revoked) {
      return {
        price: 0,
        currency,
        isFree: true,
        originalPrice,
        discountPct: discountRatio(0, originalPrice),
        isPermanentFree,
      };
    }
    return { price: null, currency: null, isFree: false, originalPrice, discountPct: null, isPermanentFree };
  }
  const price = Math.round(best.value * 100) / 100;
  return { price, currency, isFree: false, originalPrice, discountPct: discountRatio(price, originalPrice), isPermanentFree };
}
