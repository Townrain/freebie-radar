/**
 * 分类 / 内容形态 / 获取方式的唯一定义源。
 *
 * 以前同一份分类清单分散在 5 处（enrich 规则、推送白名单校验、AI 提示词、
 * 前端 label 表、数据源运维下拉），任一处加分类都要手工同步，漏一处就会出现
 * 「主页有这个小类，推送给不出 / 数据源兜底分类选不到」的错位。
 * 现在服务端与前端都从这里 import，加分类只改这一个文件。
 *
 * 频道（主页顶部可配置的大类）不在本文件，见 `shared/channels.ts`。
 */

/* ------------------------------------------------------------------ *
 * 分类（小类）
 * ------------------------------------------------------------------ */

export const CATEGORY_KEYS = [
  "ai",
  "cloud",
  "vps",
  "domain",
  "opensource",
  "software",
  "dev",
  "design",
  "security",
  "hardware",
  "media",
  "game",
  "carpool",
  "trade",
  "finance",
  "stock",
  "tech",
  "news",
  "goods",
  "bankcard",
  "lottery",
  "offline",
  "invite",
  "edu",
  "pan",
  "course",
  "other",
] as const;

export type Category = (typeof CATEGORY_KEYS)[number];

const CATEGORY_LABEL_BY_KEY = {
  ai: "AI 额度",
  cloud: "云服务",
  vps: "VPS/主机",
  domain: "域名/建站",
  opensource: "开源软件",
  software: "软件授权",
  dev: "开发/工程",
  design: "设计/素材",
  security: "安全/网络",
  hardware: "硬件/数码",
  media: "影音会员",
  game: "游戏",
  carpool: "拼车/合租",
  trade: "二手/交易",
  finance: "经济/商业",
  stock: "股票/市场",
  tech: "科技动态",
  news: "综合资讯",
  goods: "实物/优惠",
  bankcard: "银行卡/支付",
  lottery: "抽奖/抽选",
  offline: "实物福利",
  invite: "邀请码",
  edu: "教育/考试",
  pan: "网盘资源",
  course: "网课/教程",
  other: "其它",
} satisfies Record<Category, string>;

/** 对外用宽松索引类型，调用方拿到的可能是任意 string（来自数据库/AI）。 */
export const CATEGORY_LABEL: Record<string, string> = CATEGORY_LABEL_BY_KEY;

/** 一句话说清这个分类收什么，供下拉/悬浮说明使用。 */
export const CATEGORY_DESC: Record<Category, string> = {
  ai: "大模型额度 / Token / 算力 / API 试用",
  cloud: "云主机外的云服务：对象存储 / CDN / 数据库 / 代理流量",
  vps: "独立服务器 / VPS 小鸡 / 现车 / 家宽",
  domain: "域名 / SSL / DNS / 虚拟主机 / 建站",
  opensource: "GitHub、GitLab 仓库与可自托管项目",
  software: "正版授权 / 激活码 / 限免与买断软件",
  dev: "开发框架 / CLI / SDK / 插件 / 部署教程",
  design: "字体 / 图标 / UI 模板 / 素材 / 预设",
  security: "漏洞 / VPN / 隐私与安全工具",
  hardware: "硬件 / 路由器 / NAS / 数码外设",
  media: "影音会员 / 剧集 / 音乐 / 动漫",
  game: "喜加一 / 史低 / 游戏本体与礼包",
  carpool: "合规拼车 / 合租 / 家庭组车位",
  trade: "明盘出鸡 / 账号与设备转让",
  finance: "宏观经济 / 财报 / 融资并购 / 货币",
  stock: "A股 / 港股 / 美股 / ETF / IPO",
  tech: "科技前沿 / 芯片 / 互联网 / 航天新能源",
  news: "综合快讯与其它资讯",
  goods: "生活羊毛 / 优惠券 / 话费红包 / 实物",
  bankcard: "银行立减金 / 信用卡开卡礼与返现 / 银行开户奖励 / 航司酒店里程积分 / 云闪付支付羊毛",
  lottery: "免费参与但结果不确定的抽奖 / Sweepstakes / 抽选活动（不计入确定福利）",
  offline: "实物福利：线下到店领取（门店/快闪/展会）或线上免费领实物与生活福利（食品/日用品/书/话费/红包/会员）；纯资讯、抽检通报、租房组队不算",
  invite: "邀请码 / 开放注册 / 内测资格",
  edu: "题库 / 真题 / 教材 / 电子书 / 备考",
  pan: "夸克 / 阿里云盘 / 百度网盘等分享与转存",
  course: "公开课 / 训练营 / 视频课程 / 课件讲义",
  other: "兜底分类",
};

/** 大类分组：前端下拉与推送白名单用同一套分组，和主页频道口径一致。 */
export type CategoryGroupKey = "freebie" | "tech" | "content" | "news" | "other";

export const CATEGORY_GROUPS: { key: CategoryGroupKey; label: string; categories: Category[] }[] = [
  {
    key: "freebie",
    label: "福利与交易",
    categories: ["ai", "cloud", "vps", "domain", "software", "media", "game", "carpool", "trade", "goods", "bankcard", "lottery", "offline", "invite"],
  },
  {
    key: "tech",
    label: "技术与工具",
    categories: ["opensource", "dev", "design", "security", "hardware"],
  },
  {
    key: "content",
    label: "内容与学习",
    categories: ["pan", "course", "edu"],
  },
  {
    key: "news",
    label: "新闻与资讯",
    categories: ["finance", "stock", "tech", "news"],
  },
  {
    key: "other",
    label: "其它",
    categories: ["other"],
  },
];

export const CATEGORY_SET: ReadonlySet<string> = new Set<string>(CATEGORY_KEYS);

export function isCategory(value: unknown): value is Category {
  return typeof value === "string" && CATEGORY_SET.has(value);
}

export function categoryLabel(category: string | null | undefined): string {
  const key = (category ?? "other") as Category;
  return CATEGORY_LABEL[key] ?? category ?? "其它";
}

/** 新闻/资讯场景下的栏目名（避免科技新闻显示成「AI 额度」）。 */
export const NEWS_CATEGORY_LABEL: Record<string, string> = {
  finance: "经济/商业",
  stock: "股票/市场",
  tech: "科技前沿",
  ai: "AI 前沿",
  dev: "开发工程",
  opensource: "开源生态",
  security: "安全/漏洞",
  cloud: "云与架构",
  vps: "主机/网络",
  hardware: "硬件数码",
  software: "软件/应用",
  game: "游戏动态",
  design: "设计体验",
  edu: "教育/考试",
  pan: "网盘资源",
  course: "网课/教程",
  news: "综合资讯",
  bankcard: "银行卡/支付",
  other: "其它资讯",
};


export function categoryLabelForKind(
  category: string | null | undefined,
  kind: string | null | undefined,
): string {
  const key = category || "other";
  if (kind === "news" || kind === "info") {
    return NEWS_CATEGORY_LABEL[key] ?? categoryLabel(key);
  }
  return categoryLabel(key);
}

/* ------------------------------------------------------------------ *
 * 内容形态（kind）
 * ------------------------------------------------------------------ */

export const CONTENT_KIND_KEYS = ["freebie", "deal", "opensource", "news", "info", "noise"] as const;

export type ContentKind = (typeof CONTENT_KIND_KEYS)[number];

const KIND_LABEL_BY_KEY = {
  freebie: "白嫖福利",
  deal: "特价好价",
  opensource: "开源项目",
  news: "重要新闻",
  info: "行业资讯",
  noise: "噪音水帖",
} satisfies Record<ContentKind, string>;

export const KIND_LABEL: Record<string, string> = KIND_LABEL_BY_KEY;

/** 可被分配/筛选的形态（noise 是拦截结果，不作为筛选项）。 */
export const KIND_ORDER = ["freebie", "deal", "opensource", "news", "info"] as const;

export const KIND_SET: ReadonlySet<string> = new Set<string>(CONTENT_KIND_KEYS);

export function isContentKind(v: unknown): v is ContentKind {
  return typeof v === "string" && KIND_SET.has(v);
}

/* ------------------------------------------------------------------ *
 * 获取方式（obtain）
 * ------------------------------------------------------------------ */

export const OBTAIN_KEYS = ["free", "conditional", "lottery", "trial", "promo", "paid"] as const;

export type ObtainMode = (typeof OBTAIN_KEYS)[number];

const OBTAIN_LABEL_BY_KEY = {
  free: "直接白嫖",
  conditional: "有条件",
  lottery: "抽奖",
  trial: "试用/限时",
  promo: "推广/广告",
  paid: "需付费",
} satisfies Record<ObtainMode, string>;

export const OBTAIN_LABEL: Record<string, string> = OBTAIN_LABEL_BY_KEY;

const OBTAIN_HINT_BY_KEY = {
  free: "点开就能领，不需要发帖、邀请、抽签",
  conditional: "要回帖、盖楼、转发、关注、邀请或实名绑卡才能拿",
  lottery: "抽名额/开奖，不一定轮到你",
  trial: "免费试用 N 天或首月免费，到期要付费",
  promo: "本质是商家推广自家付费服务，福利是引流钩子",
  paid: "要实付钱才拿得到",
} satisfies Record<ObtainMode, string>;

export const OBTAIN_HINT: Record<string, string> = OBTAIN_HINT_BY_KEY;

export const OBTAIN_ORDER = ["free", "conditional", "lottery", "trial", "promo", "paid"] as const;

export const OBTAIN_SET: ReadonlySet<string> = new Set<string>(OBTAIN_KEYS);

export function isObtainMode(v: unknown): v is ObtainMode {
  return typeof v === "string" && OBTAIN_SET.has(v);
}

/* ------------------------------------------------------------------ *
 * 领取门槛（friction）
 * ------------------------------------------------------------------ */

export const FRICTION_KEYS = [
  "card_required",
  "auto_renew",
  "realname_cn",
  "edu_required",
  "physical_ship",
  "invite_only",
] as const;

export type FrictionTag = (typeof FRICTION_KEYS)[number];

const FRICTION_LABEL_BY_KEY = {
  card_required: "需绑卡",
  auto_renew: "自动续费",
  realname_cn: "需实名",
  edu_required: "学生认证",
  physical_ship: "需邮寄",
  invite_only: "需拉新",
} satisfies Record<FrictionTag, string>;

export const FRICTION_LABEL: Record<string, string> = FRICTION_LABEL_BY_KEY;

const FRICTION_HINT_BY_KEY = {
  card_required: "需要绑定信用卡 / 借记卡或验证支付方式",
  auto_renew: "试用或首期后会自动续费扣款，需手动取消",
  realname_cn: "需要国内实名认证、身份证或刷脸验证",
  edu_required: "需要学生身份、学信网或 .edu 教育邮箱认证",
  physical_ship: "需要填写收货地址寄送实物或自理邮费",
  invite_only: "需要邀请好友、拉新助力或裂变解锁",
} satisfies Record<FrictionTag, string>;

export const FRICTION_HINT: Record<string, string> = FRICTION_HINT_BY_KEY;

export const FRICTION_ORDER = FRICTION_KEYS;

export const FRICTION_SET: ReadonlySet<string> = new Set<string>(FRICTION_KEYS);

export function isFrictionTag(v: unknown): v is FrictionTag {
  return typeof v === "string" && FRICTION_SET.has(v);
}

/** 过滤并去重领取门槛标签，按固定展示顺序返回。 */
export function normalizeFrictionTags(raw: unknown): FrictionTag[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<FrictionTag>();
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const key = item.trim();
    if (isFrictionTag(key)) seen.add(key);
  }
  if (!seen.size) return [];
  return FRICTION_ORDER.filter((k) => seen.has(k));
}

/* ------------------------------------------------------------------ *
 * 下拉选项（数据源运维 / 推送规则共用）
 * ------------------------------------------------------------------ */

/** 按大类分组的分类选项，供 <optgroup> 或多列面板渲染。 */
export function categoryOptionGroups(): { label: string; options: { value: Category; label: string; desc: string }[] }[] {
  return CATEGORY_GROUPS.map((g) => ({
    label: g.label,
    options: g.categories.map((key) => ({ value: key, label: CATEGORY_LABEL_BY_KEY[key], desc: CATEGORY_DESC[key] })),
  }));
}
