import { pickStr, safeUrl, type ExternalHit, type ExternalProvider } from "./types.ts";

type SgalResult = { name?: unknown; tags?: unknown; items?: unknown };

/**
 * SearchGal（github.com/Moe-Sakura/SearchGal）的 POST /gal 返回 SSE：
 * 每行一条 JSON，`{progress,result:{name,tags,items}}` 是某个站点的结果，`{done:true}` 收尾。
 *
 * 这里不做真正的流式消费：http 层拿完整 body 后逐行解析，坏行直接跳过 ——
 * 上游 26 个站聚合，超时被切断时最后一行必然是残缺的，容错比精细更重要。
 *
 * 实测（2026-11）：作者公开的三个边缘入口里只有 netlify 还活着，
 * cf 被 Cloudflare 人机挑战挡在门外、vercel 欠费停用。所以 baseUrl 默认指向 netlify，
 * 并允许配 fallbacks 依次重试 —— 单一公共服务随时会挂，这是设计前提而不是意外。
 */
const DEFAULT_CANDIDATES = [
  "https://netlify.api.searchgal.top",
  "https://cf.api.searchgal.top",
  "https://vercel.api.searchgal.top",
];

/**
 * SearchGal 的「无结果」并不可靠：个别站点找不到时会回整站目录（而不是空数组）。
 * 实测 2026-12：搜 deepseek 时真红小站回了 200 条与关键词毫无关系的 galgame；
 * 搜一段乱码同样回 200 条。照单全收的话，「搜 deepseek」就变成了「看 galgame 网盘列表」。
 * 所以每条结果必须真的在标题里含查询词，才被当作命中。
 */
const LATIN_TO_CJK = /([\p{Script=Latin}\p{N}])(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu;
const CJK_TO_LATIN = /([\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])(?=[\p{Script=Latin}\p{N}])/gu;

function foldForMatch(text: string): string {
  return text
    .normalize("NFKC")
    .toLowerCase()
    .replace(LATIN_TO_CJK, "$1 ")
    .replace(CJK_TO_LATIN, "$1 ");
}

/** 关键词切词：NFKC + 小写，并在拉丁字母与中日韩文字的交界处切开。C++ / C# 保留符号，不能降级成 "c"。 */
export function queryTerms(query: string): string[] {
  return [...new Set(foldForMatch(query).match(/[\p{L}\p{N}]+(?:\+\+|#)?/gu) ?? [])];
}

/** 短拉丁词（≤3 字符）按整词匹配：AI 命中 "AI 汉化"，不命中 "Detail"、"HENTAI"。 */
function hasLatinWord(tokens: string[], term: string): boolean {
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === term) return true;
    if (!/^[a-z0-9]+$/.test(tokens[i]!)) continue;
    // 允许跨标点/空格的同一个词：deep-seek → deep seek → deepseek；A.I. → a i → ai。
    let joined = tokens[i]!;
    for (let j = i + 1; j < tokens.length && joined.length < term.length; j += 1) {
      if (!/^[a-z0-9]+$/.test(tokens[j]!)) break;
      joined += tokens[j]!;
      if (joined === term) return true;
    }
  }
  return false;
}

/**
 * 标题里必须出现全部查询词（词序不限）才算相关；如 deepseek-r1 同时匹配 “DeepSeek R1 补丁”和“DeepSeek-R1”。
 * 短拉丁词（≤3 字符）只按整词匹配：AI/DL/v2/R18 不能命中 Detail/DLsite/v2ex/R180；
 * 长词仍用子串，避免误伤 DeepSeekR1翻译补丁、ガンシスターdeepseek 这类连写标题。
 * 中日韩词允许标点差异（千恋万花 → 千恋＊万花）；符号词 C++ 只按含 "c++" 的标题匹配。
 */
export function titleMatchesQuery(title: string, terms: string[]): boolean {
  if (!terms.length) return false;
  const hay = foldForMatch(title);
  const tokens = hay.split(/[^\p{L}\p{N}]+/u).filter(Boolean);
  return terms.every((term) => {
    if (/^[a-z0-9]+$/.test(term)) {
      if (term.length <= 3) return hasLatinWord(tokens, term);
      return hay.includes(term) || hay.replace(/[^\p{L}\p{N}]+/gu, "").includes(term);
    }
    if (/^[\p{L}\p{N}]+$/u.test(term)) {
      return hay.includes(term) || hay.replace(/[^\p{L}\p{N}]+/gu, "").includes(term);
    }
    // 带符号的词（C++ / C#）：标点和加号原样保留，仅容忍空白差异。
    return hay.includes(term) || hay.replace(/\s+/g, "").includes(term);
  });
}

/** 一个候选入口跑一次；没解析到任何 SSE 帧就当成入口失效（CF 挑战页也是 200 + HTML）。 */
async function tryBase(ctx: Parameters<ExternalProvider["search"]>[0], baseUrl: string, perSite: number): Promise<ExternalHit[]> {
  const terms = queryTerms(ctx.query);
  // 纯标点/表情的查询词切完为空：没有可判相关的词，直接当无结果；必须赶在 HTTP 请求之前，别空耗上游。
  if (!terms.length) return [];
  const res = await ctx.http.raw(`${baseUrl}/gal`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      accept: "text/event-stream, application/json",
    },
    body: `game=${encodeURIComponent(ctx.query)}`,
    timeoutMs: ctx.timeoutMs,
  });
  if (res.status >= 400) throw new Error(`HTTP ${res.status}`);

  const out: ExternalHit[] = [];
  const seen = new Set<string>();
  let sawFrame = false;
  for (const rawLine of res.body.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("{")) continue;
    let frame: { result?: SgalResult; done?: boolean };
    try {
      frame = JSON.parse(line) as { result?: SgalResult; done?: boolean };
    } catch {
      continue; // 截断行
    }
    sawFrame = true;
    const result = frame.result;
    if (!result || !Array.isArray(result.items)) continue;
    const site = pickStr(result.name, 60) || "未知站";
    const tags = Array.isArray(result.tags)
      ? result.tags.map((t) => pickStr(t, 24)).filter(Boolean).slice(0, 6)
      : [];
    let taken = 0;
    for (const raw of result.items) {
      if (taken >= perSite || out.length >= ctx.limit) break;
      const item = raw as { name?: unknown; url?: unknown };
      const url = safeUrl(item.url);
      const rawTitle = typeof item.name === "string" ? item.name : typeof item.name === "number" ? String(item.name) : "";
      if (!url || !rawTitle.trim()) continue;
      // 用完整标题验相关度再截断：查询词出现在 200 字之后时不能被误滤；再占 perSite 名额。
      if (!titleMatchesQuery(rawTitle, terms)) continue;
      const title = pickStr(rawTitle, 200);
      const titleKey = title.toLowerCase();
      if (seen.has(url) || seen.has(titleKey)) continue;
      seen.add(url);
      seen.add(titleKey);
      taken += 1;
      out.push({
        title,
        url,
        summary: site,
        tags,
        provider: "searchgal",
        providerLabel: "SearchGal",
      });
    }
    if (out.length >= ctx.limit) break;
  }
  if (!sawFrame) throw new Error("不是 SearchGal 的 SSE 响应（入口可能被质询或已下线）");
  return out;
}

export const searchgalProvider: ExternalProvider = {
  id: "searchgal",
  label: "SearchGal · Galgame",
  defaults: {
    enabled: true,
    // 26 个站聚合实测约 12s，留一倍余量
    timeoutMs: 25_000,
    config: { baseUrl: DEFAULT_CANDIDATES[0], perSite: 8 },
  },
  async search(ctx) {
    const perSite = Math.min(Math.max(Number(ctx.config.perSite ?? 8) || 8, 1), 30);
    const configured = pickStr(ctx.config.baseUrl).replace(/\/+$/, "");
    const extra = Array.isArray(ctx.config.fallbacks)
      ? (ctx.config.fallbacks as unknown[]).map((v) => pickStr(v).replace(/\/+$/, "")).filter(Boolean)
      : [];
    const bases = [...new Set([configured, ...extra, ...DEFAULT_CANDIDATES].filter(Boolean))];

    let lastError: Error | null = null;
    for (const base of bases) {
      try {
        return await tryBase(ctx, base, perSite);
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError ?? new Error("SearchGal 无可用入口");
  },
};
