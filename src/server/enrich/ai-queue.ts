import { getAiSettings, reviewItems, type AiVerdict } from "./ai-settings.ts";
import { normalizeAiTags } from "./ai-settings.ts";
import { dedupeKeptItemsWithAi } from "./ai-dedup.ts";
import { demoteEditorialGoods, demoteOfflineCategory, enforceFreebieEvidence, FREEBIE_ONLY_SOURCES, isCategory, resolveKind, type ContentKind } from "./index.ts";
import { calibrateScoreByObtain, resolveDbMergeKey } from "./alias.ts";
import type { RawItem } from "../collectors/types.ts";
import { get, run } from "../db.ts";
import { invalidateAiStatsCache } from "../ai-admin.ts";
import { finishAiJob, recordAiBatch, startAiJob } from "./ai-telemetry.ts";
import { getSourceHints, applyManualClassification } from "../source-settings.ts";
import { categoryForSource } from "../../shared/source-classification.ts";
import { isSharedResource } from "./evidence.ts";
import { readEvidence, shouldQueueForReview } from "./classify.ts";
import { extractPrice } from "./pricing.ts";

const VALID_OBTAIN = new Set(["free", "conditional", "lottery", "trial", "promo", "paid"]);

function parseCodes(raw: string | null): string[] {
  try {
    const v = JSON.parse(raw ?? "[]");
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
}
/**
 * AI 异步审核队列：
 * - 支持「极速抢码先推后审」模式在后台补齐 AI 结论
 * - 支持「推送前先审」模式消化超过同步上限的剩余新条目
 * - 审核通过（aiKeep=true）且尚未推送的条目，可通过回调触发补推（进即时或攒批队列）
 */

export type AiQueuePriority = "normal" | "low";

export type AiQueueJob = {
  itemId: number;
  sourceId?: string;
  url: string;
  title: string;
  summary: string;
  content?: string | null;
  pushOnApprove?: boolean;
  /** 队列优先级：normal = 实时新条目（优先消费）；low = 新源首轮静默建基线条目（绝不挤占实时队列） */
  priority?: AiQueuePriority;
};

type PostReviewHandler = (sourceId: string, itemIds: number[]) => Promise<unknown>;

const realtimeQueue: AiQueueJob[] = [];
const backfillQueue: AiQueueJob[] = [];
let running = false;
let processed = 0;
let dropped = 0;
const MAX_REALTIME_QUEUE = 500;
const MAX_BACKFILL_QUEUE = 500;
let postReviewHandler: PostReviewHandler | null = null;

export function setPostReviewHandler(handler: PostReviewHandler | null): void {
  postReviewHandler = handler;
}

/** 采集侧调用：按优先级排进实时队列或低优静默队列，立刻返回。 */
export function enqueueForAi(items: AiQueueJob[]): void {
  if (!items.length) return;
  const realtimeIds = new Set(realtimeQueue.map((q) => q.itemId));
  const backfillIds = new Set(backfillQueue.map((q) => q.itemId));
  const freshRealtime: AiQueueJob[] = [];
  const freshBackfill: AiQueueJob[] = [];

  for (const it of items) {
    const isLow = it.priority === "low";
    if (realtimeIds.has(it.itemId)) continue;
    if (isLow) {
      if (backfillIds.has(it.itemId)) continue;
      backfillIds.add(it.itemId);
      freshBackfill.push(it);
      continue;
    }
    // 同一条目若已在低优队列（或本批前面刚加入 freshBackfill），收到实时入队请求时直接提级到实时队列
    if (backfillIds.has(it.itemId)) {
      const idx = backfillQueue.findIndex((q) => q.itemId === it.itemId);
      if (idx >= 0) backfillQueue.splice(idx, 1);
      const freshIdx = freshBackfill.findIndex((q) => q.itemId === it.itemId);
      if (freshIdx >= 0) freshBackfill.splice(freshIdx, 1);
      backfillIds.delete(it.itemId);
    }
    realtimeIds.add(it.itemId);
    freshRealtime.push(it);
  }

  if (!freshRealtime.length && !freshBackfill.length) return;

  if (freshRealtime.length) {
    realtimeQueue.push(...freshRealtime);
    if (realtimeQueue.length > MAX_REALTIME_QUEUE) {
      const overflow = realtimeQueue.length - MAX_REALTIME_QUEUE;
      realtimeQueue.splice(0, overflow);
      dropped += overflow;
    }
  }
  if (freshBackfill.length) {
    backfillQueue.push(...freshBackfill);
    if (backfillQueue.length > MAX_BACKFILL_QUEUE) {
      const overflow = backfillQueue.length - MAX_BACKFILL_QUEUE;
      backfillQueue.splice(0, overflow);
      dropped += overflow;
    }
  }
  void drain();
}

export function aiQueueStats(): {
  queued: number;
  realtimeQueued: number;
  backfillQueued: number;
  processed: number;
  dropped: number;
  running: boolean;
} {
  return {
    queued: realtimeQueue.length + backfillQueue.length,
    realtimeQueued: realtimeQueue.length,
    backfillQueued: backfillQueue.length,
    processed,
    dropped,
    running,
  };
}

export type AppliedVerdict = {
  aiKeep: boolean;
  kind: ContentKind;
  category: string | null;
  obtain: string | null;
  score: number;
  reason: string | null;
};

function applyVerdictToItem(itemId: number, verdict: AiVerdict): AppliedVerdict | null {
  const nextCategory = isCategory(verdict.category) ? verdict.category : null;
  const nextObtain = verdict.obtain && VALID_OBTAIN.has(verdict.obtain) ? verdict.obtain : null;
  const nextQuality =
    typeof verdict.quality === "number" && Number.isFinite(verdict.quality)
      ? Math.min(5, Math.max(1, Math.round(verdict.quality)))
      : null;
  try {
    const cur = get<{
      score: number;
      base_score: number | null;
      ai_keep: number | null;
      obtain: string | null;
      category: string | null;
      title: string;
      summary: string | null;
      source_id: string;
      is_free: number;
      price: number | null;
      published_at: string | null;
      codes: string | null;
      content: string | null;
      url: string;
      tags: string | null;
      status: string;
    }>(
      "SELECT score, base_score, ai_keep, obtain, category, title, summary, source_id, is_free, price, published_at, codes, content, url, tags, status FROM items WHERE id = ?",
      itemId,
    );
    if (!cur) return null;
    const priceInfo = extractPrice(cur.title, cur.summary);
    const hints = getSourceHints(cur.source_id);
    const rawCategory = categoryForSource(cur.source_id, isSharedResource(cur.title, cur.summary ?? "", cur.content ?? "", cur.url) ? "pan" : nextCategory ?? cur.category ?? null, hints);
    const effectiveObtain = nextObtain ?? cur?.obtain ?? null;
    const autoKind = resolveKind(verdict.kind, verdict.keep, {
      title: cur?.title ?? "",
      url: cur?.url ?? null,
      summary: cur?.summary ?? "",
      sourceId: cur?.source_id,
      category: rawCategory,
      obtain: effectiveObtain,
      isFree: priceInfo.isFree,
      price: priceInfo.price,
      freebieOnlySource: Boolean(cur?.source_id && FREEBIE_ONLY_SOURCES.has(cur.source_id)),
      kindHint: hints.kindHint,
      guardEnabled: hints.guardEnabled,
    });
    // 白嫖证据校验：抽奖 → lottery，明确标价 → deal
    const evidenced = enforceFreebieEvidence(autoKind, effectiveObtain, cur?.title ?? "", rawCategory, {
      summary: cur?.summary ?? "",
      price: priceInfo.price,
      isFree: priceInfo.isFree,
      codes: parseCodes(cur?.codes),
      sourceId: cur?.source_id,
    });
    const finalKind = evidenced.kind;
    const finalObtain = evidenced.obtain === undefined ? effectiveObtain : evidenced.obtain;
    const finalCategoryHint = evidenced.category ?? rawCategory;
    // 资讯/水帖不许落进实物福利：AI 标错时统一降级到兜底分类
    const autoCategory = categoryForSource(cur.source_id, demoteEditorialGoods(
      demoteOfflineCategory(
        finalCategoryHint,
        finalKind,
        cur?.title ?? "",
        cur?.summary ?? "",
      ),
      finalKind,
      { title: cur?.title ?? "", summary: cur?.summary ?? "", obtain: finalObtain, price: cur?.price ?? null },
    ), hints);
    const { kind: effectiveKind, category: effectiveCategory } = applyManualClassification(itemId, autoCategory, finalKind);
    const effectiveKeep = finalKind === "noise" ? false : verdict.keep;
    // AI 说是福利、证据里却没有任何可领取对象（领取动作/赠送/兑换码/权益/项目）时不上公开站：
    // 这正是「讨论帖判 freebie」那批幻觉的特征。进 review 等人工看一眼，不直接丢也不直接发。
    // 已有人工分类的条目以人工为准，不进队列。
    const evidence = readEvidence({
      title: cur.title,
      summary: cur.summary ?? "",
      url: cur.url,
      sourceId: cur.source_id,
      category: effectiveCategory,
      obtain: finalObtain,
      isFree: priceInfo.isFree,
      price: priceInfo.price,
      codeCount: parseCodes(cur.codes).length,
    });
    const hasManualOverride = Boolean(get("SELECT 1 FROM item_classification_overrides WHERE item_id = ?", itemId));
    const needsReview = shouldQueueForReview({
      keep: effectiveKeep,
      kind: effectiveKind,
      status: cur.status,
      hasManualOverride,
      evidence,
    });
    let nextStatus = cur.status;
    if (cur.status === "active" && needsReview) nextStatus = "review";
    else if (cur.status === "review" && !needsReview) nextStatus = effectiveKeep ? "active" : "ignored";
    const keep = effectiveKeep ? 1 : 0;
    const nextScore = cur
      ? calibrateScoreByObtain(
          cur.base_score ?? cur.score,
          finalObtain,
          effectiveKeep,
          nextQuality,
          effectiveKind,
          {
            title: cur.title,
            summary: cur.summary ?? "",
            publishedAt: cur.published_at ?? null,
            sourceId: cur.source_id,
            category: effectiveCategory,
codes: parseCodes(cur.codes),
            price: priceInfo.price,
          },
        )
      : 0;
    // AI 语义标签放前面，历史关键词标签保留在后，去重后最多 8 个
    let curTags: string[] = [];
    try {
      curTags = JSON.parse(cur.tags ?? "[]") as string[];
    } catch {
      curTags = [];
    }
    const mergedTags = JSON.stringify([...new Set([...normalizeAiTags(verdict.tags), ...(Array.isArray(curTags) ? curTags : [])])].slice(0, 8));
    const titleKeyChanged =
      effectiveCategory !== cur.category && (effectiveCategory === "bankcard" || cur.category === "bankcard");
    const nextTitleKey = titleKeyChanged
      ? resolveDbMergeKey(cur.title, cur.summary ?? "", {
          category: effectiveCategory,
          publishedAt: cur.published_at ?? null,
        })
      : null;
    run(
      `UPDATE items
          SET ai = ?,
              ai_keep = ?,
              kind = ?,
              ai_quality = COALESCE(?, ai_quality),
              obtain = COALESCE(?, obtain),
              category = COALESCE(?, category),
              score = ?,
              price = ?,
              is_free = ?,
              tags = ?,
              title_key = CASE WHEN ? THEN ? ELSE title_key END,
              status = ?,
              -- 关闭来源（审查必改第 1 条）：AI 把条目从 review 推进到 ignored 时落 'ai'，
              -- 保留策略据此硬删；用户亲手关闭的行保持 'user'（AI 复判不改写别人的来源）。
              -- 只有「本次由 AI 关闭」才写，其余传 NULL → COALESCE 保留原值。
              ignored_by = COALESCE(?, ignored_by),
              ai_reviewed_at = ?
        WHERE id = ?`,
      JSON.stringify({ ...verdict, keep: effectiveKeep, kind: finalKind, category: autoCategory, obtain: finalObtain }),
      keep,
      effectiveKind,
      nextQuality,
      finalObtain,
      effectiveCategory,
      nextScore,
      priceInfo.price,
      priceInfo.isFree ? 1 : 0,
      mergedTags,
      titleKeyChanged ? 1 : 0,
      nextTitleKey,
      nextStatus,
      // 本次是否「由 AI 关闭」：只有 review → ignored 这一跳算。已经 ignored 的行（用户关的）
      // 传 NULL，SQL 里的 COALESCE 会把原来源留在行上（审查必改第 1 条）。
      nextStatus === "ignored" && cur.status !== "ignored" ? "ai" : null,
      new Date().toISOString(),
      itemId,
    );
    // 判定写库后失效 live 统计缓存：否则面板重统计会滞后最多一个 TTL（2.5s）
    invalidateAiStatsCache();
    return {
      aiKeep: effectiveKeep,
      kind: effectiveKind,
      category: effectiveCategory,
      obtain: finalObtain,
      score: nextScore,
      reason: typeof verdict.reason === "string" && verdict.reason.trim() ? verdict.reason.trim() : null,
    };
  } catch {
    return null;
  }
}

/** 推送前同步审核：把本轮待推送新条目先送模型判定并写库，返回各 itemId 的最新结论。 */
export async function reviewFreshNow(items: AiQueueJob[]): Promise<Map<number, AppliedVerdict>> {
  const out = new Map<number, AppliedVerdict>();
  if (!items.length) return out;
  const s = getAiSettings();
  const raws = items.map((j) => ({
    externalId: String(j.itemId),
    url: j.url,
    title: j.title,
    summary: j.summary,
    content: j.content ?? null,
  })) as RawItem[];
  const srcId = items[0]?.sourceId;
  const jobId = startAiJob({
    stage: "sync",
    label: srcId ? `${srcId} · 推送前同步审核` : "推送前同步审核",
    sourceId: srcId,
    model: s.model,
    total: items.length,
    totalBatches: Math.ceil(items.length / s.batchSize),
  });
  let batchErr: string | undefined;
  try {
    const map = await reviewItems(raws, { ...s, maxItems: Math.max(s.maxItems, items.length) }, {
      onBatch: (ev) => {
        if (ev.error) batchErr = ev.error;
        let kept = 0;
        let rejected = 0;
        const events = [];
        for (let i = 0; i < ev.items.length; i += 1) {
          const v = ev.verdicts?.get(ev.start + i);
          if (!v) continue;
          const keep = Boolean(v.keep);
          if (keep) kept += 1;
          else rejected += 1;
          events.push({
            title: ev.items[i]!.title,
            keep,
            kind: v.kind ?? (keep ? "freebie" : "noise"),
            category: v.category ?? "-",
            quality: typeof v.quality === "number" ? v.quality : null,
            reason: v.reason ?? "",
            at: new Date().toISOString(),
          });
        }
        recordAiBatch(jobId, {
          events,
          kept,
          rejected,
          failed: ev.verdicts ? 0 : ev.count,
          ttfbMs: ev.ttfbMs,
        });
      },
    });
    if (!map) {
      finishAiJob(jobId, { error: batchErr ?? "模型未返回有效结论" });
      return out;
    }
    const keptIds: number[] = [];
    for (const [idx, verdict] of map) {
      const job = items[idx];
      if (!job) continue;
      const applied = applyVerdictToItem(job.itemId, verdict);
      if (applied) {
        processed += 1;
        out.set(job.itemId, applied);
        if (applied.aiKeep) keptIds.push(job.itemId);
      } else {
        dropped += 1;
      }
    }
    finishAiJob(jobId);
    if (keptIds.length) {
      try {
        await dedupeKeptItemsWithAi(keptIds);
      } catch (err) {
        console.log("[ai-queue] 语义去重失败:", err instanceof Error ? err.message : String(err));
      }
    }
  } catch (err) {
    finishAiJob(jobId, { error: err instanceof Error ? err.message : String(err) });
  }
  return out;
}

async function drain(): Promise<void> {
  if (running) return;
  running = true;
  try {
    while (realtimeQueue.length || backfillQueue.length) {
      const s = getAiSettings();
      const waveSize = Math.min(Math.max(s.batchSize * s.concurrency, 12), 48);
      // 始终优先消化实时队列，防止新源首轮静默条目阻塞存量源实时审核
      const fromRealtime = realtimeQueue.length > 0;
      const batch = fromRealtime ? realtimeQueue.splice(0, waveSize) : backfillQueue.splice(0, waveSize);
      const raws = batch.map((j) => ({
        externalId: String(j.itemId),
        url: j.url,
        title: j.title,
        summary: j.summary,
        content: j.content ?? null,
      })) as RawItem[];

      const jobId = startAiJob({
        stage: "queue",
        label: "异步队列波次",
        sourceId: batch[0]?.sourceId,
        model: s.model,
        total: batch.length,
        totalBatches: Math.ceil(batch.length / s.batchSize),
      });
      let map;
      let batchErr: string | undefined;
      try {
        map = await reviewItems(raws, { ...s, maxItems: batch.length }, {
          onBatch: (ev) => {
            if (ev.error) batchErr = ev.error;
            let kept = 0;
            let rejected = 0;
            const events = [];
            for (let i = 0; i < ev.items.length; i += 1) {
              const v = ev.verdicts?.get(ev.start + i);
              if (!v) continue;
              const keep = Boolean(v.keep);
              if (keep) kept += 1;
              else rejected += 1;
              events.push({
                title: ev.items[i]!.title,
                keep,
                kind: v.kind ?? (keep ? "freebie" : "noise"),
                category: v.category ?? "-",
                quality: typeof v.quality === "number" ? v.quality : null,
                reason: v.reason ?? "",
                at: new Date().toISOString(),
              });
            }
            recordAiBatch(jobId, {
              events,
              kept,
              rejected,
              failed: ev.verdicts ? 0 : ev.count,
              ttfbMs: ev.ttfbMs,
            });
          },
        });
      } catch (err) {
        dropped += batch.length;
        finishAiJob(jobId, { error: err instanceof Error ? err.message : String(err) });
        continue;
      }
      if (!map) {
        dropped += batch.length;
        finishAiJob(jobId, { error: batchErr ?? "模型未返回有效结论" });
        continue;
      }
      finishAiJob(jobId);
      const keptIds: number[] = [];
      const approvedBySource = new Map<string, number[]>();
      for (const [idx, verdict] of map) {
        const job = batch[idx];
        if (!job) continue;
        const applied = applyVerdictToItem(job.itemId, verdict);
        if (applied) {
          processed += 1;
          if (applied.aiKeep) keptIds.push(job.itemId);
          if (applied.aiKeep && job.pushOnApprove && job.sourceId) {
            const list = approvedBySource.get(job.sourceId) ?? [];
            list.push(job.itemId);
            approvedBySource.set(job.sourceId, list);
          }
        } else {
          dropped += 1;
        }
      }

      // 先聚类去重再补推：避免同一活动被多个源各推一次（B站大会员 / 喜加一 尤甚）
      if (keptIds.length) {
        try {
          await dedupeKeptItemsWithAi(keptIds);
        } catch (err) {
          console.error("[ai-queue] 语义去重失败:", err instanceof Error ? err.message : String(err));
        }
      }

      if (postReviewHandler && approvedBySource.size) {
        for (const [sourceId, ids] of approvedBySource) {
          try {
            await postReviewHandler(sourceId, ids);
          } catch (err) {
            console.error("[ai-queue] 补审补推回调失败:", err instanceof Error ? err.message : String(err));
          }
        }
      }
    }
  } finally {
    running = false;
  }
}
