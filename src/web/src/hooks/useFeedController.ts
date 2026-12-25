import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  Flame,
  Globe,
  Radar,
  Shield,
  User,
} from "lucide-react";
import { ADMIN_AUTH_EVENT, adminAuthHeaders, adminItemReadHeaders, adminReadHeaders, getToken, verifyToken } from "../lib/auth.ts";
import { CHANNEL_ICONS, SECONDARY_VIEWS, fetchChannelsBounded, iconFor, type ChannelsPayload, type Preset } from "../lib/channels.ts";
import { ADMIN_ENTRIES } from "../lib/shellConstants.ts";
import { SOURCE_LABEL, setSourceNames, sourceName } from "../lib/sourceNames.ts";
import { getLang, setLang, t } from "../lib/i18n.ts";
import { setPalette, setThemeMode } from "../lib/theme.ts";
import { DEFAULT_FEED_STATE, buildFeedQuery, buildStatsQuery, countAdditionalFilters, feedItemsUrl, feedPolicyLabels, feedStateReady, filtersAfterPresetSwitch, inheritedFilterLabels, personalPreferencePaths, personalizeQueryFlag, personalStateAvailable, personalStateWritePath, presetAfterSave, readFeedState, requestPreset, resyncPreset, shouldFallbackPresetToAll, shouldResyncUrl, tabChannels, writeFeedSearch, type FeedState } from "../lib/feedQuery.ts";
import { EXPOSURE_DWELL_MS, EXPOSURE_VISIBLE_THRESHOLD, createDwellExposureTracker } from "../lib/exposureObserver.ts";
import { configurationBase, configurationScope, isHighlightTab, meUrl, readMeSection, readSearchState, readTab, readWorkspaceScope, resolveNavigationRoute, searchUrl, tabUrl, type MeSection, type Tab, type WorkspaceScope } from "../lib/navigation.ts";
import { guestAddBlock, guestBatch, guestBlocks, guestPatch, importGuestToAccount, selectGuestItems, readGuest, writeGuest, useBootstrap, type GuestState } from "../lib/session.ts";
import { closedCount, guestIdsParam, guestVisibleTotal, staleHiddenIds } from "../lib/guestFilter.ts";
import { shouldShowLoginWall } from "../lib/loginWall.ts";
import { tourSteps, type TourCloseReason } from "../lib/tour.ts";
import { DEFAULT_CHANNELS, FIXED_VIEW_KEYS, KIND_LABEL, KIND_ORDER, OBTAIN_HINT, OBTAIN_LABEL, SOURCE_GROUPS, categoriesForPreset, categoryLabelForPreset, formatInterval, groupOfSource, visibleChannels, type ChannelConfig, type ChannelLoadStatus } from "../lib/sources.ts";
import type { CommandItem } from "../components/CommandPalette.tsx";
import type { FilterKey } from "../components/ActiveFilters.tsx";
import type { AiPayload, BlockPreset, BlockRule, FeedPersonalMeta, HotReport, HotScope, Item, PushLogItem, PushPayload, PushPreview, PushSettings, Run, Source, Stats, Subscription } from "../types.ts";

function useApi<T>(url: string | null, scope = "", withAdminAuth = false): { data: T | null; loading: boolean; error: string | null; reload: () => void; update: (updater: (current: T | null) => T | null) => void } {
  const [data, setData] = useState<T | null>(null);
  const [loading, setLoading] = useState(Boolean(url));
  const [error, setError] = useState<string | null>(null);
  const [nonce, setNonce] = useState(0);
  const [loadedKey, setLoadedKey] = useState("");
  const key = (url ?? "") + ":" + scope;
  const update = useCallback((updater: (current: T | null) => T | null) => {
    setData(updater);
    setLoadedKey(key);
  }, [key]);
  const reload = useCallback(() => setNonce((n) => n + 1), []);

  useEffect(() => {
    if (!url) {
      setData(null);
      setError(null);
      setLoading(false);
      return;
    }
    const ac = new AbortController();
    setLoading(true);
    const adminHeaders = adminReadHeaders(withAdminAuth);
    fetch(url, {
      signal: ac.signal,
      cache: nonce > 0 ? "no-cache" : "default",
      ...(adminHeaders ? { headers: adminHeaders } : {}),
    })
      .then(async (r) => {
        if (!r.ok) {
          const body = await r.json().catch(() => ({})) as { error?: string };
          throw new Error(body.error ?? `${r.status} ${r.statusText}`);
        }
        return (await r.json()) as T;
      })
      .then((d) => {
        if (!ac.signal.aborted) { setData(d); setLoadedKey(key); setError(null); }
      })
      .catch((e: unknown) => {
        if (ac.signal.aborted) return;
        setLoadedKey(key);
        setData(null);
        setError(String(e));
      })
      .finally(() => { if (!ac.signal.aborted) setLoading(false); });
    return () => ac.abort();
  }, [url, nonce, key, withAdminAuth]);

  return { data: url && loadedKey === key ? data : null, loading: Boolean(url) && (loading || loadedKey !== key), error: url && loadedKey === key ? error : null, reload, update };
}

export function useFeedController() {
  const [tab, setTab] = useState<Tab>(() => readTab(typeof location === "undefined" ? "" : location.hash));
  const [meSection, setMeSection] = useState<MeSection>(() => readMeSection(typeof location === "undefined" ? "" : location.hash));
  const [sourceDrawerOpen, setSourceDrawerOpen] = useState(false);
  // 首屏读取不解析未知 preset：频道配置回来之前，自定义频道不能被回落成第一个可见频道，
  // 否则回落值会写进 state 与地址栏，刷新后就永久丢了（见下方 feedReady 的整份重读）。
  const [initialFeed] = useState(() => readFeedState(typeof location === "undefined" ? "" : location.search, DEFAULT_CHANNELS, { resolveUnknownPreset: false }));
  // 首访回落只看初始地址栏是否显式带 preset（之后地址栏会被同步写入默认 preset）。
  const [initialPresetExplicit] = useState(() => typeof location !== "undefined" && new URLSearchParams(location.search).has("preset"));
  const fallbackPresetTriedRef = useRef(false);
  // 频道配置（站点设置里可改标签/收录分类/顺序/显隐）：运行时数据，拿不到之前不进就绪态
  const [channels, setChannels] = useState<ChannelConfig[]>(DEFAULT_CHANNELS);
  const [defaultChannels, setDefaultChannels] = useState<ChannelConfig[]>(DEFAULT_CHANNELS);
  const [channelsVersion, setChannelsVersion] = useState(0);
  /** 存储里的频道配置坏了的具体原因（仅管理员可见，见 /api/taxonomy 的 channelsError）。 */
  const [channelsConfigError, setChannelsConfigError] = useState<string | null>(null);
  const [channelsStatus, setChannelsStatus] = useState<ChannelLoadStatus>("loading");
  const [channelsNonce, setChannelsNonce] = useState(0);
  /** 地址栏是否已按运行时频道重读过：取数与写地址栏都要等它，见 feedStateReady。 */
  const [feedSynced, setFeedSynced] = useState(false);
  /** `since` 的锚点：进入页面固定一次，手动刷新时才更新（见 buildFeedQuery / S5）。 */
  const [feedAnchor, setFeedAnchor] = useState(() => Date.now());
  const feedReady = feedStateReady(channelsStatus, feedSynced);
  const [workspaceScope, setWorkspaceScope] = useState<WorkspaceScope>(() => getToken() ? "site" : readWorkspaceScope(typeof location === "undefined" ? "" : location.search));
  const [detail, setDetail] = useState<Item | null>(null);
  const [quickBlock, setQuickBlock] = useState<Item | null>(null);
  const [cmdOpen, setCmdOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  const [activeIndex, setActiveIndex] = useState(-1);
  // 合并组展开：记录展开的条目 id 与其同福利的其他来源
  const [relatedOpen, setRelatedOpen] = useState<number | null>(null);
  const [relatedMap, setRelatedMap] = useState<Record<number, (Item & { sourceName?: string })[]>>({});
  const [toast, setToast] = useState<string | null>(null);
  const toastTimer = useRef<number | null>(null);
  const mobileNavRef = useRef<HTMLElement | null>(null);
  const channelRef = useRef<HTMLDivElement | null>(null);
  const [channelScroll, setChannelScroll] = useState({ left: false, right: false });
  const syncChannelScroll = useCallback(() => {
    const element = channelRef.current;
    if (!element) return;
    const left = element.scrollLeft > 2, right = element.scrollLeft + element.clientWidth < element.scrollWidth - 2;
    setChannelScroll((current) => current.left === left && current.right === right ? current : { left, right });
  }, []);
  // 展开合并组时按需拉取其他来源报道（同一 title_key 的兄弟条目）
  useEffect(() => {
    const id = relatedOpen;
    if (!id || relatedMap[id]) return;
    let alive = true;
    fetch(`/api/items/${id}/related`, { headers: { accept: "application/json" } })
      .then((r) => { if (!r.ok) throw new Error(t("关联来源加载失败")); return r.json(); })
      .then((d: { items?: (Item & { sourceName?: string })[] }) => {
        if (alive && Array.isArray(d.items)) setRelatedMap((m) => ({ ...m, [id]: d.items! }));
      })
      .catch(() => {
        if (alive) { setRelatedOpen(null); setToast(t("关联来源加载失败，请稍后重试")); }
      });
    return () => { alive = false; };
  }, [relatedOpen, relatedMap]);
  // 服务端是否启用管理密码（决定是否拦截管理区）
  const [authChecked, setAuthChecked] = useState(false);
  const [protectedMode, setProtectedMode] = useState(false);
  const [adminEntryAllowed, setAdminEntryAllowed] = useState(true);
  const [adminAuthed, setAdminAuthed] = useState(false);
  useEffect(() => {
    fetch("/api/auth/check")
      .then((r) => r.json())
      .then(async (j: { protected?: boolean; isAdmin?: boolean; adminHostAllowed?: boolean }) => {
        const prot = Boolean(j.protected);
        const hostAllowed = j.adminHostAllowed !== false;
        setProtectedMode(prot);
        setAdminEntryAllowed(hostAllowed);
        let isAdmin = Boolean(j.isAdmin);
        const token = getToken();
        if (prot && !isAdmin && hostAllowed && token) {
          isAdmin = await verifyToken(token).catch(() => false);
        }
        setAdminAuthed(isAdmin);
      })
      .catch(() => undefined)
      .finally(() => setAuthChecked(true));
  }, []);
  const adminReady = authChecked && adminAuthed;
  // 管理凭据一生效就落到全站作用范围：管理区里的订阅/屏蔽词/推送都是站级写入
  useEffect(() => { if (adminAuthed) setWorkspaceScope("site"); }, [adminAuthed]);

  const applyChannels = useCallback((data: ChannelsPayload) => {
    setChannels(data.channels);
    if (data.defaultChannels) setDefaultChannels(data.defaultChannels);
    setChannelsVersion(data.version);
    setChannelsConfigError(data.error);
    setChannelsStatus("ready");
  }, []);

  /**
   * 运行时频道来自 /api/taxonomy（公开只读）。拿不到就不进就绪态：
   * 拿出厂频道冒充运行时配置会让列表按错误口径取数，面板保存还会把服务端配置整份覆盖。
   */
  useEffect(() => {
    const ac = new AbortController();
    // 每次（重新）取配置都要作废地址栏那份校验结果：R3 —— 另一个页面可能已经删了这个频道，
    // 旧的 preset 必须在新配置到手后重新归一化，不能沿用上次的「已校验」标记直接放行。
    setFeedSynced(false);
    setChannelsStatus("loading");
    void fetchChannelsBounded(ac.signal).then((data) => {
      if (ac.signal.aborted) return;
      if (!data) { setChannelsStatus("error"); return; }
      applyChannels(data);
    }).catch(() => {
      if (!ac.signal.aborted) setChannelsStatus("error");
    });
    return () => ac.abort();
  }, [channelsNonce, applyChannels]);

  const retryChannels = useCallback(() => setChannelsNonce((n) => n + 1), []);

  /**
   * 面板的「重新加载」与保存冲突（409）都走这里：无条件重读服务端配置。
   * 必须**先**进 loading 态：留在 ready 时，地址栏重读 effect 会拿旧配置当场把 `feedSynced` 置回 true，
   * 于是又基于旧配置发一轮请求，等新配置到达时反而不再重读（S3）。
   */
  const reloadChannels = useCallback(async (): Promise<{ channels: ChannelConfig[]; version: number } | null> => {
    setFeedSynced(false);
    setChannelsStatus("loading");
    const data = await fetchChannelsBounded();
    if (!data) { setChannelsStatus("error"); return null; }
    applyChannels(data);
    return { channels: data.channels, version: data.version };
  }, [applyChannels]);

  // 可见频道 = 顶部 tab。label 走 t()，所以出厂标签会跟随界面语言；自定义标签原样显示
  const channelTabs = useMemo<Preset[]>(
    // 配置加载失败时不给频道 tab（不冒用出厂频道），只留固定视图
    () => visibleChannels(tabChannels(channelsStatus, channels)).map((ch) => ({ key: ch.key, label: t(ch.label), icon: iconFor(ch.key) })),
    [channelsStatus, channels],
  );

  const boot = useBootstrap();
  const bootData = boot.data;
  useEffect(() => { boot.reload(); }, [adminAuthed, boot.reload]);
  useEffect(() => {
    const expire = () => setAdminAuthed(false);
    window.addEventListener(ADMIN_AUTH_EVENT, expire);
    return () => window.removeEventListener(ADMIN_AUTH_EVENT, expire);
  }, []);
  const me = bootData?.user ?? null;
  // 空态里只有「频道名」需要查表，和侧栏的次要视图共用同一份清单
  const presets = useMemo<Preset[]>(() => [...channelTabs, ...SECONDARY_VIEWS], [channelTabs]);
  useEffect(() => {
    const nav = mobileNavRef.current;
    if (!nav || window.matchMedia("(min-width: 1024px)").matches) return;
    const selected = nav.querySelector<HTMLElement>(`[data-tab="${tab}"]`);
    if (!selected) return;
    const bounds = nav.getBoundingClientRect(), item = selected.getBoundingClientRect();
    if (item.left < bounds.left) nav.scrollLeft -= bounds.left - item.left;
    else if (item.right > bounds.right) nav.scrollLeft += item.right - bounds.right;
  }, [tab, me?.id, adminReady]);
  const isPublicSite = bootData?.siteMode === "public";
  // 登录墙分两层判断，别合并成一个布尔：
  // · wallMode = 数据闸门。登录墙生效期间一个数据请求都不发（连管理入口页后面的列表也不发）。
  // · wallScreen = 首屏短路。默认连工作台都不渲染，唯一例外是当前就在管理入口（#admin）——
  //   那是 ADMIN_TOKEN 的地盘，不该被成员登录墙挡住。判定拆到 lib/loginWall.ts，便于测试。
  const wallMode = Boolean(bootData?.loginRequired && !me && !bootData.isAdmin);
  const wallScreen = shouldShowLoginWall({
    loginRequired: Boolean(bootData?.loginRequired),
    // 已用 ADMIN_TOKEN 通过管理校验的身份也算「进来了」：服务端同样按 isAdmin 放行
    signedIn: Boolean(me) || Boolean(bootData?.isAdmin),
    adminEntry: tab === "admin",
  });
  // 公开站对游客隐藏的分类（/api/site/bootstrap 下发）：空态说明不再硬编码 preset === "pan"
  const guestHidden = bootData?.guestHiddenCategories ?? [];
  const [authOpen, setAuthOpen] = useState(false);
  const [authHash, setAuthHash] = useState<string | null>(null);
  const [welcomeOpen, setWelcomeOpen] = useState(false);
  const [rssOpen, setRssOpen] = useState(false);
  /** 首次部署的聚光灯导览（独立于入站公告，见 lib/tour.ts） */
  const [tourOpen, setTourOpen] = useState(false);
  const [guest, setGuest] = useState<GuestState>(() => readGuest());

  // 公开站未登录时，个人状态全部落 localStorage；登录后用 /api/me/* 云同步
  const guestMode = isPublicSite && !me;
  // 点赞与个性化重排共用同一份可用性判定（见 lib/feedQuery.ts）：
  // 公开站要求登录，自建站未配密码时恒可用（个人状态就存在 items 全局列上）；
  // 自建站**配了 ADMIN_TOKEN 但还没解锁**时 /api/self 会 401，此时置灰并给提示，
  // 而不是让按钮亮着、点了必然失败（审查 R3-P2-4）。
  // 开了登录的自建站上，匿名访客的个人状态「写了也读不回」（服务端 401，见 routes.ts 的 /api/self 分支），
  // 所以同样置灰 —— 写和读必须是同一个身份（审查必改第 6 条）。
  const adminGateActive = !isPublicSite && Boolean(bootData?.adminConfigured) && !adminReady && !me;
  const personalStateReady = personalStateAvailable(isPublicSite, Boolean(me), adminGateActive, Boolean(bootData?.loginEnabled));
  const personalSuspended = Boolean(me && bootData && !bootData.loginEnabled && bootData.suspendUserSessionsOnClose);
  const canLike = personalStateReady;
  const canPersonalize = personalStateReady;
  const syncGuest = useCallback(() => setGuest(readGuest()), []);



  // 「使用说明」→ 开始界面导览：只由用户手动触发，不自动弹出
  useEffect(() => {
    const start = () => setTourOpen(true);
    window.addEventListener("radar-start-tour", start);
    return () => window.removeEventListener("radar-start-tour", start);
  }, []);


  // OAuth 回跳带 #invite-required / #login-* 时自动开登录弹窗并显示对应错误
  useEffect(() => {
    const h = location.hash.replace("#", "");
    if (!h) return;
    if (h === "invite-required" || h.startsWith("login-") || h.startsWith("register-") || h === "invite-invalid" || h === "quota-full") {
      setAuthHash(h);
      setAuthOpen(true);
    }
  }, []);

  const closeWelcome = useCallback(() => {
    setWelcomeOpen(false);
  }, []);

  const closeTour = useCallback((_reason: TourCloseReason) => {
    setTourOpen(false);
  }, []);

  const tourStepList = useMemo(() => tourSteps({ loggedIn: Boolean(me), admin: adminReady }), [adminReady, me]);

  const logout = useCallback(async () => {
    try {
      const response = await fetch("/api/auth/logout", { method: "POST" });
      if (!response.ok) { setToast(t("退出失败，请重试")); return; }
      setTab("feed");
      setDetail(null);
      boot.reload();
    } catch { setToast(t("网络异常，退出未完成，请重试")); }
  }, [boot]);

  const [search, setSearch] = useState(initialFeed.search);
  const [debounced, setDebounced] = useState(initialFeed.search.trim());
  const [source, setSource] = useState(initialFeed.source);
  const [categories, setCategories] = useState<string[]>(initialFeed.categories);
  const [catOpen, setCatOpen] = useState(false);
  const catRef = useRef<HTMLDivElement | null>(null);
  const [lang, setLang] = useState<"all" | "zh" | "en">(initialFeed.lang);
  const [sort, setSort] = useState(initialFeed.sort);
  const [range, setRange] = useState(initialFeed.range);
  const [priceCap, setPriceCap] = useState(initialFeed.priceCap);
  const [minScore, setMinScore] = useState(initialFeed.minScore);
  const [obtain, setObtain] = useState(initialFeed.obtain);
  const [kindFilter, setKindFilter] = useState(initialFeed.kindFilter);
  const [preset, setPreset] = useState(initialFeed.preset);
  const [viewMode, setViewMode] = useState<"compact" | "grid2" | "grid3">(() => {
    if (typeof localStorage === "undefined") return "compact";
    const saved = localStorage.getItem("radar_view_mode");
    return saved === "grid2" || saved === "grid3" || saved === "compact" ? saved : "compact";
  });
  const [showRowSummary, setShowRowSummary] = useState(() => {
    try { return localStorage.getItem("radar_row_summary") === "true"; } catch { return false; }
  });
  const toggleRowSummary = () => {
    setShowRowSummary((current) => {
      const next = !current;
      try { localStorage.setItem("radar_row_summary", String(next)); } catch { /* optional preference */ }
      return next;
    });
  };
  // P1 个性化排序（实验）：开关只存本机。是否真的发 personal=1 由 personalStateAvailable 决定
  // （公开站要求登录；自建站恒可用，个人状态存在 items 全局列上）。
  const [personalSort, setPersonalSort] = useState(() => {
    try { return localStorage.getItem("radar_personal_sort") === "true"; } catch { return false; }
  });
  const [prefsOpen, setPrefsOpen] = useState(false);
  const togglePersonalSort = () => {
    setPersonalSort((current) => {
      const next = !current;
      try { localStorage.setItem("radar_personal_sort", String(next)); } catch { /* optional preference */ }
      return next;
    });
  };
  const updateViewMode = useCallback((m: "compact" | "grid2" | "grid3") => {
    setViewMode(m);
    try {
      localStorage.setItem("radar_view_mode", m);
    } catch {
      /* ignore */
    }
  }, []);
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>({});
  const [showAllSources, setShowAllSources] = useState(false);
  const [unreadOnly, setUnreadOnly] = useState(initialFeed.unreadOnly);
  /** 移动端：顶部筛选面板（含快捷视图、数据源与筛选条）展开态 */
  const [mobileFilterBar, setMobileFilterBar] = useState(false);
  const [advancedFilters, setAdvancedFilters] = useState(false);
  const searchRef = useRef<HTMLInputElement | null>(null);
  /** 外部检索页的入口状态：从搜索框跳过去时带上了当前关键词 */
  const [searchSeed, setSearchSeed] = useState<{ q: string; sources: string[] }>(() =>
    readSearchState(typeof location === "undefined" ? "" : location.hash),
  );

  useEffect(() => {
    const onSlash = (e: KeyboardEvent) => {
      if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || (e.target as HTMLElement | null)?.isContentEditable) return;
      if (cmdOpen || shortcutsOpen || detail || quickBlock || welcomeOpen || authOpen || rssOpen || tourOpen || sourceDrawerOpen || prefsOpen) return;
      e.preventDefault();
      searchRef.current?.focus();
    };
    window.addEventListener("keydown", onSlash);
    return () => window.removeEventListener("keydown", onSlash);
  }, [authOpen, cmdOpen, detail, prefsOpen, quickBlock, rssOpen, shortcutsOpen, sourceDrawerOpen, tourOpen, welcomeOpen]);
  const notify = useCallback((msg: string) => {
    setToast(msg);
    if (toastTimer.current) window.clearTimeout(toastTimer.current);
    toastTimer.current = window.setTimeout(() => setToast(null), 1900);
  }, []);

  const copyCode = useCallback(
    async (code: string) => {
      try {
        if (!navigator.clipboard) throw new Error("clipboard unavailable");
        await navigator.clipboard.writeText(code);
        notify(t("已复制兑换码 {code}", { code }));
      } catch { notify(t("复制失败，请手动选择兑换码复制")); }
    },
    [notify],
  );


  useEffect(() => {
    if (typeof location === "undefined") return;
    const sp = new URLSearchParams(location.search);
    const site = sp.get("login_ok");
    if (!site) return;
    sp.delete("login_ok");
    const nextSearch = sp.toString();
    history.replaceState(null, "", location.pathname + (nextSearch ? "?" + nextSearch : "") + "#ops");
    setTab("ops");
    notify(t("已完成 {site} 登录并回传公开福利（Cookie 仅留本机）", { site }));
  }, [notify]);

  const [, bumpNames] = useState(0);
  useEffect(() => {
    fetch("/api/sources")
      .then((r) => r.json())
      .then((d: { sources: { id: string; name: string }[] }) => {
        const m: Record<string, string> = { ...SOURCE_LABEL };
        for (const s of d.sources) if (s.name) m[s.id] = s.name;
        setSourceNames(m);
        bumpNames((n) => n + 1);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(search.trim()), 300);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    if (!catOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (catRef.current && !catRef.current.contains(e.target as Node)) setCatOpen(false);
    };
    const onEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setCatOpen(false); catRef.current?.querySelector<HTMLButtonElement>("button")?.focus();
    };
    document.addEventListener("mousedown", onDoc); document.addEventListener("keydown", onEscape);
    return () => { document.removeEventListener("mousedown", onDoc); document.removeEventListener("keydown", onEscape); };
  }, [catOpen]);

  const feedState = useMemo<FeedState>(() => ({
    preset, search: debounced, source, categories, lang, sort, range, priceCap, minScore, obtain, kindFilter, unreadOnly,
  }), [preset, debounced, source, categories, lang, sort, range, priceCap, minScore, obtain, kindFilter, unreadOnly]);
  // 请求口径：配置加载失败时把频道 preset 降到「全部收录」（固定视图不需要频道配置）。
  // state 与地址栏仍保留原 preset，配置恢复后再校验，见 requestPreset。
  const requestFeed = useMemo<FeedState>(() => {
    const next = requestPreset(channelsStatus, feedState.preset);
    return next === feedState.preset ? feedState : { ...feedState, preset: next };
  }, [channelsStatus, feedState]);
  // 时间锚点：`since` 只在进入页面 / 手动刷新时取一次，不跟着渲染时刻变（S5）。
  // 否则每次渲染查询串都不同，useApi 会一直被「新 URL」触发重发。
  const query = useMemo(() => buildFeedQuery(requestFeed, feedAnchor, channels), [requestFeed, feedAnchor, channels]);
  const statsQuery = useMemo(() => buildStatsQuery(query), [query]);
  const policyLabels = useMemo(() => feedPolicyLabels(query), [query]);
  useEffect(() => {
    const frame = requestAnimationFrame(syncChannelScroll);
    window.addEventListener("resize", syncChannelScroll);
    return () => { cancelAnimationFrame(frame); window.removeEventListener("resize", syncChannelScroll); };
  }, [tab, preset, channelTabs.length, syncChannelScroll]);

  /**
   * 把候选频道 key 归一到「当前可见频道」：热点页等入口硬编码的 key 可能在站点设置里被隐藏或删除，
   * 落在一个不存在的 preset 上时服务端既不注入默认值也不注入排除，列表会退化成全站流（含过期、
   * 已判拒条目），顶部还没有任何 tab 高亮。隐藏/删除后回落到第一个可见频道。
   */
  const resolveChannelKey = useCallback((candidate: string) => {
    const visible = visibleChannels(channels).map((ch) => ch.key);
    if (visible.includes(candidate)) return candidate;
    if ((FIXED_VIEW_KEYS as readonly string[]).includes(candidate)) return candidate;
    return visible[0] ?? "all";
  }, [channels]);
  /**
   * 切频道 / 切视图。用户点 tab 时顺带把「随频道变化」的筛选复位成默认值；
   * `keepFilters` 给自动回落用（当前频道被删/隐藏）：那条路径只该改 preset，不能动用户的筛选（S4）。
   */
  const switchPreset = useCallback((nextKey: string, options: { keepFilters?: boolean } = {}) => {
    const next = filtersAfterPresetSwitch(feedState, nextKey, channels, options.keepFilters);
    setPreset(nextKey);
    if (next.kindFilter !== undefined) setKindFilter(next.kindFilter);
    if (next.obtain !== undefined) setObtain(next.obtain);
    if (next.priceCap !== undefined) setPriceCap(next.priceCap);
    if (next.categories !== undefined) setCategories(next.categories);
  }, [feedState, channels]);

  const activeFilterCount = countAdditionalFilters(feedState);

  const resetFilters = useCallback(() => {
    setSource("");
    setCategories([]);
    setLang("all");
    setSearch("");
    setDebounced("");
    setMinScore("all");
    setUnreadOnly(false);
    setKindFilter("auto");
    setPriceCap("auto");
    setObtain("auto");
    setRange("auto");
    setSort("newest");
  }, []);
  const removeFilter = useCallback((key: FilterKey, value?: string) => {
    if (key === "search") { setSearch(""); setDebounced(""); }
    else if (key === "category") { if (value) setCategories((cur) => cur.filter((c) => c !== value)); }
    else if (key === "source") setSource("");
    else if (key === "lang") setLang("all");
    else if (key === "price") setPriceCap("auto");
    else if (key === "obtain") setObtain("auto");
    else if (key === "range") setRange("auto");
    else if (key === "score") setMinScore("all");
    else if (key === "kind") setKindFilter("auto");
    else if (key === "unread") setUnreadOnly(false);
  }, []);
  const identityScope = `${me?.id ?? "guest"}:${adminReady}`;
  // 频道配置没回来之前不取数：未知/过期的 preset 交给服务端会退化成全站流，见 feedStateReady。
    const stats = useApi<Stats>(feedReady && !wallMode ? (statsQuery ? `/api/stats?${statsQuery}` : "/api/stats") : null, identityScope, adminReady);
  // 游客态「已关闭 / 已收藏」两个固定视图由服务端按 ids 返回：ids 的截断口径收在 lib/guestFilter.ts，
  // 与下面「已关闭 N」那次探针请求共用同一批 id，否则计数和列表用的不是同一批数据。
  const guestIds = guestMode && (preset === "starred" || preset === "hidden")
    ? `&ids=${guestIdsParam(preset === "starred" ? guest.starred : guest.hidden)}` : "";
  // 用请求口径（降级时是固定视图）而不是 state 里的频道 preset
  // 用请求口径（降级时是固定视图）而不是 state 里的频道 preset；query 是 memo 化的，
  // 不能在这里重新 buildFeedQuery —— 那会让 since 每次渲染都变、请求串持续触发重发（S5）。
  // 两边合并：上游的登录墙门禁（feedReady && !wallMode）+ 本分支的可用性判定（canPersonalize）。
  // canPersonalize 在公开站等价于 Boolean(me)，自建站恒为真 —— 否则自建站永远不发 personal=1。
  const items = useApi<{ total: number; items: Item[]; personal?: FeedPersonalMeta }>(feedItemsUrl(feedReady && !wallMode, query, guestIds + personalizeQueryFlag(sort, personalSort, canPersonalize)), identityScope, adminReady);
  // 「已关闭 N」与列表同源：游客态单独问一次 hidden 视图的 total —— 服务端只数 status='active'、
  // 未删除、且通过游客可见性过滤的行，而 localStorage 里的 id 是历史累积（含已下线 / 已删除的）。
  // 正在看「已关闭」时直接用列表那次请求（同一个 URL），不重复发。
  const closedProbe = useApi<{ total: number; items: Item[] }>(
    guestMode && guest.hidden.length > 0 && preset !== "hidden"
      ? `/api/items?preset=hidden&limit=1&ids=${guestIdsParam(guest.hidden)}`
      : null,
    identityScope,
  );
  const closedResolved = preset === "hidden" ? items.data : closedProbe.data;
  const closedTotal = closedCount({ localIds: guest.hidden, resolvedTotal: closedResolved?.total ?? null });
  // A workspace is explicit; administrator authentication never replaces personal settings.
  const effectiveScope = configurationScope(workspaceScope, isPublicSite, Boolean(me));
  const rulesBase = bootData ? configurationBase(workspaceScope, isPublicSite, Boolean(me), adminReady) : null;
  const pushBase = rulesBase ? rulesBase + "/push" : null;
  const canConfigure = Boolean(rulesBase);
  const configScopeKey = identityScope + ":" + effectiveScope;
  const subs = useApi<{ subscriptions: Subscription[] }>(rulesBase ? rulesBase + "/subscriptions" : null, configScopeKey);
    const sources = useApi<{ sources: Source[] }>(wallMode ? null : "/api/sources", identityScope, adminReady);
  const runs = useApi<{ runs: Run[] }>(adminReady ? "/api/runs?limit=40" : null);
  const blockRules = useApi<{ rules: BlockRule[]; totalBlocked: number; presets: BlockPreset[] }>(
    rulesBase ? rulesBase + "/block-rules" : null,
    configScopeKey,
  );
  const digests = useApi<{ digests: { date: string; created_at: string; pushed_at: string | null; kind: string; count: number }[] }>(
    "/api/digests",
  );
  const [hotHours, setHotHours] = useState(24);
  const [hotScope, setHotScope] = useState<HotScope>("all");
  const hot = useApi<HotReport>(tab === "hot" ? `/api/hot?hours=${hotHours}&scope=${hotScope}` : null);
  // 管理接口只在就绪后请求，避免公开区刷出一堆 401，也避免无密码模式卡住加载
  const push = useApi<PushPayload>(pushBase, configScopeKey);
  const ai = useApi<AiPayload>(adminReady && tab === "ai" ? "/api/ai" : null);
  const pushLogs = useApi<{ logs: PushLogItem[] }>(pushBase && tab === "push" ? pushBase + "/log?limit=40" : null, configScopeKey);
  const configurationError = tab === "rules" ? subs.error ?? blockRules.error : tab === "push" ? push.error : null;
  const configurationLoading = tab === "rules" ? subs.loading || blockRules.loading : tab === "push" ? push.loading : false;
  const [pushPreview, setPushPreview] = useState<PushPreview | null>(null);
  const [pickedDate, setPickedDate] = useState<string | null>(null);
  const activeDate = pickedDate ?? digests.data?.digests?.[0]?.date ?? null;
  const digestDetail = useApi<{
    date: string;
    text: string;
    count: number;
    created_at: string;
    pushed_at: string | null;
    items: Item[];
  }>(activeDate && tab === "digest" ? "/api/digests/" + activeDate : null);

  const [blockedPreview, setBlockedPreview] = useState<Item[] | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [detailNonce, setDetailNonce] = useState(0);
  const applyFeedState = useCallback((next: FeedState) => {
    setPreset(next.preset);
    setSearch(next.search); setDebounced(next.search.trim()); setSource(next.source);
    setCategories((current) => current.join(",") === next.categories.join(",") ? current : next.categories);
    setLang(next.lang); setSort(next.sort); setRange(next.range); setPriceCap(next.priceCap);
    setMinScore(next.minScore); setObtain(next.obtain); setKindFilter(next.kindFilter); setUnreadOnly(next.unreadOnly);
  }, []);
  const overlayEpoch = useRef(0);
  const closeOverlays = useCallback(() => {
    overlayEpoch.current += 1;
    setDetail(null); setQuickBlock(null); setCmdOpen(false); setShortcutsOpen(false); setRelatedOpen(null); setRelatedMap({});
    setPushPreview(null); setBlockedPreview(null); setCatOpen(false); setMobileFilterBar(false);
    setAuthOpen(false); setRssOpen(false); setWelcomeOpen(false); setPrefsOpen(false); setSourceDrawerOpen(false); setDetailError(null); setDetailLoading(false);
  }, []);

  // 网页端视口曝光上报（IntersectionObserver）：
  // 1) 覆盖整页全部可见条目（含第 41–100 条），仅在条目真实进入视口后入队；
  // 2) 按 identityScope + 当日缓存到 sessionStorage，避免刷新重复刷曝光；
  // 3) 仅在服务端返回 2xx 后才记入已报集合，瞬态失败回退待发队列自动重试；
  // 4) personalSuspended 维护暂停期间完全静默，不持续触发 403。
  const feedListRef = useRef<HTMLDivElement | null>(null);
  const reportedExposuresRef = useRef<Set<number>>(new Set());
  const pendingExposuresRef = useRef<Set<number>>(new Set());
  const inFlightExposuresRef = useRef<Set<number>>(new Set());
  /** 当前活跃曝光 effect 的补发调度器：旧 effect 在途请求收尾时用它把 pending 交给新 effect。 */
  const exposureFlushRef = useRef<(() => void) | null>(null);
  const exposureStorageKey = useMemo(() => {
    const day = new Date().toISOString().slice(0, 10);
    return `radar_exposures_v1:${identityScope}:${day}`;
  }, [identityScope]);
  useEffect(() => {
    const loaded = new Set<number>();
    try {
      const raw = sessionStorage.getItem(exposureStorageKey);
      if (raw) {
        const arr = JSON.parse(raw) as unknown;
        if (Array.isArray(arr)) {
          for (const n of arr) if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) loaded.add(n);
        }
      }
    } catch {
      /* 隐私模式忽略 */
    }
    reportedExposuresRef.current = loaded;
    pendingExposuresRef.current = new Set();
    inFlightExposuresRef.current = new Set();
    const onExposuresReset = () => {
      reportedExposuresRef.current = new Set();
      pendingExposuresRef.current = new Set();
      try { sessionStorage.removeItem(exposureStorageKey); } catch { /* ignore */ }
    };
    window.addEventListener("radar:exposures-reset", onExposuresReset);
    return () => window.removeEventListener("radar:exposures-reset", onExposuresReset);
  }, [exposureStorageKey]);
  useEffect(() => {
    if (tab !== "feed" || !personalStateReady || personalSuspended || preset === "starred" || preset === "hidden") return;
    const container = feedListRef.current;
    const rows = items.data?.items;
    if (!container || !rows?.length) return;

    let disposed = false;
    let timer: number | null = null;
    let retryCount = 0;
    const targetReported = reportedExposuresRef.current;
    const targetPending = pendingExposuresRef.current;
    const targetInFlight = inFlightExposuresRef.current;
    const storageKey = exposureStorageKey;
    const exposuresUrl = personalPreferencePaths(Boolean(me)).exposures;

    const persistReported = () => {
      if (reportedExposuresRef.current !== targetReported) return;
      try {
        sessionStorage.setItem(storageKey, JSON.stringify([...targetReported].slice(-500)));
      } catch {
        /* ignore */
      }
    };
    const scheduleFlush = (delayMs = 1500) => {
      if (disposed || timer !== null) return;
      timer = window.setTimeout(() => flush(false), delayMs);
    };
    // 旧 effect 的在途请求返回时可能把未确认的 batch 放回 pending，此时新 effect 已挂载但当时队列为空没排期；
    // 用这个 ref 把调度交还给当前活跃 effect，避免 batch 滞留在 inFlight 里永不重发。
    const kick = () => {
      if (!disposed && targetPending.size > 0 && targetInFlight.size === 0) scheduleFlush(0);
    };
    exposureFlushRef.current = kick;
    const flush = (keepalive = false) => {
      if (timer !== null) {
        window.clearTimeout(timer);
        timer = null;
      }
      if (targetInFlight.size > 0 || targetPending.size === 0) return;
      const batch = [...targetPending].slice(0, 200);
      for (const id of batch) {
        targetPending.delete(id);
        targetInFlight.add(id);
      }
      let succeeded = false;
      let shouldRetry = false;
      void fetch(exposuresUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ itemIds: batch, source: "web" }),
        ...(keepalive ? { keepalive: true } : {}),
      })
        .then((res) => {
          if (reportedExposuresRef.current !== targetReported) return;
          if (res.ok) {
            succeeded = true;
            retryCount = 0;
            for (const id of batch) targetReported.add(id);
            persistReported();
          } else if (res.status >= 500 || res.status === 429) {
            shouldRetry = true;
          }
        })
        .catch(() => {
          if (reportedExposuresRef.current !== targetReported) return;
          shouldRetry = true;
        })
        .finally(() => {
          for (const id of batch) targetInFlight.delete(id);
          if (reportedExposuresRef.current !== targetReported) return;
          if (!succeeded && shouldRetry) {
            for (const id of batch) if (!targetReported.has(id) && targetPending.size < 200) targetPending.add(id);
          }
          if (disposed) {
            // 旧 effect 已卸载：未确认的 batch 已回填 pending，交给当前活跃 effect 继续发。
            exposureFlushRef.current?.();
            return;
          }
          if (targetPending.size === 0) return;
          if (shouldRetry) {
            if (retryCount < 2) {
              retryCount += 1;
              scheduleFlush(retryCount * 3000);
            }
          } else {
            scheduleFlush(500);
          }
        });
    };
    const queueId = (id: number) => {
      if (disposed || !Number.isSafeInteger(id) || id <= 0) return;
      if (targetReported.has(id) || targetPending.has(id) || targetInFlight.has(id)) return;
      targetPending.add(id);
      scheduleFlush();
    };

    let cancelDwell: () => void = () => {};
    let reobserveVisible: () => void = () => {};
    const onVisibilityChange = () => {
      if (document.visibilityState === "hidden") {
        cancelDwell();
        flush(true);
      } else if (document.visibilityState === "visible") {
        reobserveVisible();
      }
    };
    const onPageHide = () => {
      cancelDwell();
      flush(true);
    };
    const onPageShow = () => {
      if (document.visibilityState !== "hidden") reobserveVisible();
    };
    document.addEventListener("visibilitychange", onVisibilityChange);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);

    // 上一个 effect 卸载时可能留下未发出的 pending（在途请求占着并发位没发出去），挂载即补一次调度。
    if (targetPending.size > 0) scheduleFlush(0);

    if (typeof IntersectionObserver === "undefined") {
      for (const it of rows) queueId(it.id);
      return () => {
        disposed = true;
        if (exposureFlushRef.current === kick) exposureFlushRef.current = null;
        document.removeEventListener("visibilitychange", onVisibilityChange);
        window.removeEventListener("pagehide", onPageHide);
        window.removeEventListener("pageshow", onPageShow);
        if (timer !== null) window.clearTimeout(timer);
        if (reportedExposuresRef.current === targetReported) flush(true);
      };
    }

    let observer: IntersectionObserver | null = null;
    // 停留防抖：条目在视口露出 ≥35% 且连续停留满 700ms 才计入有效曝光，滤除快速滑屏噪音
    const dwellTracker = createDwellExposureTracker<Element>({
      dwellMs: EXPOSURE_DWELL_MS,
      minRatio: EXPOSURE_VISIBLE_THRESHOLD,
      isAlreadyHandled: (id) => targetReported.has(id) || targetPending.has(id) || targetInFlight.has(id),
      onExpose: (id) => queueId(id),
      onStopObserving: (target) => observer?.unobserve(target),
    });
    cancelDwell = () => dwellTracker.cancelAll();
    reobserveVisible = () => {
      if (disposed || !observer) return;
      // 切后台/bfcache 恢复后露出比例未变，IntersectionObserver 不会自动重发回调；
      // 对尚未处理的节点重新 observe 以开启新一轮 700ms 停留计时。
      const currentNodes = container.querySelectorAll<HTMLElement>("[data-item-id]");
      currentNodes.forEach((node) => {
        const rawId = node.dataset.itemId;
        const id = rawId ? Number(rawId) : NaN;
        if (!Number.isSafeInteger(id) || id <= 0) return;
        if (targetReported.has(id) || targetPending.has(id) || targetInFlight.has(id)) return;
        observer!.unobserve(node);
        observer!.observe(node);
      });
    };

    observer = new IntersectionObserver(
      (entries) => {
        if (document.visibilityState === "hidden") return;
        dwellTracker.handleEntries(
          entries.map((entry) => {
            const rawId = (entry.target as HTMLElement).dataset.itemId;
            return {
              target: entry.target,
              id: rawId ? Number(rawId) : NaN,
              isIntersecting: entry.isIntersecting,
              intersectionRatio: entry.intersectionRatio,
            };
          }),
        );
      },
      { threshold: EXPOSURE_VISIBLE_THRESHOLD },
    );
    const nodes = container.querySelectorAll<HTMLElement>("[data-item-id]");
    nodes.forEach((node) => observer!.observe(node));
    return () => {
      disposed = true;
      dwellTracker.dispose();
      if (exposureFlushRef.current === kick) exposureFlushRef.current = null;
      observer?.disconnect();
      document.removeEventListener("visibilitychange", onVisibilityChange);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      if (timer !== null) window.clearTimeout(timer);
      if (reportedExposuresRef.current === targetReported) flush(true);
    };
  }, [tab, personalStateReady, personalSuspended, preset, items.data?.items, viewMode, me, exposureStorageKey]);
  const contextKey = identityScope + ":" + effectiveScope + ":" + tab;
  const previousContext = useRef(contextKey);
  useEffect(() => {
    if (previousContext.current !== contextKey) closeOverlays();
    previousContext.current = contextKey;
  }, [contextKey, closeOverlays]);

  useEffect(() => {
    const restore = () => {
      // 配置未就绪（loading / error）时只做「待定」：不按出厂频道判断 preset 是否存在——
      // 用户的自建频道这时还没认出来，回落会把它当成不存在。
      // 就绪后必须校验：已删除的旧 key 原样发给服务端，只会被当成「未知 preset」退化成全站流。
      const next = readFeedState(location.search, channels, { resolveUnknownPreset: channelsStatus === "ready" });
      const nextScope = readWorkspaceScope(location.search);
      const resolved = bootData && authChecked
        ? resolveNavigationRoute({
            hash: location.hash,
            search: location.search,
            siteMode: bootData.siteMode,
            adminReady,
            workspaceScope: nextScope,
          })
        : null;
      if (resolved) {
        if (resolved.redirectUrl) {
          const nextUrl = location.pathname + resolved.redirectUrl;
          if (nextUrl !== location.pathname + location.search + location.hash) {
            history.replaceState(history.state, "", nextUrl);
          }
        }
        setWorkspaceScope(resolved.workspaceScope ?? nextScope);
        if (resolved.meSection) setMeSection(resolved.meSection);
        setTab(resolved.tab);
      } else {
        setTab(readTab(location.hash));
        setMeSection(readMeSection(location.hash));
        setWorkspaceScope(nextScope);
      }
      setSearchSeed(readSearchState(location.hash));
      applyFeedState(next);
      closeOverlays();
    };
    window.addEventListener("popstate", restore); window.addEventListener("hashchange", restore);
    return () => { window.removeEventListener("popstate", restore); window.removeEventListener("hashchange", restore); };
  }, [closeOverlays, applyFeedState, channels, channelsStatus, bootData, authChecked, adminReady]);
  const pendingGuardTabRef = useRef<Tab | null>(null);

  // 路由守卫与旧 hash 映射：仅在 bootData 与 authChecked 都就绪后执行，避免加载期间误跳转
  useEffect(() => {
    if (typeof location === "undefined" || !bootData || !authChecked) return;
    const resolved = resolveNavigationRoute({
      hash: location.hash,
      search: location.search,
      siteMode: bootData.siteMode,
      adminReady,
      workspaceScope,
    });
    if (!resolved) return;
    if (resolved.redirectUrl) {
      const nextUrl = location.pathname + resolved.redirectUrl;
      if (nextUrl !== location.pathname + location.search + location.hash) {
        history.replaceState(history.state, "", nextUrl);
      }
    }
    if (resolved.workspaceScope && resolved.workspaceScope !== workspaceScope) {
      setWorkspaceScope(resolved.workspaceScope);
    }
    if (resolved.meSection) setMeSection(resolved.meSection);
    pendingGuardTabRef.current = resolved.tab;
    setTab(resolved.tab);
  }, [bootData, authChecked, adminReady, workspaceScope]);

  // 频道配置到达（含 409 后的重载、失败后的重试）后，先把 preset 归一化，再放开取数与地址栏同步（feedReady）。
  // 归一化规则见 resyncPreset：首页按运行时第一个可见频道，显式/手动选过的只校验是否还存在。
  // 这里**只**动 preset：首屏那次读取本来就来自 URL；而重试/重载期间用户可能已经改过分类/搜索/时间，
  // 用 URL 整份覆盖会把这段时间的改动吞掉（地址栏在 ready+synced 之前是不写的）。
  useEffect(() => {
    if (!shouldResyncUrl(channelsStatus, feedSynced)) return;
    const requested = new URLSearchParams(location.search).get("preset");
    // 加载期间 tab 仍按出厂配置渲染，用户可能已经点过一个频道：那也算显式选择，不能被「首页默认」覆盖。
    const nextPreset = resyncPreset(preset, requested, channels, preset !== initialFeed.preset);
    if (nextPreset !== preset) setPreset(nextPreset);
    setFeedSynced(true);
  }, [channelsStatus, channels, feedSynced, preset, initialFeed.preset]);

  useEffect(() => {
    // 只在真正拿到运行时配置、并且地址栏已按它重读、且路由守卫已就绪后才回写地址栏：
    // 否则 /#appearance、/#users 等旧 hash 在等待 bootstrap 时会被提早回写成 #feed 清掉。
    if (channelsStatus !== "ready" || !feedSynced || !bootData || !authChecked) return;
    if (pendingGuardTabRef.current !== null) {
      if (pendingGuardTabRef.current !== tab) return;
      pendingGuardTabRef.current = null;
    }
    const p = new URLSearchParams(writeFeedSearch(location.search, feedState));
    if (workspaceScope === "site") p.set("workspace", "site"); else p.delete("workspace");
    const search = p.toString();
    const queryPrefix = search ? "?" + search : "";
    const url =
      tab === "me"
        ? meUrl(location.pathname, queryPrefix, meSection)
        : tab === "search"
          ? searchUrl(location.pathname, queryPrefix, searchSeed.q, searchSeed.sources)
          : tabUrl(location.pathname, queryPrefix, tab);
    if (url !== location.pathname + location.search + location.hash) history.replaceState(history.state, "", url);
  }, [feedState, tab, meSection, searchSeed.q, searchSeed.sources, workspaceScope, channelsStatus, feedSynced, bootData, authChecked]);
  const detailId = detail?.id;
  // 与列表口径（personalizeQueryFlag）保持一致：仅在「高分 + 个性化排序」生效且未暂停个人功能时请求加权分，
  // 避免 sort=newest 下列表显示原分、点开详情后闪烁跳出加权分且用户无法在菜单里关闭开关。
  const detailPersonalSuffix = canPersonalize && !personalSuspended && personalSort && sort === "score" ? "?personal=1" : "";
  useEffect(() => {
    if (!detailId) return;
    const ac = new AbortController();
    setDetailLoading(true); setDetailError(null);
    const detailHeaders = adminItemReadHeaders(adminReady, detail?.status);
    fetch(`/api/items/${detailId}${detailPersonalSuffix}`, {
      signal: ac.signal,
      // 待复核等非 active 条目的详情只对管理员开放：公开 GET 默认不带 Bearer，管理员打开时显式附带。
      ...(detailHeaders ? { headers: detailHeaders } : {}),
    }).then(async (res) => {
      if (!res.ok) throw new Error(t("详情加载失败，请重试"));
      return await res.json() as Item;
    }).then((full) => {
      if (!ac.signal.aborted) {
        setDetail((current) =>
          current?.id === detailId
            ? { ...current, personalScore: undefined, personalMultiplier: undefined, ...full }
            : current,
        );
      }
    }).catch((err: unknown) => { if (!ac.signal.aborted) setDetailError(String(err)); })
      .finally(() => { if (!ac.signal.aborted) setDetailLoading(false); });
    return () => ac.abort();
  }, [detailId, detailNonce, detailPersonalSuffix, adminReady, detail?.status]);

  const patch = useCallback(
    async (id: number, body: Record<string, unknown>) => {
      if (!bootData) { notify(t("站点配置加载中，请稍后重试")); return; }
      // 公开站未登录：只改本机 localStorage，不发请求，谁也不影响
      if (guestMode) {
        guestPatch(id, body as { starred?: boolean; read?: boolean; status?: string });
        syncGuest();
        // 关闭只在 localStorage 里生效：列表行会立刻消失，但如果没有一句话，
        // 用户只会看到「点完像没反应」（冒烟验收第 1 条）。恢复同理，给一条反向提示。
        if (body.status === "ignored") notify(t("已关闭，可在「已关闭」里找回"));
        else if (body.status === "active") notify(t("已恢复到列表"));
        if (detail && detail.id === id) {
          const next = readGuest();
          setDetail({
            ...detail,
            starred: next.starred.includes(id),
            read: next.read.includes(id),
          });
        }
        return;
      }
      // 自建站配了 ADMIN_TOKEN 且还没解锁：/api/self 必回 401。直接给一句能执行的提示，
      // 而不是让用户点完看到一条「个人状态写入口需要管理密码」的原始报错（审查 R3-P2-4）。
      if (adminGateActive) {
        notify(t("个人功能需要解锁管理区后才能使用（本站在自建模式下配置了管理员密码）"));
        return;
      }
      // 必改第 6 条：开了登录的自建站上匿名访客不是站长本人 —— 服务端会 401，读侧也会清零。
      // 这里先拦一句（而不是发出一次注定失败的请求），提示必须能执行：登录或关掉登录开关。
      if (!personalStateReady) {
        notify(t("本站已开启登录：请先登录再使用个人功能"));
        return;
      }
      // 写入落点必须与「读」一致，规则收在 lib/feedQuery.ts 里以便测试。
      const url = personalStateWritePath(Boolean(me)).item(id);
      try {
      const res = await fetch(url, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        notify(err.error ?? t("操作失败"));
        return;
      }
      items.reload();
      stats.reload();
      // 每日精选页是**另一份数据源**（GET /api/digests/:date），与列表互不联动：
      // 不在这里一起刷，日报页点完赞图标永远不变，用户会以为没点上（P1-7）。
      // 只有当前在日报页时才真的发请求（用户不在该 tab 时 url 为 null，reload 只会推高 nonce）。
      if (tab === "digest") digestDetail.reload();
      if (detail && detail.id === id) {
        const detailHeaders = adminReadHeaders(adminReady);
        const detailRes = await fetch(`/api/items/${id}${detailPersonalSuffix}`, detailHeaders ? { headers: detailHeaders } : undefined);
        if (detailRes.ok) {
          const next = (await detailRes.json()) as Item;
          setDetail((current) =>
            current?.id === id
              ? { ...current, personalScore: undefined, personalMultiplier: undefined, ...next }
              : current,
          );
        }
      }
      } catch {
        notify(t("网络异常，操作未完成"));
      }
    },
    [items, stats, detail, guestMode, me, syncGuest, notify, bootData, digestDetail, tab, adminGateActive, personalStateReady, detailPersonalSuffix, adminReady],
  );

  const addRule = useCallback(
    async (pattern: string, mode: "keyword" | "regex", scope: string) => {
      // 公开站：登录用户写自己的规则，访客写本机 localStorage
      if (guestMode) {
        guestAddBlock(pattern);
        syncGuest();
        notify(t("已屏蔽，命中这条的条目不再显示"));
        items.reload();
        return;
      }
      const ruleUrl = rulesBase + "/block-rules";
      let res: Response;
      try {
        res = await fetch(ruleUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ pattern, mode, scope }),
        });
      } catch {
        notify(t("网络异常，操作未完成"));
        return;
      }
      if (!res.ok) {
        const err = (await res.json().catch(() => ({}))) as { error?: string };
        notify(err.error ?? t("添加失败"));
        throw new Error(err.error ?? t("添加失败"));
      }
      notify(t("已屏蔽「{pattern}」", { pattern }));
      blockRules.reload();
      items.reload();
      stats.reload();
      setBlockedPreview(null);
      setRelatedMap({});
    },
    [blockRules, items, stats, notify, guestMode, rulesBase, syncGuest],
  );

  const quickBlockAdd = useCallback(
    async (pattern: string, scope: string) => {
      await addRule(pattern, "keyword", scope);
    },
    [addRule],
  );

  const addSubscription = useCallback(
    async (kw: string) => {
      if (guestMode) {
        notify(t("登录后才能订阅关键词（访客偏好只存在本机）"));
        return;
      }
      const res = await fetch(rulesBase + "/subscriptions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ keyword: kw }),
      });
      if (!res.ok) { notify(((await res.json()) as { error?: string }).error ?? t("订阅失败")); throw new Error(t("订阅失败")); }
      subs.reload();
      items.reload();
      notify(t("已订阅「{kw}」", { kw }));
    },
    [subs, items, notify, guestMode, rulesBase],
  );

  const removeSubscription = useCallback(
    async (id: number) => {
      const res = await fetch(rulesBase + "/subscriptions/" + id, { method: "DELETE" });
      if (!res.ok) { notify(t("删除关注词失败")); return; }
      subs.reload();
      items.reload();
    },
    [subs, items, rulesBase, notify],
  );

  const refreshAll = useCallback(() => {
    // 手动刷新是「明确的时间边界」：把 since 锚点推到现在，之后同一筛选下的请求串才会变一次
    setFeedAnchor(Date.now());
    items.reload();
    stats.reload();
    sources.reload();
    runs.reload();
    blockRules.reload();
    setRelatedMap({});
  }, [items, stats, sources, runs, blockRules]);

  const markVisibleRead = useCallback(async () => {
    const page = guestMode ? selectGuestItems(items.data?.items ?? [], guest, preset, unreadOnly) : items.data?.items ?? [];
    const unreadIds = page.filter((i) => !i.read).map((i) => i.id);
    if (!unreadIds.length) return;
    if (guestMode) {
      guestBatch(unreadIds, "read");
      syncGuest();
      notify(t("已在本机把 {n} 条标为已读", { n: unreadIds.length }));
      return;
    }
    if (adminGateActive) {
      notify(t("个人功能需要解锁管理区后才能使用（本站在自建模式下配置了管理员密码）"));
      return;
    }
    // 同 patch：开了登录的自建站上匿名访客的个人状态写不进也读不回（必改第 6 条）。
    if (!personalStateReady) {
      notify(t("本站已开启登录：请先登录再使用个人功能"));
      return;
    }
    // 同 patch：有登录态写个人状态表，没登录的自建站写 items 全局列。
    const res = await fetch(personalStateWritePath(Boolean(me)).batch, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ids: unreadIds, action: "read" }),
    });
    if (!res.ok) { notify(t("标记已读失败，请重试")); return; }
    notify(t("已将本页 {n} 条标为已读", { n: unreadIds.length }));
    items.reload();
    stats.reload();
  }, [items, stats, notify, guestMode, me, syncGuest, guest, preset, unreadOnly, adminGateActive, personalStateReady]);

// 访客本地隐藏 / 收藏 / 已读与本地屏蔽词在客户端生效；登录用户由服务端按 user_item_states 过滤
  const loadedItems = items.data?.items ?? [];
  const visible = guestMode ? selectGuestItems(loadedItems, guest, preset, unreadOnly) : loadedItems;
  /**
   * 「共 N 条」在游客态必须和过滤后的行数同源：服务端的 total 里还包含本机已隐藏 / 被屏蔽词
   * 命中的条目（它不知道这台浏览器的选择），原样显示就会「行没了、数字没动」（冒烟第 1 条）。
   */
  const feedTotal = guestMode
    ? guestVisibleTotal({ total: items.data?.total ?? 0, loaded: loadedItems.length, visible: visible.length })
    : items.data?.total ?? 0;
  // 首次自然访问默认频道 0 条、库里有数据时自动落到「全部收录」；每页最多一次，尊重显式 ?preset=。
  useEffect(() => {
    if (!shouldFallbackPresetToAll({
      explicitPreset: initialPresetExplicit,
      tab,
      preset,
      defaultPreset: channelTabs[0]?.key ?? "verified",
      feedReady,
      loading: items.loading,
      error: items.error,
      feedTotal,
      libraryHasItems: (stats.data?.totals.active ?? 0) > 0,
      alreadyTried: fallbackPresetTriedRef.current,
    })) return;
    fallbackPresetTriedRef.current = true;
    switchPreset("all", { keepFilters: true });
  }, [initialPresetExplicit, tab, preset, channelTabs, feedReady, items.loading, items.error, feedTotal, stats.data?.totals.active, switchPreset]);
  /** 「清理失效记录」只清掉 guest.hidden 里服务端解析不出来的 id，收藏 / 已读一概不动。 */
  const pruneClosed = useCallback(() => {
    // 只按「已关闭」列表那次请求判失效：它按 ?ids= 问了本地前 GUEST_IDS_MAX 条，
    // 返回的 items 就是这批的解析结果。侧栏那个 limit=1 的探针只有 0–1 条，
    // 拿它当解析结果会让没问过的记录全被判成失效 —— 直接不做。
    if (preset !== "hidden" || !closedResolved) return;
    // staleHiddenIds 内部先 slice(0, GUEST_IDS_MAX) 再判：第 101 条起没被问过，不能算失效。
    const stale = staleHiddenIds({ local: guest.hidden, resolved: (closedResolved.items ?? []).map((item) => item.id) });
    if (!stale.length) return;
    const next = readGuest();
    next.hidden = next.hidden.filter((id) => !stale.includes(id));
    writeGuest(next);
    syncGuest();
    notify(t("已清理 {n} 条失效记录", { n: stale.length }));
  }, [closedResolved, guest.hidden, notify, preset, syncGuest]);
  const currentIndex = detail ? visible.findIndex((i) => i.id === detail.id) : -1;

  const enabledSources = (sources.data?.sources ?? []).filter((s) => s.enabled || showAllSources);
  const grouped = SOURCE_GROUPS.map((g) => ({
    ...g,
    sources: enabledSources.filter((s) => groupOfSource(s) === g.key),
  })).filter((g) => g.sources.length > 0);

  // 主侧栏仅保留 3 个一级入口：资源流 / 热点·精选 / 外部检索
  const primaryTabs: { key: Tab; label: string; icon: typeof Activity; match?: (current: Tab) => boolean }[] = [
    { key: "feed", label: t("资源流"), icon: Activity },
    { key: "hot", label: t("热点·精选"), icon: Flame, match: isHighlightTab },
    { key: "search", label: t("外部检索"), icon: Globe },
  ];

  // 全量页签表：用于顶栏面包屑与命令面板
  const tabs: { key: Tab; label: string; icon: typeof Activity; badge?: number }[] = [
    { key: "feed", label: t("资源流"), icon: Activity },
    { key: "hot", label: t("今日热点"), icon: Flame },
    { key: "digest", label: t("每日精选"), icon: Radar },
    { key: "search", label: t("外部检索"), icon: Globe },
    { key: "me", label: t("个人中心"), icon: User },
    ...(adminReady ? ADMIN_ENTRIES.map((entry) => ({
      ...entry,
      label: entry.key === "rules" ? t("全站订阅与屏蔽") : entry.key === "push" ? t("全站推送规则") : entry.label,
      badge: entry.key === "rules" ? blockRules.data?.rules.length : entry.key === "push" ? push.data?.stats.queued : undefined,
    })) : []),
    { key: "admin" as const, label: t("管理后台"), icon: Shield },
  ];
  const navigationGroup = (key: Tab) => key === "me" ? t("个人空间") : t("站点管理");

  const handleTab = useCallback((key: Tab, feedPatch: Partial<FeedState> = {}, targetScopeOverride?: WorkspaceScope) => {
    const nextFeed = { ...feedState, search: search.trim(), ...feedPatch };
    // 切 tab 时把当前 feed 状态写回地址栏：preset 始终显式写入（见 writeFeedSearch），
    // 所以切到「热点·精选」再回来不会丢频道；还没就绪时只切 hash，不动 feed 参数。
    const p = new URLSearchParams(feedReady ? writeFeedSearch(location.search, nextFeed) : location.search);
    const targetScope: WorkspaceScope = targetScopeOverride ?? (key === "admin" || (isPublicSite && adminReady && (key === "site" || key === "ops" || key === "ai")) ? "site" : key === "me" ? "personal" : workspaceScope);
    if (targetScope === "site") p.set("workspace", "site"); else p.delete("workspace");
    const queryString = p.toString();
    const queryPrefix = queryString ? "?" + queryString : "";
    const url = key === "me" ? meUrl(location.pathname, queryPrefix, meSection) : tabUrl(location.pathname, queryPrefix, key);
    if (url !== location.pathname + location.search + location.hash) history.pushState(history.state, "", url);
    if (targetScope !== workspaceScope) setWorkspaceScope(targetScope);
    applyFeedState(nextFeed); closeOverlays(); setTab(key);
  }, [adminReady, applyFeedState, closeOverlays, feedReady, feedState, isPublicSite, meSection, search, workspaceScope]);

  const handleMeSection = useCallback((section: MeSection) => {
    const p = new URLSearchParams(feedReady ? writeFeedSearch(location.search, feedState) : location.search);
    p.delete("workspace");
    const queryString = p.toString();
    const url = meUrl(location.pathname, queryString ? "?" + queryString : "", section);
    if (url !== location.pathname + location.search + location.hash) history.pushState(history.state, "", url);
    setWorkspaceScope("personal");
    setMeSection(section);
    closeOverlays();
    setTab("me");
  }, [closeOverlays, feedReady, feedState]);
  const changeWorkspace = (next: WorkspaceScope) => {
    const p = new URLSearchParams(feedReady ? writeFeedSearch(location.search, feedState) : location.search);
    if (next === "site") p.set("workspace", "site"); else p.delete("workspace");
    const value = p.toString();
    const url = tabUrl(location.pathname, value ? "?" + value : "", tab);
    if (url !== location.pathname + location.search + location.hash) history.pushState(history.state, "", url);
    closeOverlays(); setWorkspaceScope(next);
  };
  /**
   * 频道保存后：前台 tab 立刻换新配置；当前频道被删掉或隐藏时切到第一个可见频道，
   * 否则会出现「没有任何 tab 高亮」的死状态。
   */
  const handleChannelsSaved = useCallback((next: ChannelConfig[], version: number) => {
    setChannels(next);
    setChannelsVersion(version);
    // 只处理「当前频道没了」这一种情况（切到第一个可见频道）；
    // 保存配置不动用户正在用的筛选：被移出频道的合法分类继续留在 URL 与请求里，
    // 由服务端按「交集为空 = 命中 0 条」表达，而不是在这里把它悄悄删掉（见 R4/A2）。
    const nextPreset = presetAfterSave(preset, next);
    // 自动回落只改 preset：用户设的分类/时间/形态等筛选原样保留（S4）
    if (nextPreset !== preset) switchPreset(nextPreset, { keepFilters: true });
  }, [preset, switchPreset]);


  // 配置没就绪时不给导出链接：那时的 query 还没按运行时频道校正（导出通道就会导出别的频道）
  const exportUrl = feedReady ? "/api/export?format=md&" + query.replace(/limit=\d+/, "limit=300") : null;

  // ⌘K / Ctrl+K 命令面板 & Readwise 风格键盘分诊流（仅 feed 视图且未聚焦输入框时生效）
  useEffect(() => {
    setActiveIndex(-1);
  }, [preset, source, debounced, viewMode, tab, categories, lang, sort, range, priceCap, minScore, obtain, kindFilter, unreadOnly]);

  useEffect(() => {
    if (activeIndex >= visible.length) {
      setActiveIndex(visible.length > 0 ? visible.length - 1 : -1);
    }
  }, [activeIndex, visible.length]);

  useEffect(() => {
    if (wallScreen) return;
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (authOpen || rssOpen || welcomeOpen || quickBlock || tourOpen || sourceDrawerOpen || prefsOpen) return;
        e.preventDefault();
        setShortcutsOpen(false);
        setDetail(null);
        setCmdOpen((v) => !v);
        return;
      }
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, select, [contenteditable='true']")) return;
      if (cmdOpen || shortcutsOpen || detail || quickBlock || welcomeOpen || authOpen || rssOpen || tourOpen || sourceDrawerOpen || prefsOpen) return;
      if (e.key === "?") {
        e.preventDefault();
        setShortcutsOpen(true);
        return;
      }
      if (tab !== "feed" || viewMode !== "compact" || visible.length === 0) return;

      const curIdx = activeIndex >= 0 && activeIndex < visible.length ? activeIndex : -1;
      const curItem = curIdx >= 0 ? visible[curIdx] : undefined;

      if (e.key === "j") {
        e.preventDefault();
        const next = Math.min(curIdx + 1, visible.length - 1);
        setActiveIndex(next);
        document.querySelector<HTMLElement>(`[data-item-id="${visible[next]?.id}"]`)?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "k") {
        e.preventDefault();
        const next = curIdx <= 0 ? 0 : curIdx - 1;
        setActiveIndex(next);
        document.querySelector<HTMLElement>(`[data-item-id="${visible[next]?.id}"]`)?.scrollIntoView({ block: "nearest" });
      } else if (e.key === "Enter" && !e.isComposing && e.keyCode !== 229 && curItem && !target?.closest("button, a, summary")) {
        e.preventDefault();
        setDetail(curItem);
      } else if (e.key === "o" && curItem) {
        e.preventDefault();
        window.open(curItem.url, "_blank", "noopener,noreferrer");
        if (!curItem.read || (canLike && !curItem.opened)) {
          patch(curItem.id, { ...(canLike ? { opened: true } : {}), ...(curItem.read ? {} : { read: true }) });
        }
      } else if (e.key === "s" && curItem) {
        e.preventDefault();
        patch(curItem.id, { starred: !curItem.starred });
      } else if (e.key === "m" && curItem) {
        e.preventDefault();
        patch(curItem.id, { read: !curItem.read });
      } else if (e.key === "c" && curItem) {
        const code = Array.isArray(curItem.codes) ? curItem.codes[0] : undefined;
        if (code) {
          e.preventDefault();
          void copyCode(code);
        }
      } else if (e.key === "b" && curItem) {
        e.preventDefault();
        setQuickBlock(curItem);
      } else if (e.key === "e" && curItem) {
        e.preventDefault();
        patch(curItem.id, { status: curItem.status === "ignored" ? "active" : "ignored" });
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeIndex, authOpen, canLike, cmdOpen, copyCode, detail, patch, prefsOpen, quickBlock, rssOpen, shortcutsOpen, sourceDrawerOpen, tab, tourOpen, viewMode, visible, wallScreen, welcomeOpen]);

  const commandList = useMemo<CommandItem[]>(() => {
    if (!cmdOpen) return [];
    const list: CommandItem[] = [];
    for (const item of tabs) {
      if (isPublicSite && !adminReady && item.key === "admin") continue;
      list.push({
        id: `tab:${item.key}`,
        group: t("导航"),
        label: item.label,
        keywords: item.key,
        run: () => handleTab(item.key),
      });
    }
    if (me || !isPublicSite) {
      for (const [sec, label] of [
        ["account", t("账号与密码")],
        ["rules", t("订阅与屏蔽")],
        ["push", t("推送规则")],
        ["bot", t("Bot 接入")],
        ["rss", t("个人 RSS")],
        ["appearance", t("外观设置")],
      ] as const) {
        list.push({
          id: `me:${sec}`,
          group: t("个人中心"),
          label,
          keywords: `me ${sec}`,
          run: () => handleMeSection(sec),
        });
      }
    }
    for (const ch of channelTabs) {
      list.push({
        id: `channel:${ch.key}`,
        group: t("内容频道"),
        label: ch.label,
        keywords: ch.key,
        run: () => {
          handleTab("feed");
          switchPreset(ch.key);
        },
      });
    }
    list.push(
      { id: "view:compact", group: t("视图与操作"), label: t("紧凑列表"), keywords: "list compact", run: () => { handleTab("feed"); updateViewMode("compact"); } },
      { id: "view:grid2", group: t("视图与操作"), label: t("双列卡片"), keywords: "grid2 cards", run: () => { handleTab("feed"); updateViewMode("grid2"); } },
      { id: "view:grid3", group: t("视图与操作"), label: t("三列卡片"), keywords: "grid3 cards", run: () => { handleTab("feed"); updateViewMode("grid3"); } },
      { id: "action:sources", group: t("视图与操作"), label: t("快捷视图与数据源"), keywords: "sources filter drawer", run: () => { handleTab("feed"); setSourceDrawerOpen(true); } },
      { id: "action:refresh", group: t("视图与操作"), label: t("刷新数据"), keywords: "refresh reload", run: refreshAll },
      { id: "action:shortcuts", group: t("视图与操作"), label: t("键盘快捷键"), hint: "?", keywords: "shortcuts help keyboard", run: () => setShortcutsOpen(true) },
      { id: "theme:light", group: t("外观与主题"), label: t("切换到浅色模式"), keywords: "light theme", run: () => setThemeMode("light") },
      { id: "theme:dark", group: t("外观与主题"), label: t("切换到深色模式"), keywords: "dark theme", run: () => setThemeMode("dark") },
      { id: "theme:system", group: t("外观与主题"), label: t("跟随系统"), keywords: "system auto theme", run: () => setThemeMode("system") },
      { id: "palette:classic", group: t("配色风格"), label: t("经典冷灰"), hint: t("冷灰导轨 · 靛青焦点"), keywords: "classic slate indigo palette", run: () => setPalette("classic") },
      { id: "palette:liquid-glass", group: t("配色风格"), label: t("实验视觉：液态玻璃"), hint: t("磨砂动态背景（WebGL2）"), keywords: "liquid glass experimental webgl2 palette", run: () => setPalette("liquid-glass") },
      { id: "lang:toggle", group: t("外观与主题"), label: t("切换界面语言：{lang}", { lang: getLang() === "zh" ? "English" : "中文" }), keywords: "language i18n zh en", run: () => setLang(getLang() === "zh" ? "en" : "zh") }, // i18n-ignore 语言自称不翻译
    );
    if (exportUrl) {
      list.push({ id: "action:export", group: t("视图与操作"), label: t("导出 Markdown"), keywords: "export markdown", run: () => window.open(exportUrl, "_blank", "noopener") });
    }
    for (const s of sources.data?.sources ?? []) {
      list.push({
        id: `source:${s.id}`,
        group: t("数据源"),
        label: s.name,
        hint: s.id,
        keywords: `${s.id} ${s.name}`,
        run: () => handleTab("feed", { ...DEFAULT_FEED_STATE, preset: "all", source: s.id }),
      });
    }
    return list;
  }, [adminReady, channelTabs, cmdOpen, exportUrl, handleMeSection, handleTab, isPublicSite, me, refreshAll, sources.data?.sources, switchPreset, tabs, updateViewMode]);

  return {
    tab,
    setTab,
    initialFeed,
    channels,
    setChannels,
    defaultChannels,
    setDefaultChannels,
    channelsVersion,
    setChannelsVersion,
    channelsConfigError,
    setChannelsConfigError,
    channelsStatus,
    setChannelsStatus,
    channelsNonce,
    setChannelsNonce,
    feedSynced,
    setFeedSynced,
    feedAnchor,
    setFeedAnchor,
    feedReady,
    workspaceScope,
    setWorkspaceScope,
    detail,
    setDetail,
    quickBlock,
    setQuickBlock,
    cmdOpen,
    setCmdOpen,
    shortcutsOpen,
    setShortcutsOpen,
    activeIndex,
    setActiveIndex,
    relatedOpen,
    setRelatedOpen,
    relatedMap,
    setRelatedMap,
    toast,
    setToast,
    toastTimer,
    mobileNavRef,
    channelRef,
    channelScroll,
    setChannelScroll,
    syncChannelScroll,
    authChecked,
    setAuthChecked,
    protectedMode,
    setProtectedMode,
    adminEntryAllowed,
    setAdminEntryAllowed,
    adminAuthed,
    setAdminAuthed,
    adminReady,
    applyChannels,
    retryChannels,
    reloadChannels,
    channelTabs,
    boot,
    bootData,
    me,
    presets,
    isPublicSite,
    wallMode,
    wallScreen,
    guestHidden,
    authOpen,
    setAuthOpen,
    authHash,
    setAuthHash,
    welcomeOpen,
    setWelcomeOpen,
    rssOpen,
    setRssOpen,
    tourOpen,
    setTourOpen,
    guest,
    setGuest,
    guestMode,
    adminGateActive,
    personalStateReady,
    personalSuspended,
    canLike,
    canPersonalize,
    syncGuest,
    closeWelcome,
    closeTour,
    tourStepList,
    logout,
    search,
    setSearch,
    debounced,
    setDebounced,
    source,
    setSource,
    categories,
    setCategories,
    catOpen,
    setCatOpen,
    catRef,
    lang,
    setLang,
    sort,
    setSort,
    range,
    setRange,
    priceCap,
    setPriceCap,
    minScore,
    setMinScore,
    obtain,
    setObtain,
    kindFilter,
    setKindFilter,
    preset,
    setPreset,
    viewMode,
    setViewMode,
    showRowSummary,
    setShowRowSummary,
    toggleRowSummary,
    personalSort,
    setPersonalSort,
    prefsOpen,
    setPrefsOpen,
    togglePersonalSort,
    updateViewMode,
    collapsedGroups,
    setCollapsedGroups,
    showAllSources,
    setShowAllSources,
    unreadOnly,
    setUnreadOnly,
    mobileFilterBar,
    setMobileFilterBar,
    advancedFilters,
    setAdvancedFilters,
    searchRef,
    searchSeed,
    setSearchSeed,
    notify,
    copyCode,
    bumpNames,
    feedState,
    requestFeed,
    query,
    statsQuery,
    policyLabels,
    resolveChannelKey,
    switchPreset,
    activeFilterCount,
    resetFilters,
    removeFilter,
    identityScope,
    stats,
    guestIds,
    items,
    closedProbe,
    closedResolved,
    closedTotal,
    effectiveScope,
    rulesBase,
    pushBase,
    canConfigure,
    configScopeKey,
    subs,
    sources,
    runs,
    blockRules,
    digests,
    hotHours,
    setHotHours,
    hotScope,
    setHotScope,
    hot,
    push,
    ai,
    pushLogs,
    configurationError,
    configurationLoading,
    pushPreview,
    setPushPreview,
    pickedDate,
    setPickedDate,
    activeDate,
    digestDetail,
    blockedPreview,
    setBlockedPreview,
    detailLoading,
    setDetailLoading,
    detailError,
    setDetailError,
    detailNonce,
    setDetailNonce,
    applyFeedState,
    overlayEpoch,
    closeOverlays,
    feedListRef,
    reportedExposuresRef,
    pendingExposuresRef,
    inFlightExposuresRef,
    exposureFlushRef,
    exposureStorageKey,
    contextKey,
    previousContext,
    detailId,
    detailPersonalSuffix,
    patch,
    addRule,
    quickBlockAdd,
    addSubscription,
    removeSubscription,
    refreshAll,
    markVisibleRead,
    loadedItems,
    visible,
    feedTotal,
    pruneClosed,
    currentIndex,
    enabledSources,
    grouped,
    primaryTabs,
    tabs,
    meSection,
    setMeSection,
    handleMeSection,
    sourceDrawerOpen,
    setSourceDrawerOpen,
    navigationGroup,
    handleTab,
    changeWorkspace,
    handleChannelsSaved,
    exportUrl,
    commandList,
  };
}

export type FeedController = ReturnType<typeof useFeedController>;
