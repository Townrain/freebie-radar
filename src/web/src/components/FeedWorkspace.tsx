import { Fragment } from "react";
import {
  ChevronDown,
  ChevronRight,
  Download,
  Loader2,
  Radar,
  RefreshCw,
  SlidersHorizontal,
} from "lucide-react";
import { CompactRow, ItemCard } from "./ItemView.tsx";
import { SlidingPill } from "./GlassEffects.tsx";
import { FeedToolbar } from "./FeedToolbar.tsx";
import { ActiveFilters } from "./ActiveFilters.tsx";
import { SECONDARY_VIEWS } from "../lib/channels.ts";
import { t } from "../lib/i18n.ts";
import { FRICTION_HINT, FRICTION_LABEL, FRICTION_ORDER, KIND_LABEL, KIND_ORDER, OBTAIN_HINT, categoriesForPreset, categoryLabelForPreset } from "../lib/sources.ts";
import { inheritedFilterLabels } from "../lib/feedQuery.ts";
import { sourceName } from "../lib/sourceNames.ts";
import type { FeedController } from "../hooks/useFeedController.ts";
import { SetupChecklist, SelfhostAdminHint, resolveChecklistRole, type ChecklistTarget } from "./SetupChecklist.tsx";

/** 资源流工作区：频道栏、工具栏、筛选条、列表与空态。 */
export function FeedWorkspace({ controller }: { controller: FeedController }) {
  const { tab, channels, channelsStatus, feedReady, detail, setDetail, setQuickBlock, setCmdOpen, activeIndex, setActiveIndex, relatedOpen, setRelatedOpen, relatedMap, channelRef, channelScroll, syncChannelScroll, retryChannels, channelTabs, bootData, me, isPublicSite, adminReady, handleTab, handleMeSection, presets, guestHidden, guest, guestMode, personalStateReady, personalSuspended, canLike, canPersonalize, search, setSearch, setDebounced, source, setSourceDrawerOpen, categories, setCategories, catOpen, setCatOpen, catRef, excludeFriction, setExcludeFriction, frictionOpen, setFrictionOpen, frictionRef, lang, setLang, sort, setSort, range, setRange, priceCap, setPriceCap, minScore, setMinScore, obtain, setObtain, kindFilter, setKindFilter, preset, setPreset, viewMode, showRowSummary, toggleRowSummary, personalSort, setPrefsOpen, togglePersonalSort, updateViewMode, unreadOnly, setUnreadOnly, mobileFilterBar, setMobileFilterBar, advancedFilters, setAdvancedFilters, copyCode, feedState, requestFeed, policyLabels, switchPreset, activeFilterCount, resetFilters, removeFilter, stats, items, closedResolved, feedListRef, patch, refreshAll, markVisibleRead, visible, feedTotal, pruneClosed, exportUrl } = controller;
  const checklistRole = bootData ? resolveChecklistRole({ siteMode: bootData.siteMode, adminReady, isAdmin: Boolean(bootData.isAdmin) }) : "reader";
  const handleChecklistAction = (target: ChecklistTarget) => {
    if (target === "channels") {
      channelRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
      channelRef.current?.querySelector<HTMLButtonElement>("button")?.focus({ preventScroll: true });
      return;
    }
    if (target === "feed") {
      feedListRef.current?.scrollIntoView({ behavior: "smooth", block: "start" });
      return;
    }
    if (target === "me-push") { handleMeSection("push"); return; }
    if (target === "me-rss") { handleMeSection("rss"); return; }
    if (target === "me-bot") { handleMeSection("bot"); return; }
    handleTab(target, {}, "site");
  };
  const libraryHasItems = (stats.data?.totals.active ?? 0) > 0;
  const browseAllButton = (
    <button type="button" onClick={() => { resetFilters(); setPreset("all"); }} className="inline-flex min-h-[44px] items-center rounded-md bg-solid px-4 py-2 text-[12px] font-medium text-on-solid hover:bg-solid-hover sm:min-h-0">{t("浏览全部收录")}</button>
  );
  return (
    <>
          {tab === "feed" && (
            <>
              {/* 频道行：桌面并入 24h / 导出 / 刷新，移动端并入筛选触发按钮 */}
              <div className="channel-bar flex items-stretch border-b border-ink-200 bg-surface">
                <div className="relative flex min-w-0 flex-1 items-stretch">
                  <div ref={channelRef} onScroll={syncChannelScroll} className="channel-nav no-scrollbar min-w-0 flex-1" role="group" aria-label={t("内容频道")} data-tour="channels">
                    <SlidingPill containerRef={channelRef} activeKey={`${preset}:${channelTabs.length}`} />
                    {channelTabs.map((p) => (
                      <button
                        key={p.key}
                        type="button"
                        aria-pressed={preset === p.key}
                        onClick={() => switchPreset(p.key)}
                        className="whitespace-nowrap transition-colors"
                      >
                        <p.icon size={12} />
                        {p.label}
                      </button>
                    ))}
                  </div>
                  {channelScroll.left && <span className="pointer-events-none absolute inset-y-0 left-0 w-6 bg-gradient-to-r from-surface to-transparent" aria-hidden="true" />}
                  {channelScroll.right && <span className="pointer-events-none absolute inset-y-0 right-0 w-8 bg-gradient-to-l from-surface to-transparent" aria-hidden="true" />}
                </div>
                {(channelScroll.left || channelScroll.right) && <button type="button" className="channel-scroll-control" aria-label={channelScroll.right ? t("更多频道") : t("前面频道")}
                  onClick={() => channelRef.current?.scrollBy({ left: channelScroll.right ? 240 : -240, behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" })}>
                  <ChevronRight size={16} className={channelScroll.right ? "" : "rotate-180"} />
                </button>}
                <div className="hidden shrink-0 items-center gap-2 border-l border-ink-100 bg-surface pr-6 pl-4 text-[12px] text-ink-500 lg:flex">
                  <span className="font-mono tabular-nums whitespace-nowrap">
                    24h <strong className="font-semibold text-ink-900">+{stats.data?.totals.last24h ?? "—"}</strong>
                  </span>
                  <button
                    type="button"
                    onClick={() => setCmdOpen(true)}
                    className="inline-flex h-7 items-center gap-1 rounded-md border border-ink-200 bg-canvas px-1.5 font-mono text-[11px] text-ink-500 transition-colors hover:border-brand-border hover:bg-brand-subtle hover:text-accent"
                    title={t("打开命令面板")}
                    aria-label={t("打开命令面板")}
                  >
                    ⌘K
                  </button>
                  <a
                    href={exportUrl ?? undefined}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md text-ink-500 transition-colors hover:bg-ink-100 hover:text-ink-950"
                    title={t("按当前筛选导出 Markdown")}
                    aria-label={t("按当前筛选导出 Markdown")}
                  >
                    <Download size={14} />
                  </a>
                  <button
                    type="button"
                    onClick={refreshAll}
                    className="inline-flex h-7 w-7 items-center justify-center rounded-md border border-ink-200 bg-surface text-ink-600 transition-colors hover:bg-ink-100 hover:text-ink-950"
                    title={t("刷新数据")}
                    aria-label={t("刷新数据")}
                  >
                    <RefreshCw size={13} className={items.loading ? "animate-spin" : ""} />
                  </button>
                </div>
                <div className="relative flex shrink-0 items-center gap-1 border-l border-ink-100 bg-surface px-2 lg:hidden">
                  {/* 左侧渐隐，避免横向滚动的频道胶囊被硬切一半 */}
                  <span className="pointer-events-none absolute inset-y-0 -left-4 w-4 bg-gradient-to-l from-surface to-transparent" aria-hidden="true" />
                  <button
                    type="button"
                    data-tour="filters"
                    onClick={() => setMobileFilterBar((v) => !v)}
                    className={
                      "mobile-filter-toggle relative inline-flex h-7 w-7 items-center justify-center rounded-md border transition-colors " +
                      (mobileFilterBar
                        ? "border-brand-border bg-brand-subtle text-accent"
                        : "border-ink-200 bg-surface text-ink-600")
                    }
                    title={t("筛选条件")}
                    aria-label={t("筛选条件")}
                    aria-expanded={mobileFilterBar}
                  >
                    <SlidersHorizontal size={14} />
                    {activeFilterCount > 0 && (
                      <span className="absolute -top-1 -right-1 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-accent-solid px-0.5 font-mono text-[11px] leading-none text-on-solid">
                        {activeFilterCount}
                      </span>
                    )}
                  </button>
                </div>
              </div>
              <div aria-hidden="true" className="iris-divider" />

              <div data-tour="toolbar"><FeedToolbar
                policyLabels={policyLabels}
                loading={!feedReady || items.loading}
                total={feedTotal}
                view={viewMode}
                onView={updateViewMode}
                showSummary={showRowSummary}
                canToggleSummary={viewMode === "compact"}
                onToggleSummary={toggleRowSummary}
                canMarkRead={personalStateReady && visible.some((item) => !item.read)}
                onMarkRead={() => void markVisibleRead()}
                canPersonalize={canPersonalize}
                personalAvailable={sort === "score" && !personalSuspended}
                personalSuspended={personalSuspended}
                personal={personalSort}
                onTogglePersonal={togglePersonalSort}
                personalMeta={items.data?.personal ?? null}
                onOpenPreferences={!personalSuspended ? () => setPrefsOpen(true) : undefined}
              /></div>
              {/* 40px 细线筛选条（根据当前频道自适应隐藏无关的价格/方式筛选） */}
              <div
                className={
                  "feed-controls border-b border-ink-200 bg-surface px-3.5 py-2.5 sm:px-6 sm:py-2 " +
                  (mobileFilterBar ? "block" : "hidden sm:block")
                }
                data-tour="filters"
              >
                <div className="flex flex-wrap items-center gap-1">
                  {/* 数据源与快捷视图抽屉入口（桌面/移动共用） */}
                  <button
                    type="button"
                    onClick={() => setSourceDrawerOpen(true)}
                    className={
                      "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] transition-colors " +
                      (source || SECONDARY_VIEWS.some((v) => v.key === preset)
                        ? "border-brand-border bg-brand-subtle font-medium text-accent"
                        : "border-transparent bg-canvas text-ink-600 hover:bg-canvas-subtle hover:text-ink-900")
                    }
                    title={t("快捷视图与数据源")}
                  >
                    <SlidersHorizontal size={12} aria-hidden="true" />
                    <span className="max-w-[140px] truncate">
                      {source
                        ? t("数据源：{name}", { name: sourceName(source) })
                        : SECONDARY_VIEWS.find((v) => v.key === preset)?.label ?? t("数据源")}
                    </span>
                  </button>
                  {/* 分类多选浮层（展开查看全部分类） */}
                  <div className="filter-category relative" ref={catRef}>
                    <button
                      type="button"
                      aria-expanded={catOpen} aria-controls="category-filter-options"
                      onClick={() => setCatOpen((v) => !v)}
                      className={
                        "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] transition-colors " +
                        (categories.length
                          ? "border-brand-border bg-brand-subtle font-medium text-accent"
                          : "border-transparent bg-canvas text-ink-600 hover:bg-canvas-subtle hover:text-ink-900")
                      }
                    >
                      <span>
                        {categories.length === 0
                          ? t("分类")
                          : categories.length === 1
                            ? t("分类：{name}", { name: t(categoryLabelForPreset(categories[0]!, preset, channels)) })
                            : t("分类：已选 {n} 项", { n: categories.length })}
                      </span>
                      <ChevronDown size={12} />
                    </button>
                    {catOpen && (
                      <div id="category-filter-options" role="group" aria-label={t("筛选分类")} className="pop-enter panel absolute top-full left-0 z-40 mt-1.5 w-[260px] p-2.5 shadow-lg">
                        <div className="mb-2 flex items-center justify-between text-[11px] text-ink-500">
                          <span>{preset === "news" ? t("要闻栏目（支持多选）") : preset === "info" ? t("行业资讯栏目（支持多选）") : preset === "deal" ? t("好价分类（支持多选）") : preset === "opensource" ? t("开源方向（支持多选）") : t("分类（支持多选）")}</span>
                          {categories.length > 0 && (
                            <button
                              type="button"
                              onClick={() => setCategories([])}
                              className="font-medium text-accent hover:underline"
                            >
                              {t("清空")}
                            </button>
                          )}
                        </div>
                        <div className="grid max-h-[240px] grid-cols-2 gap-1 overflow-auto">
                          {(() => {
                            const countMap = new Map((stats.data?.byCategory ?? []).map((c) => [c.category ?? "other", c.n]));
                            // 降级时用请求口径（固定视图 = 全部分类），否则频道口径下这里会是空列表
                            const allowed = categoriesForPreset(requestFeed.preset, channels);
                            const ordered = [...allowed].sort((a, b) => (countMap.get(b) ?? 0) - (countMap.get(a) ?? 0));
                            return ordered.map((key) => {
                              const n = countMap.get(key) ?? 0;
                              const checked = categories.includes(key);
                              return (
                                <button
                                  key={key}
                                  type="button"
                                  aria-pressed={checked}
                                  onClick={() =>
                                    setCategories((cur) =>
                                      cur.includes(key) ? cur.filter((x) => x !== key) : [...cur, key],
                                    )
                                  }
                                  className={
                                    "flex items-center justify-between rounded border px-2 py-1 text-left text-[12px] transition-colors " +
                                    (checked
                                      ? "border-brand-border bg-brand-subtle font-medium text-accent"
                                      : n > 0
                                        ? "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100"
                                        : "border-ink-100 bg-canvas/70 text-ink-400 hover:bg-ink-100")
                                  }
                                >
                                  <span className="truncate">{t(categoryLabelForPreset(key, requestFeed.preset, channels))}</span>
                                  <span className={"ml-1 font-mono text-[11px] " + (checked ? "text-accent/75" : "text-ink-400")}>
                                    {n}
                                  </span>
                                </button>
                              );
                            });
                          })()}
                        </div>
                      </div>
                    )}
                  </div>

                  {/* 领取门槛排除多选浮层（避坑：需绑卡 / 自动续费 / 需实名 / 学生认证 / 需邮寄 / 需拉新） */}
                  {preset !== "news" && preset !== "info" && (
                    <div className="filter-friction relative" ref={frictionRef}>
                      <button
                        type="button"
                        aria-expanded={frictionOpen}
                        aria-controls="friction-filter-options"
                        onClick={() => setFrictionOpen((v) => !v)}
                        className={
                          "inline-flex h-7 items-center gap-1.5 rounded-md border px-2.5 text-[12px] transition-colors " +
                          (excludeFriction.length
                            ? "border-alert-border bg-alert-subtle font-medium text-alert"
                            : "border-transparent bg-canvas text-ink-600 hover:bg-canvas-subtle hover:text-ink-900")
                        }
                        title={t("一键排除需绑卡、自动续费、需实名等门槛较高的条目")}
                      >
                        <span>
                          {excludeFriction.length === 0
                            ? t("排除门槛")
                            : excludeFriction.length === 1
                              ? t("排除：{name}", { name: t(FRICTION_LABEL[excludeFriction[0]!] ?? excludeFriction[0]!) })
                              : t("排除门槛：已选 {n} 项", { n: excludeFriction.length })}
                        </span>
                        <ChevronDown size={12} />
                      </button>
                      {frictionOpen && (
                        <div
                          id="friction-filter-options"
                          role="group"
                          aria-label={t("排除领取门槛")}
                          className="pop-enter panel absolute top-full left-0 z-40 mt-1.5 w-[250px] p-2.5 shadow-lg"
                        >
                          <div className="mb-2 flex items-center justify-between text-[11px] text-ink-500">
                            <span>{t("勾选要隐藏的领取门槛")}</span>
                            {excludeFriction.length > 0 && (
                              <button
                                type="button"
                                onClick={() => setExcludeFriction([])}
                                className="font-medium text-accent hover:underline"
                              >
                                {t("清空")}
                              </button>
                            )}
                          </div>
                          <div className="grid grid-cols-2 gap-1">
                            {FRICTION_ORDER.map((tag) => {
                              const checked = excludeFriction.includes(tag);
                              return (
                                <button
                                  key={tag}
                                  type="button"
                                  aria-pressed={checked}
                                  title={t(FRICTION_HINT[tag] ?? "")}
                                  onClick={() =>
                                    setExcludeFriction((cur) =>
                                      cur.includes(tag) ? cur.filter((x) => x !== tag) : [...cur, tag],
                                    )
                                  }
                                  className={
                                    "rounded border px-2 py-1.5 text-left text-[12px] transition-colors " +
                                    (checked
                                      ? "border-alert-border bg-alert-subtle font-medium text-alert"
                                      : "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100")
                                  }
                                >
                                  <span className="truncate">{t(FRICTION_LABEL[tag] ?? tag)}</span>
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  )}

                  {/* 内容形态筛选 */}
                  {advancedFilters && <select
                    value={kindFilter}
                    onChange={(e) => setKindFilter(e.target.value)}
                    className={
                      "h-7 rounded-md border px-2 text-[12px] font-medium outline-none focus:border-accent " +
                      (kindFilter !== "auto"
                        ? "border-brand-border bg-brand-subtle text-accent"
                        : "border-transparent bg-canvas text-ink-600 hover:bg-canvas-subtle hover:text-ink-900")
                    }
                    title={t("内容形态")}
                  >
                    {/* 继承自频道的默认标签按**实际请求口径**算：降级成「全部收录」时不能还写「真福利」 */}
                    <option value="auto">{t("形态：")}{t(inheritedFilterLabels(requestFeed.preset).kind)}</option>
                    <option value="all">{t("形态：全部（含其它）")}</option>
                    {KIND_ORDER.map((k) => (
                      <option key={k} value={k}>
                        {t(KIND_LABEL[k] ?? k)}
                      </option>
                    ))}
                  </select>}

                  {advancedFilters && <>
                  {/* 语言筛选 */}
                  <select
                    value={lang}
                    onChange={(e) => setLang(e.target.value as "all" | "zh" | "en")}
                    className={
                      "h-7 rounded-md border px-2 text-[12px] font-medium outline-none focus:border-accent " +
                      (lang !== "all"
                        ? "border-brand-border bg-brand-subtle text-accent"
                        : "border-transparent bg-canvas text-ink-600 hover:bg-canvas-subtle hover:text-ink-900")
                    }
                    title={t("按标题语言筛选")}
                  >
                    <option value="all">{t("语言：全部")}</option>
                    <option value="zh">{t("仅看中文")}</option>
                    <option value="en">{t("仅看英文")}</option>
                  </select>
                  </>}

                  {advancedFilters && preset !== "news" && preset !== "info" && preset !== "opensource" && (
                    <>
                      <select
                        value={priceCap}
                        onChange={(e) => setPriceCap(e.target.value)}
                        className={
                          "h-7 rounded-md border px-2 text-[12px] font-medium outline-none focus:border-accent " +
                          (priceCap !== "auto"
                            ? "border-brand-border bg-brand-subtle text-accent"
                            : "border-transparent bg-canvas text-ink-600 hover:bg-canvas-subtle hover:text-ink-900")
                        }
                        title={t("价格上限")}
                      >
                        <option value="auto">
                          {t("价格：不限")}
                        </option>
                        <option value="all">{t("价格：不限")}</option>
                        <option value="free">{t("仅白嫖 (0 元)")}</option>
                        <option value="5">{t("≤ 5 元")}</option>
                        <option value="10">{t("≤ 10 元")}</option>
                        <option value="30">{t("≤ 30 元")}</option>
                        <option value="100">{t("≤ 100 元")}</option>
                      </select>

                      {advancedFilters && <select
                        value={obtain}
                        onChange={(e) => setObtain(e.target.value)}
                        className={
                          "h-7 rounded-md border px-2 text-[12px] font-medium outline-none focus:border-accent " +
                          (obtain !== "auto"
                            ? "border-brand-border bg-brand-subtle text-accent"
                            : "border-transparent bg-canvas text-ink-600 hover:bg-canvas-subtle hover:text-ink-900")
                        }
                        title={t(OBTAIN_HINT[obtain] ?? "获取方式")}
                      >
                        <option value="auto">
                          {t("方式：")}{t(inheritedFilterLabels(requestFeed.preset).obtain)}
                        </option>
                        <option value="all">{t("方式：全部（含抽奖/试用）")}</option>
                        <option value="free">{t("仅直接白嫖")}</option>
                        <option value="conditional">{t("有条件领取")}</option>
                        <option value="lottery">{t("抽奖/开奖")}</option>
                        <option value="trial">{t("免费试用")}</option>
                        <option value="promo">{t("推广/引流")}</option>
                        <option value="paid">{t("需付费")}</option>
                      </select>}
                    </>
                  )}

                  <select
                    value={range}
                    onChange={(e) => setRange(e.target.value)}
                    className={
                      "h-7 rounded-md border px-2 text-[12px] font-medium outline-none focus:border-accent " +
                      (range !== "auto"
                        ? "border-brand-border bg-brand-subtle text-accent"
                        : "border-transparent bg-canvas text-ink-600 hover:bg-canvas-subtle hover:text-ink-900")
                    }
                    title={t("发布时间窗口")}
                  >
                    <option value="auto">
                      {t("时间：")}{t(inheritedFilterLabels(requestFeed.preset).range)}
                    </option>
                    <option value="all">{t("时间：不限")}</option>
                    <option value="1d">{t("24 小时内")}</option>
                    <option value="3d">{t("3 天内")}</option>
                    <option value="7d">{t("一周内")}</option>
                    <option value="30d">{t("一个月内")}</option>
                  </select>

                  {advancedFilters && <select
                    value={minScore}
                    onChange={(e) => setMinScore(e.target.value)}
                    className={
                      "h-7 rounded-md border px-2 text-[12px] font-medium outline-none focus:border-accent " +
                      (minScore !== "all"
                        ? "border-brand-border bg-brand-subtle text-accent"
                        : "border-transparent bg-canvas text-ink-600 hover:bg-canvas-subtle hover:text-ink-900")
                    }
                    title={t("最低评分")}
                  >
                    <option value="all">{t("评分：不限")}</option>
                    <option value="50">{t("≥ 50 分")}</option>
                    <option value="60">{t("≥ 60 分")}</option>
                    <option value="70">{t("≥ 70 分")}</option>
                  </select>}
                  <button type="button" aria-label={advancedFilters ? t("收起高级筛选") : t("高级筛选")} aria-expanded={advancedFilters} onClick={() => setAdvancedFilters((v) => !v)} className="inline-flex items-center gap-1 rounded-md px-2 text-[12px] font-medium text-accent hover:bg-brand-subtle">
                    <SlidersHorizontal size={12} /> {advancedFilters ? t("收起高级筛选") : t("高级筛选")}
                    {(kindFilter !== "auto" || obtain !== "auto" || minScore !== "all") && <span className="h-1.5 w-1.5 rounded-full bg-accent-solid" aria-label={t("高级条件已生效")} />}
                  </button>

                  <select
                    value={sort}
                    onChange={(e) => setSort(e.target.value)}
                    className="h-7 rounded-md border border-transparent bg-canvas px-2 text-[12px] font-medium text-ink-600 outline-none hover:bg-canvas-subtle hover:text-ink-900 focus:border-accent"
                    title={t("排序方式")}
                  >
                    <option value="newest">{t("最新")}</option>
                    <option value="score">{t("高分")}</option>
                    <option value="oldest">{t("最早")}</option>
                    <option value="expiring">{t("快截止")}</option>
                    {preset !== "news" && preset !== "info" && <option value="price_asc">{t("低价")}</option>}
                  </select>

                  <button
                    type="button"
                    aria-pressed={unreadOnly}
                    onClick={() => setUnreadOnly((v) => !v)}
                    className={
                      "h-7 rounded-md border px-2.5 text-[12px] font-medium transition-colors active:scale-[0.97] " +
                      (unreadOnly
                        ? "border-brand-border bg-brand-subtle text-accent"
                        : "border-transparent bg-canvas text-ink-600 hover:bg-canvas-subtle")
                    }
                  >
                    {t("未读")}
                  </button>



                </div>
                {/* 移动端：快捷视图与数据源折进这个面板，排在筛选条之后 */}
                <ActiveFilters
                  state={feedState}
                  onRemove={removeFilter}
                  onReset={resetFilters}
                  sourceName={sourceName}
                  categoryName={(category) => t(categoryLabelForPreset(category, preset, channels))}
                />

              </div>
              {bootData && bootData.onboarding?.enabled !== false && isPublicSite && checklistRole === "reader" && (
                <SetupChecklist role="reader" userKey={String(me?.id ?? "guest")} onAction={handleChecklistAction} />
              )}
              {bootData && !isPublicSite && !adminReady && !me && !bootData.loginEnabled && <SelfhostAdminHint onOpenAdmin={() => handleTab("admin")} />}
              {activeFilterCount > 0 && !mobileFilterBar && <div className="flex items-center justify-between gap-3 border-b border-ink-100 bg-brand-subtle/40 px-3.5 py-2 text-[12px] sm:hidden">
                <button type="button" onClick={() => setMobileFilterBar(true)} className="min-w-0 truncate text-ink-700">{t("已筛选 {n} 项", { n: activeFilterCount })}{source ? ` · ${sourceName(source)}` : ""}{categories.length ? ` · ${categories.map((cat) => t(categoryLabelForPreset(cat, preset, channels))).join("、")}` : ""} · {t("查看条件")}</button>
                <button type="button" onClick={resetFilters} className="shrink-0 font-medium text-accent">{t("清除")}</button>
              </div>}

              {/* 频道配置还没回来：只占位，不发请求也不显示空态 */}
              {!feedReady && (
                <div role="status" className="flex flex-col items-center gap-3 px-6 py-20 text-center">
                  <Loader2 size={18} className="animate-spin text-ink-300" />
                  <p className="text-[13px] text-ink-500">{t("频道配置加载中…")}</p>
                  {/* 卡住的请求最多等 8 秒就会落到 error；这里再给一个手动出口，不必整页刷新 */}
                  <button type="button" onClick={retryChannels} className="rounded-md border border-ink-200 px-3 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100">{t("重新加载")}</button>
                </div>
              )}
              {/* 配置加载失败：不冒用出厂频道，改用固定视图继续可用；标题按**实际视图**写，不写原频道名 */}
              {channelsStatus === "error" && (
                <div role="alert" className="mx-3.5 my-3 flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-lg border border-alert-border bg-alert-subtle px-3 py-2 text-[12px] text-alert sm:mx-6">
                  <span className="font-medium">{t("正在显示「{view}」", { view: t(presets.find((p) => p.key === requestFeed.preset)?.label ?? "全部收录") })}</span>
                  <span aria-hidden="true">·</span>
                  <span>{t("频道配置加载失败，暂时只列出固定视图")}</span>
                  <button type="button" onClick={retryChannels} className="rounded border border-alert-border px-2 py-0.5 font-medium hover:bg-ink-100">{t("重新加载")}</button>
                </div>
              )}
              {items.error && (
                <div role="alert" className="mx-3.5 my-3 rounded-lg border border-alert-border bg-alert-subtle p-4 text-[13px] text-alert sm:mx-6">
                  {t("加载失败：")}{items.error} <button type="button" onClick={items.reload} className="ml-2 underline">{t("重新加载")}</button>
                </div>
              )}
              {items.loading && !visible.length && <div role="status" aria-label={t("资源加载中")} className="divide-y divide-ink-100">
                {Array.from({ length: 5 }, (_, index) => <div key={index} className="flex items-center gap-4 px-6 py-5">
                  <div className="h-4 w-9 rounded bg-ink-100" /><div className="flex-1 space-y-2"><div className="h-3 w-2/3 rounded bg-ink-100" /><div className="h-2.5 w-1/3 rounded bg-ink-100" /></div>
                </div>)}
              </div>}

              <div ref={feedListRef}>
              {viewMode === "compact" ? (
                <div key={`compact-${preset}`} className="list-enter">
                  {visible.map((item, idx) => (
                    <Fragment key={item.id}>
                      <CompactRow
                        canLike={canLike}
                        item={item}
                        showSummary={showRowSummary}
                        sourceName={sourceName}
                        selected={detail?.id === item.id}
                        active={activeIndex === idx}
                        onPatch={patch}
                        onOpen={(it) => { setActiveIndex(idx); setDetail(it); }}
                        onQuickBlock={setQuickBlock}
                        onCopyCode={copyCode}
                        expanded={relatedOpen === item.id}
                        onToggleRelated={(id) => setRelatedOpen((cur) => (cur === id ? null : id))}
                      />
                      {relatedOpen === item.id && relatedMap[item.id] ? (
                        <div className="pop-enter border-b border-ink-100 bg-surface-hover px-3.5 py-2 sm:px-6">
                          <div className="mb-1 text-[11px] font-medium text-ink-500">
                            {t("同一事件 / 福利的其他 {n} 条来源报道", { n: relatedMap[item.id]!.length })}
                          </div>
                          <ul className="space-y-1 border-l-2 border-brand-border pl-3">
                            {relatedMap[item.id]!.map((r) => (
                              <li key={r.id} className="flex items-center gap-2 text-[12px]">
                                <span className="w-20 shrink-0 truncate text-ink-500 sm:w-28">{r.sourceName ?? r.source_id}</span>
                                <a
                                  href={r.url}
                                  target="_blank"
                                  rel="noreferrer"
                                  className="truncate text-ink-700 hover:text-accent hover:underline"
                                >
                                  {r.title}
                                </a>
                                <span className="shrink-0 font-mono text-[11px] text-ink-400">
                                  {String(r.first_seen_at).slice(5, 16).replace("T", " ")}
                                </span>
                              </li>
                            ))}
                          </ul>
                        </div>
                      ) : null}
                    </Fragment>
                  ))}
                </div>
              ) : (
                <div
                  key={`grid-${preset}-${viewMode}`}
                  className={
                    "list-enter " +
                    (viewMode === "grid3"
                      ? "grid grid-cols-1 items-start gap-3.5 px-3.5 py-3 md:grid-cols-2 xl:grid-cols-3 sm:px-6 sm:py-4"
                      : "grid grid-cols-1 items-start gap-3.5 px-3.5 py-3 md:grid-cols-2 sm:px-6 sm:py-4")
                  }
                >
                  {visible.map((item, index) => (
                    <ItemCard
                      canLike={canLike}
                      priority={index < 4}
                      key={item.id}
                      item={item}
                      sourceName={sourceName}
                      onPatch={patch}
                      onOpen={setDetail}
                      onQuickBlock={setQuickBlock}
                      onCopyCode={copyCode}
                      expanded={relatedOpen === item.id}
                      relatedItems={relatedOpen === item.id ? relatedMap[item.id] : undefined}
                      onToggleRelated={(id) => setRelatedOpen((cur) => (cur === id ? null : id))}
                    />
                  ))}
                </div>
              )}
              </div>

              {feedReady && !items.loading && !items.error && !visible.length && (
                <div className="flex flex-col items-center gap-3 px-6 py-20 text-center">
                  <Radar size={28} className="text-ink-300" />
                  <div className="text-[17px] font-medium text-ink-900">{preset === "hidden" && guestMode && guest.hidden.length > 0 ? t("本机记录里没有能显示的条目") : preset === "hidden" ? t("还没有已关闭的内容") : preset === "starred" ? t("还没有符合条件的收藏") : t("当前条件下暂无内容")}</div>
                  <p className="max-w-md text-[13px] leading-relaxed text-ink-500">
                    {preset === "hidden" && guestMode && guest.hidden.length > 0
                      ? t("本机记录 {n} 条，但没有能显示的条目（可能已下线或对你隐藏）", { n: guest.hidden.length })
                      : preset === "hidden" ? t("列表里点“不想看”的内容会来到这里，需要时可恢复。") : preset === "starred" ? t("点资源旁的星标即可收藏；已收藏但未显示时，可先清除筛选。") : t("「{channel}」暂时没有匹配结果，可以清除条件或浏览全部收录。", { channel: presets.find((p) => p.key === preset)?.label ?? t("当前频道") })}
                  </p>
                  {/* 合规说明：当前频道里有对游客隐藏的分类（默认 pan/course），不再硬编码 preset==="pan" */}
                  {guestMode && guestHidden.length > 0 && categoriesForPreset(preset, channels).some((cat) => guestHidden.includes(cat)) && <p className="max-w-md text-[12px] leading-relaxed text-ink-500">{t("网盘与网课条目的可见范围由站点访问策略决定；第三方分享请核对来源与版权。")}</p>}
                  <div className="flex flex-wrap justify-center gap-2">
                    {libraryHasItems && browseAllButton}
                    {search.trim() && (
                      <button type="button" onClick={() => { setSearch(""); setDebounced(""); }} className="inline-flex min-h-[44px] items-center rounded-md border border-ink-200 px-4 py-2 text-[12px] font-medium text-ink-700 hover:bg-ink-100 sm:min-h-0">{t("清除搜索词")}</button>
                    )}
                    {search.trim() && (
                      <button type="button" onClick={() => handleTab("search")} className="inline-flex min-h-[44px] items-center rounded-md border border-brand-border bg-brand-subtle px-4 py-2 text-[12px] font-medium text-accent hover:bg-ink-100 sm:min-h-0">{t("去外部检索")}</button>
                    )}
                    {activeFilterCount > 0 && <button type="button" onClick={resetFilters} className="inline-flex min-h-[44px] items-center rounded-md border border-ink-200 px-4 py-2 text-[12px] font-medium text-ink-700 hover:bg-ink-100 sm:min-h-0">{t("清除当前条件")}</button>}
                    {preset === "hidden" && guestMode && guest.hidden.length > 0 && closedResolved && (
                      <button type="button" onClick={pruneClosed} className="inline-flex min-h-[44px] items-center rounded-md border border-ink-200 px-4 py-2 text-[12px] font-medium text-ink-700 hover:bg-ink-100 sm:min-h-0">{t("清理失效记录")}</button>
                    )}
                    {!libraryHasItems && browseAllButton}
                  </div>
                </div>
              )}
            </>
          )}
    </>
  );
}
