import { CATEGORY_KEYS, type Category } from "../../shared/taxonomy.ts";

/**
 * 排序专用同质兴趣簇（7 簇，与 27 个 CATEGORY_KEYS 构成严格真分区）。
 *
 * 为什么不直接复用 shared/taxonomy.ts 的 CATEGORY_GROUPS（5 大组）：
 * CATEGORY_GROUPS 是前端下拉与推送白名单的展示分组，其中 `freebie` 一组塞了 13/26 个细分类，
 * 把极客/云服务（ai/cloud/vps/domain）、娱乐（game/media）与生活羊毛/抽奖（goods/lottery/trade）
 * 混在同一个桶里。若按它聚合偏好或来源门控，会出现：
 *   1. 喜欢 AI/VPS 的用户被迫连带抬高抽奖与游戏；
 *   2. 踩/关闭综合源里的 game 或 lottery 帖，门控直接连坐同一来源的 AI/VPS 帖；
 *   3. `freebie` 占日报 60%–80% 流量，自稀释全局基准导致核心区区分度归零。
 *
 * 这里单独维护只服务排序与门控的 7 个同质兴趣簇，不动 UI 分组。
 */
export const RANK_CLUSTER_KEYS = [
  "infra_ai",
  "dev_tools",
  "gaming_media",
  "life_deals",
  "chance_trade",
  "learn_pan",
  "news_fin",
] as const;

export type RankClusterKey = (typeof RANK_CLUSTER_KEYS)[number];

export const RANK_CLUSTERS: readonly { key: RankClusterKey; categories: readonly Category[] }[] = [
  { key: "infra_ai", categories: ["ai", "cloud", "vps", "domain"] },
  { key: "dev_tools", categories: ["opensource", "dev", "software", "design", "security", "hardware"] },
  { key: "gaming_media", categories: ["game", "media"] },
  { key: "life_deals", categories: ["goods", "bankcard", "offline"] },
  { key: "chance_trade", categories: ["lottery", "trade", "carpool", "invite"] },
  { key: "learn_pan", categories: ["pan", "course", "edu"] },
  { key: "news_fin", categories: ["finance", "stock", "tech", "news", "other"] },
];

const CATEGORY_TO_CLUSTER = new Map<string, RankClusterKey>();
for (const cluster of RANK_CLUSTERS) {
  for (const category of cluster.categories) {
    CATEGORY_TO_CLUSTER.set(category, cluster.key);
  }
}

/**
 * 细分类 → 排序兴趣簇。
 * 已知 27 细分类映射到 7 个同质簇；未知或测试自定义分类按 `custom:<cat>` 独立成簇，
 * 避免与真实分类互相串扰。
 */
export function clusterOfCategory(category: string | null | undefined): string | null {
  if (!category) return null;
  return CATEGORY_TO_CLUSTER.get(category) ?? `custom:${category}`;
}

/** 自检：确认 27 个内置 CATEGORY_KEYS 全覆盖、无重复、无遗漏。 */
export function verifyRankClusterPartition(): { ok: boolean; missing: string[]; duplicates: string[] } {
  const seen = new Set<string>();
  const duplicates: string[] = [];
  for (const cluster of RANK_CLUSTERS) {
    for (const cat of cluster.categories) {
      if (seen.has(cat)) duplicates.push(cat);
      seen.add(cat);
    }
  }
  const missing = CATEGORY_KEYS.filter((cat) => !seen.has(cat));
  return { ok: missing.length === 0 && duplicates.length === 0, missing, duplicates };
}
