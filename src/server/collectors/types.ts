import type { HttpClient } from "../http.ts";

export type RawItem = {
  externalId: string;
  url: string;
  title: string;
  summary?: string | null;
  author?: string | null;
  publishedAt?: string | null;
  expiresAt?: string | null;
  tags?: string[];
  /** 来源自带的结构化分类提示（例如 GitHub 清单的分节名） */
  categoryHint?: string | null;
  /** Per-feed content-kind fallback; cannot bypass source-level fixed classification. */
  kindHint?: string | null;
  /** 正文全文（可选，用于抽取兑换码与留档，避免原帖被删后信息丢失） */
  content?: string | null;
  /** 封面/缩略图 URL（可选，仅限合法 http(s) 地址） */
  imageUrl?: string | null;
  /**
   * 采集器自带的结构化原价（人民币）。
   * CheapShark 的 normalPrice / GOG 的 baseMoney / Epic 的 totalPrice.originalPrice 都是接口一手数据，
   * 比从标题文案里正则捞的「原价 $X」可信，直接传给价格层算折扣率。
   */
  originalPrice?: number | null;
  /**
   * 采集器明确知道「本次是限时免费」时为 true。
   * GOG 的 discount=100、Epic 的 discountPercentage===0 属于这一档：
   * 标题里往往没有「免费」二字，只靠正则会把这类真羊毛漏成「价格未知」。
   */
  freeFromSource?: boolean;
  raw?: unknown;
};

export type SourceSeed = {
  id: string;
  name: string;
  kind: string;
  enabled?: boolean;
  /** 采集间隔（秒）。越小越及时；送码类源建议 60-120 秒 */
  intervalSec?: number;
  config?: Record<string, unknown>;
};

export type CollectContext = {
  sourceId: string;
  config: Record<string, unknown>;
  cursor: string | null;
  maxItems: number;
  http: HttpClient;
  log: (message: string) => void;
};

export type CollectResult = {
  items: RawItem[];
  /** 下一次采集的起点（翻页 token / 最后一条 id） */
  cursor?: string | null;
  /** 部分成功时写明降级原因，例如某板块 403 */
  degraded?: string | null;
};

export type Collector = {
  kind: string;
  label: string;
  defaults?: { config?: Record<string, unknown>; enabled?: boolean };
  collect(ctx: CollectContext): Promise<CollectResult>;
};
