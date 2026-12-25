import { FRICTION_ORDER, isFrictionTag, normalizeFrictionTags, type FrictionTag } from "../../shared/taxonomy.ts";

/**
 * 领取门槛（friction）规则兜底与 AI 结论融合：
 * - 全站共享、零额外 Token，无 AI 部署与历史存量数据也能立即可见与过滤；
 * - 对「免绑卡 / 无需实名 / 不会自动续费」等显式否定表达做剥离与守卫，避免反向误标；
 * - 新闻（news）与行业资讯（info）不标领取门槛，防止报道中提及信用卡/学生等词造成误伤。
 */

const CARD_MODIFIER = "(?:海外|境外|国外|国际|国内|外币|双币|虚拟|实体|美区|港区|visa|mastercard|amex|\\s)*";
const NEG_CARD_RE = new RegExp(
  `(?:无需|无须|不用|不必|不需要|免|不需|未要求)\\s*(?:绑定?|验证|填写|提供|使用|输入|准备|持有|进行|任何|一张|1张|\\s)*${CARD_MODIFIER}(?:信用|银行|借记|外币|双币|虚拟|支付)?卡|\\bno\\s+(?:credit\\s+)?card(?:\\s+required|\\s+needed)?\\b|\\bwithout\\s+(?:a\\s+)?(?:credit\\s+)?card\\b|\\bcardless\\b`,
  "gi",
);
// 注意：无「绑」字时必须明确出现银行/信用/借记/外币/双币/支付卡，防止「需提供卡密」「需要月卡」「需打卡」误报
const POS_CARD_RE = new RegExp(
  `(?:需(?:要)?|须|必须|要求|强制)\\s*(?:绑定?|验证|提供|准备|持有|一张|1张|\\s)*${CARD_MODIFIER}(?:信用|银行|借记|外币|双币|支付)卡` +
    `|(?:需(?:要)?|须|必须|要求|强制)\\s*绑(?:定)?\\s*(?:一张|1张|\\s)*${CARD_MODIFIER}(?:虚拟)?卡` +
    `|绑(?:定)?\\s*(?:一张|1张|\\s)*${CARD_MODIFIER}(?:信用|银行|借记|外币|双币|虚拟|支付)卡` +
    `|绑卡(?:领取|验证|试用|开通|免费|可领|才能|才可|白嫖|送|得|领|即|返|立减|激活|奖励)|验卡|预授权扣费` +
    `|\\b(?:credit|debit|billing)\\s+card\\s+(?:is\\s+)?required\\b` +
    `|\\brequires?\\s+(?:a\\s+)?(?:credit|debit|billing)\\s+card\\b` +
    `|\\bcard\\s+required\\b`,
  "i",
);

const NEG_AUTO_RENEW_RE =
  /(?:不会|无需担心|没有|无|不)\s*(?:自动续费|自动扣费|自动扣款|自动转付费|到期自动扣)|(?:可|支持)?随时取消(?:自动)?续费|\bno\s+auto[\s-]?renew(?:al)?\b|\bdoes\s+not\s+auto[\s-]?renew\b/gi;
const POS_AUTO_RENEW_RE =
  /自动续费|自动扣费|自动扣款|自动转付费|到期自动(?:扣|续)|记得(?:及时)?取消(?:订阅|续费)|忘记取消会扣|\bauto[\s-]?renew(?:s|al|ing)?\b|\bautomatically\s+renew(?:s|ed)?\b|\bbilled\s+(?:monthly|annually|yearly|after\s+(?:the\s+)?trial)\b/i;

const NEG_REALNAME_RE =
  /(?:无需|无须|不用|不必|不需要|免|不需)\s*(?:进行|完成|做|填写|提交|提供|任何|\s)*(?:国内)?(?:实名(?:认证|核验|验证)?|身份(?:证)?(?:认证|验证|核验)?|人脸(?:识别)?|刷脸)|\bno\s+kyc\b/gi;
const POS_REALNAME_RE =
  /(?:需(?:要)?|须|必须|要求)?\s*(?:进行|完成|做|先)?\s*(?:国内)?实名认证|(?:需(?:要)?|须|必须|要求)\s*(?:进行|完成|做|先)?\s*(?:国内)?实名|实名(?:核验|才能|才可|领取)|身份证(?:认证|验证|核验)|人脸识别|扫脸认证|刷脸认证|活体检测|支付宝实名/i;

const NEG_EDU_RE =
  /(?:无需|无须|不用|不必|不需要|免|不限|非)\s*(?:学生(?:认证|身份)?|教育(?:邮箱|认证)|\.edu)/gi;
const POS_EDU_RE =
  /学生认证|学生专属|在校生专属|教育认证|教育优惠认证|学信网|sheerid|github\s+student|(?:需(?:要)?|凭|仅限|限).{0,6}(?:\.edu(?:\.cn)?|教育邮箱|学生证)|\bstudent\s+verif(?:ication|ied)\b|\bedu\s+email\s+required\b/i;

const NEG_SHIP_RE =
  /(?:无需|无须|不用|不必|不需要|免)\s*(?:邮寄|快递|填(?:写)?(?:收货)?地址|寄送|运费|邮费)/gi;
const POS_SHIP_RE =
  /需邮寄|填(?:写)?(?:收货|寄送|快递)地址|邮寄到家|邮费自理|运费自理|自付邮费|自付运费|付邮费|付运费|顺丰到付|快递到付|邮费\s*\d+\s*元|\bphysical\s+shipping\b|\bshipping\s+address\s+required\b/i;

const NEG_INVITE_RE =
  /(?:无需|无须|不用|不必|不需要|免|无|不)\s*(?:拉新|拉人|邀请(?:好友|新人)?|助力|转发|裂变)|\bno\s+referral(?:\s+required)?\b/gi;
const POS_INVITE_RE =
  /需拉新|拉新(?:奖励|活动|领|才能|才可|专属)|邀请(?:好友|新人|\s*\d+\s*(?:人|位|名|个))|拉人头|助力(?:领取|解锁|免费|瓜分)|分享助力|好友助力|裂变|邀新(?:奖励|领)|砍一刀|\breferral\s+required\b|\binvite\s+(?:friends|\d+\s+friends)\b/i;

const RULE_CHECKERS: Record<FrictionTag, (text: string, category?: string | null) => boolean> = {
  card_required: (text, category) => {
    const cleaned = text.replace(NEG_CARD_RE, " ");
    // 银行卡/支付羊毛本身讨论办卡/立减金，只认显式「需绑卡 / credit card required」而不把普通信用卡优惠误判为领福利门槛
    if (category === "bankcard") {
      return /需绑卡|\bcredit\s+card\s+required\b/i.test(cleaned);
    }
    return POS_CARD_RE.test(cleaned);
  },
  auto_renew: (text) => POS_AUTO_RENEW_RE.test(text.replace(NEG_AUTO_RENEW_RE, " ")),
  realname_cn: (text) => POS_REALNAME_RE.test(text.replace(NEG_REALNAME_RE, " ")),
  edu_required: (text) => POS_EDU_RE.test(text.replace(NEG_EDU_RE, " ")),
  physical_ship: (text) => POS_SHIP_RE.test(text.replace(NEG_SHIP_RE, " ")),
  invite_only: (text) => POS_INVITE_RE.test(text.replace(NEG_INVITE_RE, " ")),
};

const EXPLICIT_NEG_CHECKERS: Record<FrictionTag, RegExp> = {
  card_required: new RegExp(NEG_CARD_RE.source, "i"),
  auto_renew: new RegExp(NEG_AUTO_RENEW_RE.source, "i"),
  realname_cn: new RegExp(NEG_REALNAME_RE.source, "i"),
  edu_required: new RegExp(NEG_EDU_RE.source, "i"),
  physical_ship: new RegExp(NEG_SHIP_RE.source, "i"),
  invite_only: new RegExp(NEG_INVITE_RE.source, "i"),
};

/** 新闻与行业资讯不带「领取门槛」语义。 */
function isNonClaimKind(kind: string | null | undefined): boolean {
  return kind === "news" || kind === "info";
}

/** 零 Token 规则提取领取门槛标签。 */
export function guessFriction(
  title: string,
  summary = "",
  opts?: { category?: string | null; kind?: string | null },
): FrictionTag[] {
  if (isNonClaimKind(opts?.kind)) return [];
  const text = summary ? `${title} ${summary}` : title;
  if (!text.trim()) return [];
  const hits: FrictionTag[] = [];
  for (const tag of FRICTION_ORDER) {
    if (RULE_CHECKERS[tag](text, opts?.category)) hits.push(tag);
  }
  return hits;
}

function extractAiFrictionRaw(ai: unknown): unknown {
  if (!ai) return null;
  if (typeof ai === "string") {
    if (!ai.includes("friction")) return null;
    try {
      const parsed = JSON.parse(ai) as { friction?: unknown };
      return parsed?.friction ?? null;
    } catch {
      return null;
    }
  }
  if (typeof ai === "object" && !Array.isArray(ai)) {
    return (ai as { friction?: unknown }).friction ?? null;
  }
  return null;
}

/**
 * 融合 AI 一审给出的 `ai.friction` 与规则兜底：
 * - 若标题/摘要显式声明了「免绑卡 / 无需实名」等否定短语，则剔除对应的误报标签；
 * - `news` / `info` 一律返回空数组；
 * - 按 `FRICTION_ORDER` 稳定排序返回。
 */
export function resolveItemFriction(input: {
  ai?: unknown;
  title: string;
  summary?: string | null;
  kind?: string | null;
  category?: string | null;
}): FrictionTag[] {
  if (isNonClaimKind(input.kind)) return [];
  const text = input.summary ? `${input.title} ${input.summary}` : input.title;
  const aiTags = normalizeFrictionTags(extractAiFrictionRaw(input.ai));
  const ruleTags = guessFriction(input.title, input.summary ?? "", {
    category: input.category,
    kind: input.kind,
  });
  if (!aiTags.length) return ruleTags;
  const merged = new Set<FrictionTag>(ruleTags);
  for (const tag of aiTags) {
    // 原文明确写着「免绑卡 / 无需实名」时，挡住模型幻觉误标
    if (EXPLICIT_NEG_CHECKERS[tag].test(text) && !RULE_CHECKERS[tag](text, input.category)) continue;
    merged.add(tag);
  }
  return FRICTION_ORDER.filter((tag) => merged.has(tag));
}

/** 供 SQLite 列表投影函数 `friction_csv` 调用：基于全量 `summary` 与 `ai` 返回逗号分隔门槛列表。 */
export function resolveItemFrictionCsv(input: {
  ai?: string | null;
  title: string;
  summary?: string | null;
  kind?: string | null;
  category?: string | null;
}): string {
  const tags = resolveItemFriction(input);
  return tags.length ? tags.join(",") : "";
}

let cachedTargetsCsv = "";
let cachedTargets: FrictionTag[] = [];

function parseTargetsCsv(csv: string): FrictionTag[] {
  if (csv === cachedTargetsCsv) return cachedTargets;
  cachedTargetsCsv = csv;
  cachedTargets = csv
    .split(",")
    .map((s) => s.trim())
    .filter(isFrictionTag);
  return cachedTargets;
}

/**
 * 供 SQLite 自定义函数 `has_any_friction` 使用：只检查目标排除集合，尽量少跑正则。
 */
export function hasAnyFriction(input: {
  ai?: string | null;
  title: string;
  summary?: string | null;
  kind?: string | null;
  category?: string | null;
  targetsCsv: string;
}): boolean {
  if (isNonClaimKind(input.kind)) return false;
  const targets = parseTargetsCsv(input.targetsCsv);
  if (!targets.length) return false;
  const text = input.summary ? `${input.title} ${input.summary}` : input.title;
  const aiRaw = extractAiFrictionRaw(input.ai);
  const aiTags = aiRaw ? normalizeFrictionTags(aiRaw) : null;
  for (const tag of targets) {
    if (RULE_CHECKERS[tag](text, input.category)) return true;
    if (aiTags && aiTags.includes(tag) && !EXPLICIT_NEG_CHECKERS[tag].test(text)) return true;
  }
  return false;
}
