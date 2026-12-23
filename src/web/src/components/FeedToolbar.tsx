import { ChevronDown, MoreHorizontal, SlidersHorizontal } from "lucide-react";
import { FeedViewSwitch, type FeedView } from "./FeedViewSwitch.tsx";
import type { FeedPersonalMeta } from "../types.ts";
import { t } from "../lib/i18n.ts";

/** One calm row: what this channel enforces, how many items, how to view them, and the rare actions. */
export function FeedToolbar({ policyLabels, loading, total, view, onView, showSummary, canToggleSummary, onToggleSummary, canMarkRead, onMarkRead, personal, canPersonalize, personalAvailable, personalSuspended = false, onTogglePersonal, personalMeta, onOpenPreferences }: {
  policyLabels: string[];
  loading: boolean;
  total: number;
  view: FeedView;
  onView: (view: FeedView) => void;
  showSummary: boolean;
  canToggleSummary: boolean;
  onToggleSummary: () => void;
  canMarkRead: boolean;
  onMarkRead: () => void;
  personal: boolean;
  canPersonalize: boolean;
  personalAvailable: boolean;
  personalSuspended?: boolean;
  onTogglePersonal: () => void;
  personalMeta?: FeedPersonalMeta | null;
  onOpenPreferences?: () => void;
}) {
  const full = policyLabels.length ? policyLabels.map((label) => t(label)).join(" · ") : t("按当前视图浏览");
  const showPersonalStatus = canPersonalize && personal && personalAvailable && personalMeta;
  const statusText = !personalMeta
    ? ""
    : personalMeta.active
      ? personalMeta.bayesianActive && personalMeta.manualCount > 0
        ? t("个性分：自动+微调")
        : !personalMeta.bayesianActive && personalMeta.manualCount > 0
          ? t("个性分：手动微调")
          : t("个性分已生效")
      : personalMeta.reason === "cold_start"
        ? t("冷启动 {cur}/{min}", { cur: personalMeta.exposureCount, min: personalMeta.minExposures })
        : personalMeta.reason === "no_spread"
          ? t("暂无偏好差异")
          : t("等待互动样本");

  return <div className="feed-toolbar">
    <details className="feed-rule-note">
      <summary aria-label={t("查看频道条件")}>
        <span className="hidden sm:inline">{full}</span>
        <span className="truncate sm:hidden">{t(policyLabels[0] ?? "按当前视图浏览")}</span>
        <ChevronDown size={12} aria-hidden="true" />
      </summary>
      <p>{full}</p>
    </details>
    <div className="ml-auto flex shrink-0 items-center gap-2">
      {showPersonalStatus && (
        <button
          type="button"
          onClick={onOpenPreferences}
          className={
            "hidden items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors sm:inline-flex " +
            (personalMeta.active
              ? "border-brand-border bg-brand-subtle text-accent hover:bg-brand-border/30"
              : "border-ink-200 bg-canvas text-ink-600 hover:bg-ink-100")
          }
          title={t("查看个性化偏好画像并可选微调分类倍率")}
        >
          <SlidersHorizontal size={11} aria-hidden="true" />
          {statusText}
        </button>
      )}
      <span className="font-mono text-[12px] whitespace-nowrap tabular-nums text-ink-500" aria-live="polite">{loading ? t("加载中…") : t("共 {count} 条", { count: total })}</span>
      <FeedViewSwitch value={view} onChange={onView} />
      <details className="feed-more">
        <summary aria-label={t("更多操作")} title={t("更多操作")}><MoreHorizontal size={16} aria-hidden="true" /></summary>
        <div className="feed-more-menu">
          {canToggleSummary && <button type="button" aria-pressed={showSummary} onClick={onToggleSummary}>{t("显示摘要")}</button>}
          {canPersonalize && <button type="button" aria-pressed={personal} disabled={!personalAvailable} onClick={onTogglePersonal} title={personalSuspended ? t("站点已暂停个人功能") : personalAvailable ? t("按你的收藏、点赞与打开记录微调顺序") : t("个性化排序只在「高分」排序下生效，切到「高分」后可开启")}>{t("个性化排序（实验）")}</button>}
          {canPersonalize && onOpenPreferences && <button type="button" onClick={onOpenPreferences}>{t("偏好画像与权重微调")}</button>}
          <button type="button" disabled={!canMarkRead} onClick={onMarkRead}>{t("标已读")}</button>
        </div>
      </details>
    </div>
    <span aria-hidden="true" className="iris-progress" />
  </div>;
}
