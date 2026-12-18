/**
 * 跨源去重指纹与聚类器：
 * 1. 对含《》的标题（游戏/软件/书名），同时抽取中文名与英文名，避免
 *    "《斗阵骑士 Knightica》"（产出 knightica）与 "《斗阵骑士》"（产出 斗阵骑士）互相失配。
 * 2. 对纯英文标题，剔除 [平台] 标签与停用词，保留专有名词。
 * 3. 对无《》的中文/中英混排标题，保留中文主体词而非丢光中文只剩 "coding plan" / "windows"，
 *    避免不同商家的相同品类福利被误合并。
 * 4. 在筛选/推送/精选时用 Union-Find 做连通分量聚类，只要存在双语桥接条目，
 *    同组所有中英文来源报道都会收敛到同一聚类。
 */

const MERGE_STOP = new Set([
  "epic", "steam", "gog", "games", "game", "store", "mobile", "android", "ios", "pc", "multi",
  "itch", "indiegala", "humble", "fanatical", "ubisoft", "xbox", "ps4", "ps5", "switch", "egs",
  "free", "freebie", "freebies", "giveaway", "giveaways", "offer", "deal", "deals", "sale",
  "dlc", "key", "keys", "cdkey", "steamkey", "license", "lifetime", "edition", "bundle", "titles", "title",
  "the", "for", "and", "with", "via", "new", "now", "week", "weekly", "today", "this", "next",
  "is", "are", "was", "will", "be", "on", "to", "of", "in", "at", "from", "you", "your", "get", "grab", "claim",
  "available", "live", "out", "hand", "here", "more", "than", "just", "but", "see", "below",
  "prime", "members", "gaming", "official", "percent", "off", "keep", "forever", "redeem",
  "discount", "coupon", "promo", "psa", "aff", "noaff", "pcdd", "ad", "reg", "ca", "us", "eu", "uk", "au",
  "reddit", "thread", "threads", "comment", "comments", "view", "join", "share", "shar",
  "alert", "weekend", "f2p", "event", "ends", "through", "pm", "am", "et", "pt", "utc",
  "jan", "feb", "mar", "apr", "jun", "jul", "aug", "sep", "oct", "nov", "dec",
  // 通用产品/技术词：不能单独作为去重键
  "ai", "app", "apps", "ip", "api", "web", "www", "http", "https", "com", "net", "org",
  "pro", "max", "plus", "lite", "beta", "alpha", "test", "demo", "trial", "vip",
  "ceo", "cto", "team", "news", "info", "blog", "post", "code", "dev", "devs",
  "gb", "mb", "tb", "gbps", "mbps", "ram", "cpu", "ssd", "vps", "vds", "cdn", "dns",
  "usd", "eur", "gbp", "cny", "rmb", "per", "month", "months", "year", "years", "day", "days", "hour", "hours",
]);

/** 《》里出现这些词时说明是标签/前缀（如《AFF》），不是商品名。 */
const BOOK_NOISE = new Set([
  "aff", "noaff", "无aff", "福利", "羊毛", "限免", "限时免费", "免费", "免费领", "免费领取",
  "喜加一", "白嫖", "活动", "教程", "攻略", "推荐", "公告", "置顶", "转载", "首发", "原创",
  "求助", "讨论", "抽奖", "优惠", "epic", "steam", "gog", "epic移动版", "steam限免",
]);

const CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/g;
const HAS_CJK_RE = /[\u4e00-\u9fff\u3400-\u4dbf]/;
const LATIN_RE = /[A-Za-z]/g;
const BRACKET_TAG_RE = /【[^】]*】|\[[^\]]*\]/g;
const PAREN_TAG_RE = /（[^）]*）|\([^)]*\)/g;
const EMOJI_RE = /[\p{Emoji_Presentation}\p{Extended_Pictographic}]/gu;
const CN_FILLER_RE =
  /(?:免费领取|免费领|免费送|限时免费|限免|免费|白嫖|喜加一|移动版|手游版|无aff|攻略|教程|活动|本周|本月|今日|今天|游戏|的)/gi;

function normalizeDedupSynonyms(title: string): string {
  return title
    .replace(/(?:哔哩哔哩|bilibili|小破站)/gi, "b站")
    .replace(/免费赠送|赠送/g, "送")
    .replace(/七天/g, "7天")
    .replace(/三天/g, "3天")
    .replace(/五天/g, "5天")
    .replace(/一个月/g, "1个月")
    .replace(/一年/g, "1年");
}

function utf8ByteLength(s: string): number {
  let bytes = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code <= 0x7f) bytes += 1;
    else if (code <= 0x7ff) bytes += 2;
    else bytes += 3;
  }
  return bytes;
}

function isValidKey(key: string): boolean {
  if (!key) return false;
  return utf8ByteLength(key) >= 4;
}

function extractLatinKey(text: string): string {
  const words = (text.match(/[A-Za-z][A-Za-z0-9:'!.-]{1,}/g) ?? [])
    .map((w) => w.replace(/[.'!-]+$/, "").toLowerCase())
    .filter((w) => w.length > 1 && !MERGE_STOP.has(w));
  if (!words.length) return "";
  return [...new Set(words)].slice(0, 4).join(" ");
}

function extractCjkFromBook(text: string): string {
  const withoutLatin = text.replace(/[A-Za-z][A-Za-z0-9:'!.-]*/g, " ");
  const cleaned = withoutLatin.replace(/[^\u4e00-\u9fff\u3400-\u4dbf0-9]+/g, "").trim();
  const cjkCount = (cleaned.match(CJK_RE) ?? []).length;
  return cjkCount >= 2 ? cleaned.slice(0, 40) : "";
}

function normalizeCnTitle(title: string, stripFiller: boolean): string {
  let s = normalizeDedupSynonyms(title)
    .replace(BRACKET_TAG_RE, " ")
    .replace(PAREN_TAG_RE, " ")
    .replace(/《([^》]{1,40})》/g, (_, inner: string) => {
      const norm = inner.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gi, "");
      return BOOK_NOISE.has(norm) ? " " : ` ${inner} `;
    })
    .replace(EMOJI_RE, " ");

  if (stripFiller) {
    s = s
      .replace(/\b(?:epic|steam|gog|aff|noaff)\b/gi, " ")
      .replace(CN_FILLER_RE, " ")
      // 「原价47」「价值¥99」是促销话术，不是商品名的一部分；留着会让同款福利的 key 各不相同
      .replace(/(?:原价|(?<!剩余)价值|总价值|售价|定价|官方价|市价)\s*[¥￥$]?\s*\d+(?:\.\d+)?/g, " ");
  }

  return s
    .replace(/[^a-z0-9\u4e00-\u9fff]+/gi, " ")
    .replace(/([\u4e00-\u9fff\u3400-\u4dbf])\s+/g, "$1")
    .replace(/\s+([\u4e00-\u9fff\u3400-\u4dbf])/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .slice(0, 60);
}

function findBookMatches(title: string): { inner: string; endIndex: number }[] {
  const matches: { inner: string; endIndex: number }[] = [];
  const bookRe = /《([^》]{2,40})》/g;
  let m: RegExpExecArray | null;
  while ((m = bookRe.exec(title)) !== null) {
    const inner = m[1]!.trim();
    const norm = inner.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/gi, "");
    if (!BOOK_NOISE.has(norm)) {
      matches.push({ inner, endIndex: m.index + m[0].length });
    }
  }
  return matches;
}

function hasBookTitle(title: string): boolean {
  return findBookMatches(title).length > 0;
}
function cleanEnglishForMerge(raw: string): string {
  let s = raw
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(/\b(?:buff\.ly|ow\.ly|redd\.it|bit\.ly|t\.co|tinyurl\.com|dlvr\.it|goo\.gl|youtu\.be|is\.gd|t\.me)\/\S+/gi, " ")
    .replace(/(?:^|\s)\/?r\/[A-Za-z0-9_]+/g, " ")
    .replace(/(?:^|\s)#[A-Za-z0-9_]+/g, " ")
    .replace(/\*\*|__|\\?->|→/g, " -> ")
    .replace(EMOJI_RE, " ");

  // 处理多方括号写法：[Multi] [Knightica] [CA$16.99 → Free] [Recruit...]
  if (/^(?:\[[^\]]+\]\s*){2,}/.test(s)) {
    const segs = [...s.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]!.trim());
    for (const seg of segs) {
      if (/[$€£¥%]|->|→|\bfree\b|\boff\b/i.test(seg)) continue;
      const candidate = extractLatinKey(seg);
      if (candidate && candidate.split(" ").length <= 4) {
        return seg;
      }
    }
  }

  s = s.replace(BRACKET_TAG_RE, " ").trim();

  // 在「is free / free via / — / . / ->」等说明分隔处切出主体产品名
  const cutRe =
    /(?:\s+(?:is|are)\s+(?:now\s+)?(?:completely\s+)?free\b|\s+will\s+be\s+free\b|\s+free\s+(?:to\s+keep|on|via|at|from|for)\b|\s+[—–|]\s+|\.\s+|\s+->\s+|\bview\s+post\s+on\s+reddit\b)/i;
  const hit = cutRe.exec(s);
  if (hit && hit.index > 0) {
    const head = s.slice(0, hit.index).trim();
    if (extractLatinKey(head)) return head;
    const tail = s.slice(hit.index + hit[0].length).replace(/^[:\s—–-]+/, "").trim();
    const tailHit = cutRe.exec(tail);
    const clause = tailHit && tailHit.index > 0 ? tail.slice(0, tailHit.index).trim() : tail;
    if (extractLatinKey(clause)) return clause;
  }
  return s;
}
/**
 * 从标题提取可用于跨源合并的所有等价指纹：
 * - 单条《斗阵骑士 Knightica》会同时返回 ["knightica", "斗阵骑士"]，从而打通纯英文与纯中文报道。
 */
export function extractMergeKeys(title: string): string[] {
  const keys: string[] = [];
  const push = (k: string) => {
    if (isValidKey(k) && !keys.includes(k)) keys.push(k);
  };

  // 1. 优先识别《...》内的标准作品名（跳过《AFF》等标签）
  const bookMatches = findBookMatches(title);

  if (bookMatches.length === 1) {
    const only = bookMatches[0]!;
    const latin = extractLatinKey(only.inner);
    const cjk = extractCjkFromBook(only.inner);
    push(latin);
    // 紧跟在《中文名》后面的括号英文别名，如《斗阵骑士》（Knightica）
    const tail = title.slice(only.endIndex);
    const adj = /^\s*[（(]([^)）]{2,40})[)）]/.exec(tail);
    if (adj) push(extractLatinKey(adj[1]!));
    push(cjk);
    if (keys.length) return keys;
  } else if (bookMatches.length > 1) {
    const latins = bookMatches.map((b) => extractLatinKey(b.inner)).filter(Boolean).sort();
    const cjks = bookMatches.map((b) => extractCjkFromBook(b.inner)).filter(Boolean).sort();
    if (latins.length === bookMatches.length) push(latins.join(" + "));
    if (cjks.length === bookMatches.length) push(cjks.join(" + "));
    if (keys.length) return keys;
  }

  // 2. 无有效《》：先去掉 URL / 短链 / #标签 再判断主体语言
  const englishCleaned = cleanEnglishForMerge(title);
  const stripped = title
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(BRACKET_TAG_RE, " ")
    .trim();
  const sample = stripped || title;
  const cjkCount = (sample.match(CJK_RE) ?? []).length;
  const latinCount = (sample.match(LATIN_RE) ?? []).length;

  if (cjkCount === 0 || cjkCount / Math.max(cjkCount + latinCount, 1) <= 0.15) {
    const latin = extractLatinKey(englishCleaned) || extractLatinKey(stripped) || extractLatinKey(title);
    push(latin);
    return keys;
  }

  // 3. 中文为主但没有《》：保留中文主体，避免只抽出 "coding plan" / "windows" 误伤不同厂商
  const cn = normalizeCnTitle(title, true) || normalizeCnTitle(title, false);
  if (cn && utf8ByteLength(cn) >= (/[a-z0-9]/i.test(cn) && !HAS_CJK_RE.test(cn) ? 4 : 6)) {
    push(cn);
  }
  return keys;
}

/** 单字符串指纹（写入 items.title_key）。 */
export function mergeKey(title: string): string {
  return extractMergeKeys(title)[0] ?? "";
}

const BANKCARD_ISSUER_PATTERNS: Array<[RegExp, string]> = [
  [/中[银銀]香港|\bbochk\b/i, "bochk"],
  [/招商[银銀]行|招行/, "cmb"],
  [/工商[银銀]行|工行/, "icbc"],
  [/[农農][业業][银銀]行|[农農]行/, "abc"],
  [/建[设設][银銀]行|建行/, "ccb"],
  [/中[国國][银銀]行|中行/, "boc"],
  [/交通[银銀]行|交行/, "bocom"],
  [/中信[银銀]行|中信/, "citic"],
  [/浦[发發][银銀]行|浦[发發]/, "spdb"],
  [/[广廣][发發][银銀]行|[广廣][发發]/, "cgb"],
  [/[兴興][业業][银銀]行|[兴興][业業]/, "cib"],
  [/平安[银銀]行|平安卡/, "pab"],
  [/[邮郵][储儲][银銀]行|[邮郵][储儲]/, "psbc"],
  [/民生[银銀]行|民生/, "cmbc"],
  [/光大[银銀]行|光大/, "ceb"],
  [/[云雲][闪閃]付|[银銀][联聯]|\bunionpay\b/i, "unionpay"],
  [/汇丰|滙豐|\bhsbc\b/i, "hsbc"],
  [/[恒恆]生|\bhang\s*seng\b/i, "hangseng"],
  [/渣打|\bstandard\s*chartered\b/i, "sc"],
  [/花旗|\bciti(?:bank)?\b/i, "citi"],
  [/[东東][亚亞][银銀]行|[东東][亚亞]卡/, "bea"],
  [/大新[银銀]行|大新卡/, "dsb"],
  [/美[国國][运運]通|\bamex\b|\bamerican\s*express\b/i, "amex"],
  [/摩根大通|\bchase\b/i, "chase"],
  [/\bcapital\s*one\b/i, "capone"],
  [/\bbilt\b/i, "bilt"],
  [/星展|\bdbs\b/i, "dbs"],
  [/[华華][侨僑][银銀]行|\bocbc\b/i, "ocbc"],
  [/大[华華][银銀]行|\buob\b/i, "uob"],
  [/\bpayme\b/i, "payme"],
  [/八[达達]通|\boctopus\b/i, "octopus"],
];

/** 同银行同自然月固定重复出现的活动（可直接按 银行+活动+月 合并，兼容简繁体）。 */
const BANKCARD_RECURRING_PATTERNS: Array<[RegExp, string]> = [
  [/微信立[减減]金|微信支付立[减減]/, "wx-lijianjin"],
  [/支付[宝寶]立[减減]金|支付[宝寶][红紅]包/, "alipay-lijianjin"],
  [/立[减減]金/, "lijianjin"],
  [/季度.*5%|5%\s*(?:cash\s*back|categories)/i, "quarterly-5pct"],
  [/[话話][费費]/, "topup"],
  [/[红紅]包/, "redpacket"],
];

export const DEFAULT_BANKCARD_TIMEZONE = "Asia/Shanghai";
const MONTH_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

function formatYearMonthInZone(ms: number, timeZone = DEFAULT_BANKCARD_TIMEZONE): string {
  const tz = timeZone && timeZone.trim() ? timeZone.trim() : DEFAULT_BANKCARD_TIMEZONE;
  let fmt = MONTH_FORMATTERS.get(tz);
  if (!fmt) {
    try {
      fmt = new Intl.DateTimeFormat("en-CA", { timeZone: tz, year: "numeric", month: "2-digit" });
    } catch {
      fmt = MONTH_FORMATTERS.get(DEFAULT_BANKCARD_TIMEZONE) ??
        new Intl.DateTimeFormat("en-CA", { timeZone: DEFAULT_BANKCARD_TIMEZONE, year: "numeric", month: "2-digit" });
    }
    if (MONTH_FORMATTERS.size < 32) MONTH_FORMATTERS.set(tz, fmt);
  }
  return fmt.format(new Date(ms)).slice(0, 7);
}

/**
 * 银行卡周期活动确定性合并键：`bc:<发卡行/卡组织>:<活动名>:<自然月YYYY-MM>`。
 * 放在规则去重层（而非 ai-dedup.ts），确保同一银行同一周期活动在同自然月内稳定折叠，
 * 跨月自动分开不误合并，且不同银行（如招行 vs 工行）互不碰撞；
 * 开卡礼/商户 Offer 因同月可能对应不同卡种或商户，保留原 title 合并键避免误合并。
 * 默认按 `Asia/Shanghai`（与仓库推送默认时区一致）切分自然月，避免 UTC 导致东八区每月 1 日 00:00–07:59 错落入上月。
 */
export function bankcardPeriodicMergeKey(
  title: string,
  publishedAt?: string | null,
  timeZone = DEFAULT_BANKCARD_TIMEZONE,
): string | null {
  if (!title) return null;
  const issuer = BANKCARD_ISSUER_PATTERNS.find(([re]) => re.test(title))?.[1];
  if (!issuer) return null;
  const activity = BANKCARD_RECURRING_PATTERNS.find(([re]) => re.test(title))?.[1];
  if (!activity) return null;
  let month = "";
  if (publishedAt) {
    const trimmed = publishedAt.trim();
    const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed) ? `${trimmed.replace(" ", "T")}Z` : trimmed;
    const ms = Date.parse(normalized);
    if (!Number.isNaN(ms)) month = formatYearMonthInZone(ms, timeZone);
  }
  if (!month) {
    const ym = /(20\d{2})\s*[-/.年]\s*(\d{1,2})/.exec(title);
    const mNum = ym ? Number(ym[2]) : NaN;
    month = ym && mNum >= 1 && mNum <= 12
      ? `${ym[1]}-${String(mNum).padStart(2, "0")}`
      : formatYearMonthInZone(Date.now(), timeZone);
  }
  return `bc:${issuer}:${activity}:${month}`;
}

/**
 * 从标题/正文里学习「英文名 + 中文名」双语对照。
 * 中文源常把英文名写在正文、标题只留中文名（如「原价47的Bread & Fred，中文名面包和年糕」），
 * 光看标题没有双语桥接，同一款福利的中英文报道就永远聚不到一起。
 */
const ALIAS_LATIN = "(?:[A-Za-z][A-Za-z0-9&'’\\-]*|&)";
const ALIAS_LATIN_NAME = `${ALIAS_LATIN}(?:\\s*${ALIAS_LATIN}){0,4}`;
const ALIAS_CN_KEY = "(?:中文名(?!字)|中文名称|官方译名|官方中文名|中文译名|中译名|译名|又名|中文叫)";
const ALIAS_EN_KEY = "(?:英文名(?!字)|英文名称|英文名字|外文名|原名)";
const ALIAS_LATIN_FIRST_RE = new RegExp(
  `(${ALIAS_LATIN_NAME})[\\s，,（(、:：》]*${ALIAS_CN_KEY}\\s*[:：]?\\s*([\\u4e00-\\u9fff·]{2,12}?)(?=[\\s，,。；;、！!？?)）》]|$)`,
  "g",
);
const ALIAS_CJK_FIRST_RE = new RegExp(
  `([\\u4e00-\\u9fff·]{2,12}?)[》》）)]?\\s*[，,（(、:：]\\s*${ALIAS_EN_KEY}\\s*[:：]?\\s*[（(]?(${ALIAS_LATIN_NAME})`,
  "g",
);

export function extractAliasPairs(text: string): Array<{ latin: string; cjk: string }> {
  const out: Array<{ latin: string; cjk: string }> = [];
  if (!text) return out;
  const push = (latin: string, cjk: string) => {
    const l = latin.replace(/\s+/g, " ").trim();
    const c = cjk.trim();
    if (!l || !c) return;
    if (out.some((p) => p.latin === l && p.cjk === c)) return;
    out.push({ latin: l, cjk: c });
  };
  for (const m of text.matchAll(ALIAS_LATIN_FIRST_RE)) push(m[1] ?? "", m[2] ?? "");
  for (const m of text.matchAll(ALIAS_CJK_FIRST_RE)) push(m[2] ?? "", m[1] ?? "");
  return out;
}

/** 用于无《》中文标题近重复比对的 token 集（ASCII 词 + 中文二元组）。 */
function fuzzyTokens(title: string): Set<string> | null {
  const norm = normalizeCnTitle(title, true);
  if (!norm || norm.length < 4) return null;
  const tokens = new Set<string>();
  for (const w of norm.match(/[a-z0-9]+/g) ?? []) {
    if (w.length >= 2) tokens.add(w);
  }
  const cjk = norm.replace(/[^a-z0-9\u4e00-\u9fff]/g, "").replace(/[a-z0-9]+/g, " ");
  for (const seg of cjk.split(" ")) {
    if (seg.length < 2) continue;
    for (let i = 0; i < seg.length - 1; i += 1) {
      tokens.add(seg.slice(i, i + 2));
    }
  }
  return tokens.size >= 4 ? tokens : null;
}

function jaccard(a: Set<string>, b: Set<string>): number {
  const [small, large] = a.size <= b.size ? [a, b] : [b, a];
  let hit = 0;
  for (const t of small) if (large.has(t)) hit += 1;
  if (hit === 0) return 0;
  return hit / (a.size + b.size - hit);
}

const TOPIC_SEGMENTER = new Intl.Segmenter("zh-CN", { granularity: "word" });

const TOPIC_STOP = new Set(
  (
    "的 了 和 与 或 在 是 有 我 你 他 她 它 这 那 我们 你们 他们 自己 一个 一些 什么 怎么 如何 为什么 为何 " +
    "可以 可能 应该 需要 支持 使用 开始 时候 之后 之前 现在 今天 昨天 明天 已经 还有 就是 不是 没有 " +
    "这个 那个 一下 以及 因为 所以 但是 如果 然后 而且 大家 目前 直接 一键 详情 地址 原文 报道 消息 " +
    "最新 更新 发布 上线 新增 免费 免费领 领取 分享 福利 白嫖 限时 限量 名额 先到先得 手慢无 速度 " +
    "建议 推荐 官方 活动 时间 问题 内容 东西 进行 通过 真的 非常 特别 完全 一直 还是 也是 都有 " +
    "首次 首款 正式 宣布 公布 说法 成色 产品 其他 其它 怎么办 哪些 多少 几何 为什么 为何 " +
    "公司 企业 市场 用户 行业 领域 全国 全球 国内 国际 我国 中国 最新消息 快讯 简讯 焦点 深度 " +
    "the and for with you your free new get now from this that are was were will can could should would " +
    "all any out one two three day days today more than about into over just like use using used how what " +
    "why when where which who not but its has have had been they them their our my his her she he we " +
    "news info post blog video live off deal deals sale offer offers coding plan"
  ).split(/\s+/),
);

const EXCLUSIVE_BRANDS = new Set([
  "阿里云", "腾讯云", "华为云", "天翼云", "火山引擎", "百度云", "金山云", "移动云", "联通云",
  "智谱", "kimi", "月之暗面", "openai", "anthropic", "deepseek", "google", "谷歌", "meta",
  "微软", "microsoft", "苹果", "apple", "华为", "小米", "oppo", "vivo", "荣耀", "比亚迪", "特斯拉", "tesla",
  "英伟达", "nvidia", "amd", "intel", "英特尔", "高通", "arm",
  "steam", "epic", "gog", "ubisoft", "育碧", "ea", "索尼", "sony", "任天堂", "nintendo",
  "netflix", "奈飞", "spotify", "adobe", "jetbrains",
  "b站", "爱奇艺", "优酷", "腾讯视频", "芒果tv", "网易云", "qq音乐",
  "京东", "淘宝", "天猫", "拼多多", "美团", "饿了么", "支付宝", "微信", "雷鸟",
  "中国银行", "招商银行", "建设银行", "工商银行", "农业银行", "交通银行", "中信银行",
  "浦发银行", "广发银行", "兴业银行", "平安银行", "邮储银行", "民生银行", "光大银行",
  "招行", "工行", "农行", "農行", "建行", "中行", "交行", "中信", "浦发", "浦發", "广发", "廣發",
  "兴业", "興業", "邮储", "郵儲", "光大", "平安卡", "中银", "中銀", "星展",
  "云闪付", "雲閃付", "银联", "銀聯", "unionpay", "汇丰", "滙豐", "hsbc", "恒生", "恆生", "渣打", "花旗", "citi",
  "中银香港", "中銀香港", "bochk", "amex", "american express", "chase", "capital one", "bilt", "dbs", "ocbc", "uob",
  "racknerd", "dmit", "搬瓦工", "bandwagon", "ovh", "hetzner", "netcup", "dedirock", "inmotion", "deluxhost",
  "cloudflare", "github", "gitlab", "aws", "azure", "oracle", "甲骨文",
]);

const GENERIC_ENTITIES = new Set([
  "ai", "api", "app", "apps", "pro", "max", "plus", "lite", "vip", "vps", "vds", "cdn", "dns", "ssl",
  "free", "windows", "android", "ios", "macos", "linux", "web", "cpu", "gpu", "ssd", "ram", "usb",
  "2024", "2025", "2026", "2027", "100", "200", "300", "500", "1000",
]);

type TopicProfile = {
  tokens: Set<string>;
  brands: Set<string>;
  specifics: Set<string>;
};

function extractTopicProfile(title: string): TopicProfile | null {
  const cleaned = normalizeDedupSynonyms(title)
    .replace(/https?:\/\/\S+/gi, " ")
    .replace(BRACKET_TAG_RE, " ")
    .replace(EMOJI_RE, " ");
  const tokens = new Set<string>();
  const brands = new Set<string>();
  const specifics = new Set<string>();

  // 1. 先抓取带连字符/版本号/型号的复合英文实体（如 CAR-T / CE-25A / Gemini-4 / GPT-5）
  for (const m of cleaned.matchAll(/\b[A-Za-z][A-Za-z0-9]*(?:[-_.][A-Za-z0-9]+)+\b/g)) {
    const tok = m[0]!.toLowerCase();
    if (tok.length < 3 || GENERIC_ENTITIES.has(tok) || TOPIC_STOP.has(tok)) continue;
    tokens.add(tok);
    specifics.add(tok);
    if (EXCLUSIVE_BRANDS.has(tok)) brands.add(tok);
  }

  // 1b. 先抓取中英混排短实体（如 B站 / Q币 / A股 / U盘 / 7天 / 1个月），防止分词器拆成单字丢弃
  for (const m of cleaned.matchAll(/[A-Za-z]{1,4}[\u4e00-\u9fff]{1,3}/g)) {
    const tok = m[0]!.toLowerCase();
    if (TOPIC_STOP.has(tok)) continue;
    tokens.add(tok);
    if (EXCLUSIVE_BRANDS.has(tok)) brands.add(tok);
    else specifics.add(tok);
  }

  // 2. 用内置分词器做中英文切词，并把相邻的非虚词单字（如「医」+「保」→「医保」）拼回双字词
  const CJK_SINGLE_STOP = new Set(["的", "了", "和", "与", "或", "在", "是", "有", "用", "进", "把", "被", "将", "让", "从", "对", "于", "向", "至", "个", "种", "款", "首", "元", "万", "亿", "年", "月", "日", "几", "办", "更", "新", "大", "小", "多", "少", "中", "国"]);
  let prevSingleCjk = "";
  for (const part of TOPIC_SEGMENTER.segment(cleaned)) {
    if (!part.isWordLike) {
      prevSingleCjk = "";
      continue;
    }
    const raw = part.segment.trim().toLowerCase();
    if (!raw || /^\d+$/.test(raw)) {
      prevSingleCjk = "";
      continue;
    }
    if (raw.length === 1 && HAS_CJK_RE.test(raw)) {
      if (!CJK_SINGLE_STOP.has(raw)) {
        if (prevSingleCjk) {
          const joined = prevSingleCjk + raw;
          if (!TOPIC_STOP.has(joined)) tokens.add(joined);
        }
        prevSingleCjk = raw;
      } else {
        prevSingleCjk = "";
      }
      continue;
    }
    prevSingleCjk = "";
    if (raw.length < 2 || TOPIC_STOP.has(raw)) continue;
    if (/^[a-z0-9]+$/.test(raw)) {
      if (raw.length < 3 && !/^[a-z]\d$/.test(raw)) continue;
      if (GENERIC_ENTITIES.has(raw)) continue;
      tokens.add(raw);
      if (EXCLUSIVE_BRANDS.has(raw)) brands.add(raw);
      else if (raw.length >= 3) specifics.add(raw);
    } else if (HAS_CJK_RE.test(raw)) {
      tokens.add(raw);
      if (EXCLUSIVE_BRANDS.has(raw)) brands.add(raw);
    }
  }

  // 3. 兜底匹配复合品牌名（如「阿里云」「中国银行」可能被分词切开，以及含空格的英文品牌如「capital one」）
  const lower = cleaned.toLowerCase();
  for (const b of EXCLUSIVE_BRANDS) {
    if (HAS_CJK_RE.test(b)) {
      if (lower.includes(b)) {
        brands.add(b);
        tokens.add(b);
      }
      continue;
    }
    if (b.includes(" ")) {
      let from = 0;
      while (from <= lower.length - b.length) {
        const idx = lower.indexOf(b, from);
        if (idx < 0) break;
        const before = idx > 0 ? lower[idx - 1]! : " ";
        const after = idx + b.length < lower.length ? lower[idx + b.length]! : " ";
        if (!/[a-z0-9]/.test(before) && !/[a-z0-9]/.test(after)) {
          brands.add(b);
          tokens.add(b);
          break;
        }
        from = idx + 1;
      }
    }
  }

  // 有明确品牌锚点（如「b站 + 大会员」）时允许 2 词轮廓，纯通用词仍要求 >= 3 词
  const minTokens = brands.size > 0 ? 2 : 3;
  return tokens.size >= minTokens ? { tokens, brands, specifics } : null;
}

function hasBrandConflict(a: Set<string>, b: Set<string>): boolean {
  if (!a.size || !b.size) return false;
  let shared = 0;
  for (const brand of a) {
    if (b.has(brand)) shared += 1;
  }
  if (shared === 0) return true;
  // 若任一方额外带了合作/联名/发卡商户品牌（如「雷鸟+B站」vs 纯「B站」，或「中国银行+B站」vs 纯「B站」），视为不同活动
  if (a.size !== b.size) return true;
  return shared !== a.size;
}

export type DedupeEntry = {
  title: string;
  urlKey?: string | null;
  canonicalId?: number | null;
  category?: string | null;
  kind?: string | null;
  publishedAt?: string | null;
};

/**
 * 跨源去重连通器：
 * 在 seed（历史已推/队列中）与 candidates（本轮候选）之间构建等价类，
 * 支持：
 * - 多指纹桥接（如 "Knightica" <-> "《斗阵骑士 Knightica》" <-> "《斗阵骑士》"）
 * - urlKey 相同
 * - 无《》中文标题高相似度（Jaccard >= 0.75）
 * - 同事件/话题实体聚类（如多篇不同措辞的 CAR-T 进医保报道，且受品牌冲突保护）
 */
/**
 * 双语别名表（中文名 -> 英文主键）：由 alias.ts 从 title_aliases 注入。
 * 本模块不碰 DB，靠这张表让纯文本聚类也能把「面包和年糕」和「bread fred」并成一簇。
 */
let titleAliasMap: ReadonlyMap<string, string> | null = null;

export function setTitleAliasMap(map: ReadonlyMap<string, string> | null): void {
  titleAliasMap = map && map.size ? map : null;
}

export class TitleDeduper<T extends DedupeEntry> {
  private parent: number[];
  private seenRoots = new Set<number>();
  private indexByItem = new Map<T, number>();

  constructor(
    candidates: readonly T[],
    seeds: readonly DedupeEntry[] = [],
    options?: { maxGapHours?: number; aliasMap?: ReadonlyMap<string, string> },
  ) {
    const aliases = options?.aliasMap ?? titleAliasMap;
    const allItems: DedupeEntry[] = [...seeds, ...candidates];
    const n = allItems.length;
    this.parent = Array.from({ length: n }, (_, i) => i);
    const maxGapMs = options?.maxGapHours ? options.maxGapHours * 3_600_000 : null;
    const withinWindow = (a: DedupeEntry, b: DedupeEntry, capMs: number | null) => {
      if (!capMs) return true;
      if (a.category === "game" || b.category === "game") return true;
      if (!a.publishedAt || !b.publishedAt) return true;
      const diff = Math.abs(Date.parse(a.publishedAt) - Date.parse(b.publishedAt));
      return !Number.isFinite(diff) || diff <= capMs;
    };

    const byKey = new Map<string, number[]>();
    const byPeriodicKey = new Map<string, number>();
    const byUrl = new Map<string, number>();
    const byCanonical = new Map<number, number>();
    const byToken = new Map<string, number[]>();
    const tokensList: (Set<string> | null)[] = new Array(n).fill(null);
    const byTopicTok = new Map<string, number[]>();
    const topicProfiles: (TopicProfile | null)[] = new Array(n).fill(null);

    for (let i = 0; i < n; i += 1) {
      const item = allItems[i]!;
      if (i >= seeds.length) {
        this.indexByItem.set(item as T, i);
      }

      if (item.urlKey) {
        const prev = byUrl.get(item.urlKey);
        if (prev !== undefined) this.union(prev, i);
        else byUrl.set(item.urlKey, i);
      }

      if (item.canonicalId != null && item.canonicalId > 0) {
        const prev = byCanonical.get(item.canonicalId);
        if (prev !== undefined) this.union(prev, i);
        else byCanonical.set(item.canonicalId, i);
      }

      // 银行卡周期活动：严格按 bc:<发卡行>:<活动>:<YYYY-MM> 合并（不跨月，且不受 48h 窗口截断）
      if (item.category === "bankcard") {
        const periodicKey = bankcardPeriodicMergeKey(item.title, item.publishedAt);
        if (periodicKey) {
          const prev = byPeriodicKey.get(periodicKey);
          if (prev !== undefined) this.union(prev, i);
          else byPeriodicKey.set(periodicKey, i);
          continue;
        }
      }

      for (const raw of extractMergeKeys(item.title)) {
        // 中文名经别名表折算到英文主键，中英两条报道才会落进同一个 byKey 桶
        const k = aliases?.get(raw) ?? raw;
        const list = byKey.get(k);
        if (list) {
          for (const prev of list) {
            if (withinWindow(allItems[prev]!, item, maxGapMs)) this.union(prev, i);
          }
          list.push(i);
        } else {
          byKey.set(k, [i]);
        }
      }

      // 仅对含中文且无有效《》的标题补充中文二元组近重复 + 同事件话题聚类检查
      if (HAS_CJK_RE.test(item.title) && !hasBookTitle(item.title)) {
        const skipTopic = item.category === "trade" || item.category === "carpool";
        const prof = extractTopicProfile(item.title);
        if (prof) topicProfiles[i] = prof;
        const toks = fuzzyTokens(item.title);
        if (toks) {
          tokensList[i] = toks;
          const peerHits = new Map<number, number>();
          for (const t of toks) {
            const list = byToken.get(t);
            if (list) {
              for (const j of list) peerHits.set(j, (peerHits.get(j) ?? 0) + 1);
              list.push(i);
            } else {
              byToken.set(t, [i]);
            }
          }
          for (const [j, shared] of peerHits) {
            if (shared < 3) continue;
            if (!withinWindow(allItems[j]!, item, maxGapMs)) continue;
            const other = tokensList[j];
            if (other && jaccard(toks, other) >= 0.75) {
              const otherProf = topicProfiles[j];
              if (prof && otherProf && hasBrandConflict(prof.brands, otherProf.brands)) continue;
              this.union(j, i);
            }
          }
        }

        // 二手转让/拼车车位属于独立个人挂单，不做泛话题聚合
        if (!skipTopic) {
          if (prof) {
            const peerShared = new Map<number, number>();
            for (const tok of prof.tokens) {
              const list = byTopicTok.get(tok);
              if (list) {
                for (const j of list) peerShared.set(j, (peerShared.get(j) ?? 0) + 1);
                if (list.length < 40) list.push(i);
              } else {
                byTopicTok.set(tok, [i]);
              }
            }
const topicCapMs = maxGapMs ? Math.min(maxGapMs, 72 * 3_600_000) : 72 * 3_600_000;
            // 只跟共享词最多的前 24 条比：全量两两比较在 500+ 条候选时会把单次请求拖到秒级。
            const peers = [...peerShared.entries()]
              .filter(([, shared]) => shared >= 2)
              .sort((a, b) => b[1] - a[1])
              .slice(0, 24);
            for (const [j, shared] of peers) {
              if (shared < 2) continue;
              const otherItem = allItems[j]!;
              if (otherItem.category === "trade" || otherItem.category === "carpool") continue;
              if (!withinWindow(otherItem, item, topicCapMs)) continue;
              const otherProf = topicProfiles[j];
              if (!otherProf) continue;
              if (hasBrandConflict(prof.brands, otherProf.brands)) continue;
              const minSize = Math.min(prof.tokens.size, otherProf.tokens.size);
              const overlap = shared / Math.max(minSize, 1);
              let sharedSpec = 0;
              for (const sp of prof.specifics) {
                if (otherProf.specifics.has(sp)) sharedSpec += 1;
              }
              const brandPairMatch =
                minSize === 2 && shared >= 2 && prof.brands.size > 0 && otherProf.brands.size > 0;
              if (
                brandPairMatch ||
                (overlap >= 0.5 && (sharedSpec >= 1 || shared >= 3)) ||
                (shared >= 3 && overlap >= 0.6)
              ) {
                this.union(j, i);
              }
            }
          }
        }
      }
    }

    for (let i = 0; i < seeds.length; i += 1) {
      this.seenRoots.add(this.find(i));
    }
  }

  private find(x: number): number {
    while (this.parent[x] !== x) {
      this.parent[x] = this.parent[this.parent[x]!]!;
      x = this.parent[x]!;
    }
    return x;
  }

  private union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }

  rootOf(item: T): number {
    const idx = this.indexByItem.get(item);
    return idx === undefined ? -1 : this.find(idx);
  }

  isDuplicate(item: T): boolean {
    const idx = this.indexByItem.get(item);
    if (idx === undefined) return false;
    return this.seenRoots.has(this.find(idx));
  }

  markSeen(item: T): void {
    const idx = this.indexByItem.get(item);
    if (idx === undefined) return;
    this.seenRoots.add(this.find(idx));
  }
}

export function dedupeByTitle<T extends DedupeEntry>(
  candidates: readonly T[],
  seeds: readonly DedupeEntry[] = [],
): T[] {
  const deduper = new TitleDeduper(candidates, seeds);
  const out: T[] = [];
  for (const item of candidates) {
    if (deduper.isDuplicate(item)) continue;
    deduper.markSeen(item);
    out.push(item);
  }
  return out;
}
