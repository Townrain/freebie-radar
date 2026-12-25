import type { Hono } from "hono";
import {
  adminAlias,
  CATEGORY_DESC,
  CATEGORY_GROUPS,
  CATEGORY_KEYS,
  CATEGORY_LABEL,
  DEFAULT_CHANNELS,
  FEED_COLUMNS,
  KIND_LABEL,
  KIND_ORDER,
  LIST_COLUMNS,
  OBTAIN_KEYS,
  OBTAIN_LABEL,
  SELFHOST_USER_ID,
  SELF_WRITABLE_KEYS,
  SORTS,
  aiEnabled,
  all,
  applyChannelQuery,
  applyPreferencePatch,
  applyUserStates,
  blockRulesFor,
  buildClusterIndex,
  buildHotReport,
  buildItemsQuery,
  buildPreferenceProfile,
  clusterSince,
  config,
  createClusterScope,
  dbRevision,
  dedupBucketSql,
  excludeWritesFromRevision,
  feedJson,
  feedOuterWhere,
  feedTimingStart,
  formatPersonalMultiplier,
  formatPersonalScore,
  get,
  getChannels,
  getChannelsSnapshot,
  getManualClassification,
  getUserPushConfig,
  globalStateHidden,
  guestHiddenClause,
  hasStatusField,
  identityOf,
  isPublicSite,
  itemStateFlags,
  itemsBatchAssignments,
  itemsStateAssignments,
  jsonObject,
  loadActiveBlockRules,
  loadClusterPool,
  loadUserBlockRules,
  loginWallActive,
  loginWallReject,
  matchBlockRules,
  parseExposureRequest,
  pickPersonalColumns,
  pushEnabled,
  recordUserExposure,
  reorderWithPreference,
  repsSignature,
  setRepsSignature,
  resyncBlockedForItem,
  run,
  scoreItemMultiplier,
  serializePreferenceProfile,
  shape,
  siteMode,
  sourceQuality,
  subKeywordsFor,
  totalChanges,
  tx,
  viewerOf,
  visibleItemsWhere,
  writeItemsState,
  writeItemsStateBatch,
  writePersonalVisibility,
} from "./shared.ts";
import type {
  ItemRow,
  ItemStateBody,
  PersonalVisibilityResult,
  QueryScope,
  SqlValue,
  Viewer,
} from "./shared.ts";

/** 条目读路径（列表/详情/关联/导出/统计/热点/分类口径）与自建站个人状态写入口（/api/self/*）。 */
export function registerItemsRoutes(app: Hono) {
  app.get("/api/items", (c) => {
    // FEED_TIMING=1 时给这一条请求打分段计时（默认关，零开销）
    const timing = feedTimingStart();
    const q = c.req.query();
    const limit = Math.min(Math.max(Math.floor(Number(q.limit ?? 40)), 1), 200);
    const offset = Math.max(Math.floor(Number(q.offset ?? 0)), 0);
    const id = identityOf(c);
    const includeBlocked = q.includeBlocked === "1" && (id.isAdmin || Boolean(id.user));
    const rules = blockRulesFor(id);
    // hideGlobalState 一并带上：关注词与统计口径都按「那批状态是不是他自己的」分支（复验第 4、5 条）。
    const scope: QueryScope = {
      userId: id.user?.id ?? null,
      publicMode: id.siteMode === "public",
      adminView: id.isAdmin,
      hideGlobalState: globalStateHidden(id),
    };
    /** 同一份身份既用于可见性（scope），也用于个人状态脱敏（viewer）：两者都按「谁在看」分支 */
    const viewer: Viewer = { isPublic: scope.publicMode, userId: scope.userId, hideGlobalState: globalStateHidden(id) };
    // 有效排序要在频道默认值补齐之后才算得准（preset 可能给默认 sort），不能只读 q.sort 的裸值。
    // 个性化重排只在「按分数」视图生效：newest / oldest / expiring / price_asc 一律与改动前逐条一致。
    const effectiveSort = applyChannelQuery(q, getChannels()).sort ?? "newest";
    // 有登录用户就用真实 userId（个人状态在 user_item_states、曝光在 user_push_logs），
    // 与 applyUserStates 的展示口径一致；没登录的自建站才有「全局个人状态」这回事，
    // 用 SELFHOST_USER_ID(0) 当哨兵，personalize 内部切到 items / digests。
    // 公开站未登录访客仍然不参与个性化（个人状态在 localStorage）。
    // 自建站开了登录时，匿名访客不是站长本人：用哨兵 0 会拿站长的收藏/关闭行为给他重排
    // （审查 R3-P2-1），所以与 globalStateHidden 同一判据 —— 状态不属于他就不要个性化。
    const personalKey =
      scope.userId !== null
        ? (id.personalSuspended ? null : scope.userId)
        : (id.siteMode === "selfhost" && !viewer.hideGlobalState ? SELFHOST_USER_ID : null);
    // 曝光源跟着站点形态走：自建站跑全局日报、从不写 user_push_logs，
    // 即使开了登录也必须从 digests 取曝光，否则「开关亮着、顺序不动」。
    const personal = q.personal === "1" && effectiveSort === "score" && personalKey !== null
      ? buildPreferenceProfile(personalKey, Date.now(), id.siteMode === "selfhost")
      : null;
    // 公开站未登录访客：个人收藏/已关闭在 localStorage，前端带 ids 列表来查
    if (scope.publicMode && !scope.userId && q.ids) {
      const ids = q.ids.split(",").map((x) => Number(x.trim())).filter((n) => Number.isInteger(n) && n > 0).slice(0, 100);
      if (!ids.length) return c.json({ total: 0, limit, offset, items: [] });
      // 裸 id 查询必须和列表主体过同一道可见性：否则详情 404 的 pan/course 条目，
      // 用 ?ids= 一次就能拿到标题/摘要/链接（id 自增，枚举成本为零）。
      // 这条也是「公开可取」的通道，guestHiddenClause 的既定不变量同样适用。
      const guestHidden = guestHiddenClause(scope);
      const rows = all<ItemRow>(
        `SELECT ${FEED_COLUMNS} FROM items WHERE status = 'active' AND deleted_at IS NULL` +
          (guestHidden ? ` AND ${guestHidden.clause}` : "") +
          ` AND id IN (${ids.map(() => "?").join(",")})`,
        ...(guestHidden?.params ?? []),
        ...ids,
      );
      // 这条路径不走 applyUserStates（游客的个人状态在 localStorage，服务端没有可覆盖的），
      // 但 itemStateFlags 已经在公开站把全局状态清掉了，这里只需保持同一口径。
      return c.json({
        total: rows.length,
        limit,
        offset,
        items: rows.map((r) => ({ ...shape(r, [], null, viewer), dupCount: 1 })),
      });
    }

    const { where, params, subKeywords } = buildItemsQuery(q, rules, includeBlocked, scope);
    // 同一福利常被十几个源同时报道（Epic 喜加一尤甚），列表默认按 title_key 收敛：
    // 每组只保留最早入库的那条，前端按 dup_count 显示「N 个来源」并可展开。
    // 指定了单源或「我的收藏」时不做跨源合并，避免主记录落在别处导致本源条目被隐藏。
    const merge = q.merge === "1" || (q.merge !== "0" && !q.source && q.starred !== "1");
    /**
     * 计数单独一条 SQL（而不是把 merge 子句塞进外层 WHERE 再 COUNT）：
     *
     * 旧写法 `COUNT(*) FROM items WHERE <全部过滤> AND (title_key 太短 OR id IN (窗口函数))`
     * 会让 SQLite **扫两遍**：外层扫一遍（把标题太短的行挑出来、其余行再去 IN 里比对），
     * 内层窗口函数再扫一遍并全表排序。而同一条请求里的列表查询又会把这两遍各跑一次 ——
     * 也就是「一次列表请求 = 4 次全表过滤」。摘要长度 × 屏蔽词条数一乘，2 万行就是秒级。
     *
     * 现在把「代表条目有多少条」直接数出来，只扫一遍：
     *   - `keyed = 0`：标题太短/为空的行走不进合并，每条都算一条（与旧写法的 OR 分支等价）；
     *   - `rn = 1`：可合并的行按 (title_key, 时间桶) 分组后的第一条。
     * 可合并的行 title_key 长度都 ≥ 6，长度相同才有相同 title_key，所以「只对 keyOk 行分组」
     * 与「对全部行分组」得到的分组完全一致 —— 这是等价改写，不是近似。
     * 实测 19522 行：107.6ms → 44.8ms，且结果逐条相同（都是 14531）。
     */
    /**
     * 一次请求只开一次窗：把「代表条目」物化进临时表，计数与取数共用同一份。
     *
     * 以前是两条语句各自开一遍窗 —— 计数里一遍，列表的 `id IN (子查询)` 里再一遍。
     * 开窗本身不贵，贵的是它**迫使 SQLite 把带屏蔽词的整个过滤集扫一遍**：列表本来可以顺着
     * `idx_items_active_time` 拿到 LIMIT 就停（实测 26ms），一旦套上 `id IN (窗口)` 就必须
     * 全量扫完再排序（实测 2828ms，30 条屏蔽词、2 万行）。
     *
     * 现在：
     *   1. 一条 INSERT…SELECT 做规则过滤 + 开窗，把「算得上一条」的 id（`rn=1` 的代表，
     *      以及标题太短不参与合并的行）落进 temp 表；
     *   2. 计数直接数 temp 表（O(1) 级别）；
     *   3. 列表按 id 取数，重新拿到「顺着时间索引、够 240 条就停」的能力。
     *
     * temp 表写在连接上但**不影响 `dbRevision()`**：前后各取一次 `totalChanges()`，
     * 只把这段差值交出去，否则 10 秒响应缓存会被每个请求打穿。
     */
    if (merge) {
      const keyOk = "LENGTH(CAST(title_key AS BLOB)) >= 6";
      // v49 起时间桶是物化列（虚拟生成列 + 索引），PARTITION BY 能顺着索引流式跑，不再全量排序
      const groupKey = dedupBucketSql();
      const innerClause = where.length ? `${where.join(" AND ")} AND ` : "";
      // 代表集只依赖「过滤条件 + 数据版本」，与 limit/offset/sort 无关。
      // 同一 revision 内重复请求直接复用临时表：省掉每次重建 1.4-1.7 万行的那 90-120ms。
      // 用 dbRevision 当失效依据（任何主库写入都会让它变），外加连接代数（重开连接时临时表已经没了）。
      const signature = `${dbRevision()}|${groupKey}|${innerClause}|${params.join("\u0001")}`;
      if (repsSignature !== signature) {
        const writesBefore = totalChanges();
        run("DROP TABLE IF EXISTS temp.radar_list_reps");
        run("CREATE TEMP TABLE radar_list_reps(id INTEGER PRIMARY KEY)");
        run(
          `INSERT INTO radar_list_reps(id)
             SELECT id FROM (
               SELECT id, CASE WHEN ${keyOk} THEN 1 ELSE 0 END AS keyed,
                      ROW_NUMBER() OVER (PARTITION BY title_key, ${groupKey} ORDER BY score DESC, id ASC) AS rn
                 FROM items WHERE ${innerClause}1 = 1
             ) WHERE keyed = 0 OR rn = 1`,
          ...params,
        );
        excludeWritesFromRevision(totalChanges() - writesBefore);
        setRepsSignature(signature);
      }
    }
    // 外查询只写 `id IN (...)` 时，最左前缀 `status` 没有等值条件 —— 部分索引
    // `idx_items_active_time(status, COALESCE(published_at, first_seen_at) DESC) WHERE deleted_at IS NULL`
    // 用不上，规划器只能把 1.4 万行全取出来算表达式再全排序（实测 47ms，带 `USE TEMP B-TREE FOR ORDER BY`）。
    // 代表集本来就是这个子集，所以补上同样的两个谓词**语义完全等价**，规划器改成顺着索引扫到 LIMIT 就停
    // （实测 0.8ms，无临时 B 树）。
    // 只在「内层确实是 active + 未软删」时补：status=all / 管理员的待复核视图里代表集含非 active 行，
    // 那时补上会把它们错杀。
    const clause = feedOuterWhere(where, merge);
    const listParams: SqlValue[] = merge ? [] : params;
    const order = SORTS[effectiveSort] ?? SORTS.newest;
    // SQLite 3.54 对 status='active' + id IN (radar_list_reps) 会误选单列 idx_items_status，把数万行代表全捞回表再 TEMP B-TREE 排序（实测 0.4–2s）；
    // 仅在默认 newest 排序且外层已限定 status='active' AND deleted_at IS NULL（满足部分索引谓词）时钉 idx_items_active_time，顺索引扫到 LIMIT 即停。
    const outerTable = merge && effectiveSort === 'newest' && clause.startsWith("WHERE status = 'active' AND deleted_at IS NULL")
      ? 'items INDEXED BY idx_items_active_time'
      : 'items';
    const rawTotal = merge
      ? get<{ n: number }>("SELECT COUNT(*) AS n FROM radar_list_reps")?.n ?? 0
      : get<{ n: number }>(`SELECT COUNT(*) AS n FROM items ${clause}`, ...listParams)?.n ?? 0;

    const personalMeta = personal
      ? {
          active: personal.active,
          bayesianActive: personal.bayesianActive,
          reason: personal.meta.reason,
          exposureCount: personal.meta.exposureCount,
          minExposures: personal.meta.minExposures,
          totalActivity: personal.meta.totalActivity,
          minActivity: personal.meta.minActivity,
          manualCount: personal.manualOverrides.size,
        }
      : undefined;

    if (!merge) {
      const rows = all<ItemRow>(
        `SELECT ${FEED_COLUMNS} FROM items ${clause} ORDER BY ${order} LIMIT ? OFFSET ?`,
        ...params,
        limit,
        offset,
      );
      if (timing) timing.sqlMs = performance.now() - timing.start;
      const ordered = personal
        ? reorderWithPreference(rows, personal, (row) => row)
        : rows.map((row) => ({ item: row, personalScore: row.score, personalMultiplier: 1 }));
      if (timing) timing.dedupeMs = performance.now() - timing.start - timing.sqlMs;
      const attachPersonal = Boolean(personal?.active);
      const payload = {
        total: rawTotal,
        limit,
        offset,
        ...(personalMeta ? { personal: personalMeta } : {}),
        items: applyUserStates(
          ordered.map(({ item: r, personalScore, personalMultiplier }) => {
            const hit = includeBlocked ? matchBlockRules(r, rules) : null;
            return {
              ...shape(r, subKeywords, hit ? hit.pattern : null, viewer),
              dupCount: 1,
              ...(attachPersonal ? { personalScore, personalMultiplier } : {}),
            };
          }),
          scope.userId,
        ),
      };
      if (timing) {
        timing.mapMs = performance.now() - timing.start - timing.sqlMs - timing.dedupeMs;
        timing.rows = payload.items.length;
      }
      return feedJson(c, timing, payload);
    }

const fetchLimit = Math.min(Math.max(offset + limit * 3, 240), 600);
    const candidates = all<ItemRow>(
      `SELECT ${FEED_COLUMNS} FROM ${outerTable} ${clause} ORDER BY ${order} LIMIT ?`,
      ...listParams,
      fetchLimit,
    );
    if (timing) timing.sqlMs = performance.now() - timing.start;

    // 折叠列表与计算「N 个来源」共用同一个分组聚类：徽标数字一定等于展开条数 + 1
    const clusterOf = createClusterScope();
    const seenClusters = new Set<string>();
    const representatives: Array<{ row: ItemRow; dupCount: number; canonId: number | null }> = [];
    for (const r of candidates) {
      const canonId = r.canonical_id != null ? r.canonical_id : null;
      let key: string;
      let dupCount: number;
      if (canonId != null) {
        key = `canon:${canonId}`;
        dupCount = 1; // 下面按簇批量统计后回填
      } else {
        const idx = clusterOf(r.kind, r.category);
        const root = idx.rootOf(r.id);
        key = `${r.kind ?? ""}::${r.category ?? ""}::${root}`;
        dupCount = idx.sizeOf(root);
      }
      if (seenClusters.has(key)) continue;
      seenClusters.add(key);
      representatives.push({ row: r, dupCount, canonId });
    }
    // 已入 canonical 簇的代表：一条走 idx_items_canonical_id 的批量 SQL 统计可见成员数（含跨 kind），
    // 与 /api/items/:id/related 的展开口径保持一致
    const canonIds = [...new Set(representatives.map((e) => e.canonId).filter((v): v is number => v != null))];
    if (canonIds.length) {
      const guestHidden = guestHiddenClause({ publicMode: scope.publicMode, userId: scope.userId }, "items.");
      const counts = all<{ canonical_id: number; n: number }>(
        `SELECT canonical_id, COUNT(*) AS n FROM items
          WHERE status = 'active' AND deleted_at IS NULL AND canonical_id IN (${canonIds.map(() => "?").join(",")})` +
          (guestHidden ? ` AND ${guestHidden.clause}` : "") +
          " GROUP BY canonical_id",
        ...canonIds,
        ...(guestHidden?.params ?? []),
      );
      const countMap = new Map(counts.map((c) => [c.canonical_id, Number(c.n)]));
      for (const e of representatives) {
        if (e.canonId != null) e.dupCount = countMap.get(e.canonId) ?? 1;
      }
    }
    if (timing) timing.dedupeMs = performance.now() - timing.start - timing.sqlMs;

    const extraMerged = candidates.length - representatives.length;
    const total = Math.max(representatives.length, rawTotal - extraMerged);
    const page = representatives.slice(offset, offset + limit);
    // 重排只作用于这一页最终结果（≤ limit），不参与 SQL 召回，也不改 total 与分页语义
    const orderedPage = personal
      ? reorderWithPreference(page, personal, (entry) => entry.row)
      : page.map((entry) => ({ item: entry, personalScore: entry.row.score, personalMultiplier: 1 }));
    const attachPersonal = Boolean(personal?.active);

    const payload = {
      total,
      limit,
      offset,
      ...(personalMeta ? { personal: personalMeta } : {}),
      items: applyUserStates(
        orderedPage.map(({ item: { row: r, dupCount }, personalScore, personalMultiplier }) => {
          const hit = includeBlocked ? matchBlockRules(r, rules) : null;
          return {
            ...shape(r, subKeywords, hit ? hit.pattern : null, viewer),
            dupCount,
            ...(attachPersonal ? { personalScore, personalMultiplier } : {}),
          };
        }),
        scope.userId,
      ),
    };
    if (timing) {
      timing.mapMs = performance.now() - timing.start - timing.sqlMs - timing.dedupeMs;
      timing.rows = payload.items.length;
    }
    return feedJson(c, timing, payload);
  });

  /** 展开「同一福利/事件的其它来源报道」（精确 title_key + 同事件实体聚类双路召回） */
  app.get("/api/items/:id/related", (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isFinite(id)) return c.json({ error: "bad id" }, 400);
    // 与详情同口径：游客拿不到隐藏分类（也不看非 active），并且只给列表字段——正文只走详情。
    // self 与 members 两条路径都要过，只拦一条等于没拦（members 的池子是按 self 的 kind/category 拉的）。
    const viewer = identityOf(c);
    const guest = guestHiddenClause({ publicMode: viewer.siteMode === "public", userId: viewer.user?.id ?? null }, "items.");
    const self = get<ItemRow & { source_name?: string }>(
      `SELECT items.*, s.name AS source_name
         FROM items LEFT JOIN sources s ON s.id = items.source_id
        WHERE items.id = ?` + (guest ? ` AND ${guest.clause} AND items.status = 'active'` : "") + " AND items.deleted_at IS NULL",
      id,
      ...(guest?.params ?? []),
    );
    if (!self) return c.json({ items: [] });

    // 与列表的「N 个来源」用同一个池子：同 (kind, category) 分组的 active 条目。
    // 这样徽标数字一定等于展开条数 + 1；列表里那个数字就是这么算出来的。
    // 已入 canonical 簇：直接按 canonical_id 取跨 kind 的可见成员（与列表 dupCount 同口径）；
    // 未入簇保留原单池逻辑完全不变。
    let memberIds: number[];
    if (self.canonical_id != null) {
      const rows = all<{ id: number }>(
        `SELECT id FROM items
          WHERE canonical_id = ? AND id != ? AND status = 'active' AND deleted_at IS NULL` +
          (guest ? ` AND ${guest.clause}` : "") +
          " ORDER BY score DESC, id ASC LIMIT 200",
        self.canonical_id,
        id,
        ...(guest?.params ?? []),
      );
      memberIds = rows.map((r) => r.id);
    } else {
      const pool = loadClusterPool(self.kind, self.category, clusterSince());
      const index = buildClusterIndex(pool);
      const selfRoot = index.rootOf(id);
      memberIds = pool
        .filter((r) => r.id !== id && index.rootOf(r.id) === selfRoot)
        .map((r) => r.id)
        .slice(0, 200);
    }
    if (!memberIds.length) return c.json({ items: [] });

    const placeholders = memberIds.map(() => "?").join(",");
    const members = all<ItemRow & { source_name?: string }>(
      guest
        // 游客：列表字段（不含正文）+ 同一套可见性；子查询写法避免 LIST_COLUMNS 的裸列名在 JOIN 里歧义
        ? `SELECT c.*, s.name AS source_name FROM (SELECT ${LIST_COLUMNS} FROM items WHERE items.id IN (${placeholders}) AND ${guest.clause} AND items.status = 'active') c
             LEFT JOIN sources s ON s.id = c.source_id
            ORDER BY c.score DESC, c.id ASC`
        : `SELECT items.*, s.name AS source_name
             FROM items LEFT JOIN sources s ON s.id = items.source_id
            WHERE items.id IN (${placeholders})
            ORDER BY items.score DESC, items.id ASC`,
      ...memberIds,
      ...(guest?.params ?? []),
    );
    // 与列表走同一条覆盖规则，而不是按「guest 条款是否非空」判断：
    // guest 只表示「游客隐藏分类」，公开站登录用户和 GUEST_HIDDEN_CATEGORIES="" 的游客都是 null，
    // 用它当身份判据会让这两类人拿到 items 上的全局个人状态。
    // applyUserStates 一次覆盖三种身份：公开站游客清零、登录用户读 user_item_states、
    // 自建站原样返回（全局列就是本人状态）。
    return c.json({
      items: applyUserStates(
        members.map((r) => ({ ...shape(r, [], null, viewerOf(c)), sourceName: r.source_name ?? r.source_id })),
        viewer.user?.id ?? null,
      ),
    });
  });

  app.get("/api/export", (c) => {
    const q = c.req.query();
    const format = q.format === "json" ? "json" : "md";
    const viewer = identityOf(c);
    const rules = viewer.siteMode === "public" && viewer.user
      ? loadUserBlockRules(viewer.user.id, getUserPushConfig(viewer.user.id).useGlobalBlocks) : loadActiveBlockRules();
    const { where, params, subKeywords } = buildItemsQuery(q, rules, false, { userId: viewer.user?.id ?? null, publicMode: viewer.siteMode === "public", adminView: viewer.isAdmin });
    const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
    const order = SORTS[q.sort ?? "newest"] ?? SORTS.newest;
    // 用 LIST_COLUMNS 而不是 SELECT *：导出只需要列表字段（正文最多 12KB × 300 条纯属白读），
    // 而且行为时间戳（*_at）不在列表列里，少一条可能泄漏全局个人状态的路径。
    const rows = all<ItemRow>(`SELECT ${LIST_COLUMNS} FROM items ${clause} ORDER BY ${order} LIMIT 300`, ...params);

    if (format === "json") {
      return c.json({ count: rows.length, items: applyUserStates(rows.map((r) => shape(r, subKeywords, null, viewerOf(c))), viewer.user?.id ?? null) });
    }
    const lines = [`# 资源雷达导出 (${new Date().toISOString().slice(0, 10)}) · ${rows.length} 条`, ""];
    for (const r of rows) {
      const s = shape(r, subKeywords, null, viewerOf(c));
      const tags = [s.source_id, s.category, s.is_free === 1 ? "白嫖" : s.price ? `≤${Math.round(s.price)}元` : null]
        .filter(Boolean)
        .join(" · ");
      lines.push(`- [${r.title}](${r.url}) — *${tags}*` + (s.codes.length ? ` \`${s.codes.join(" / ")}\`` : ""));
    }
    c.header("Content-Type", "text/markdown; charset=utf-8");
    c.header("Content-Disposition", `attachment; filename="freebie-radar-${new Date().toISOString().slice(0, 10)}.md"`);
    return c.body(lines.join("\n"));
  });

  app.get("/api/items/:id", (c) => {
    const id = identityOf(c);
    // 游客只想拦「隐藏分类」：命中隐藏分类按 404（id 自增可枚举，不能靠猜 id 拿到内容），
    // 其它分类的详情照旧返回全文——正文是公开站的产品功能，别被这次安全修复顺手砍掉。
    const guestHidden = guestHiddenClause({ publicMode: id.siteMode === "public", userId: id.user?.id ?? null });
    // 软删的条目对非管理员一律 404：详情是最容易被直接枚举的入口（id 自增）
    const softDeletedFilter = id.isAdmin ? "" : " AND deleted_at IS NULL";
    const row = get<ItemRow>(
      "SELECT * FROM items WHERE id = ?" + softDeletedFilter + (guestHidden ? ` AND ${guestHidden.clause}` : ""),
      Number(c.req.param("id")),
      ...(guestHidden?.params ?? []),
    );
    if (!row) return c.json({ error: "not found" }, 404);
    if (id.siteMode === "public" && !id.isAdmin && row.status !== "active") return c.json({ error: "not found" }, 404);
    // 个人状态的读取口径与写入一致：有登录用户就读该用户的 user_item_states，
    // 与站点形态无关（自建站开了登录时，写入也已经改成 /api/me/*）。
    const pubUser = id.user?.id ?? null;
    const subKeywords = subKeywordsFor({ userId: pubUser, hideGlobalState: globalStateHidden(id) });
    const viewer = viewerOf(c);
    let personalExtra: { personalScore: number; personalMultiplier: number } | undefined;
    if (c.req.query("personal") === "1") {
      const personalKey =
        pubUser !== null
          ? (id.personalSuspended ? null : pubUser)
          : (id.siteMode === "selfhost" && !viewer.hideGlobalState ? SELFHOST_USER_ID : null);
      if (personalKey !== null) {
        const profile = buildPreferenceProfile(personalKey, Date.now(), id.siteMode === "selfhost");
        if (profile.active) {
          const mult = scoreItemMultiplier(profile, row);
          personalExtra = {
            personalScore: formatPersonalScore(row.score, mult),
            personalMultiplier: formatPersonalMultiplier(mult),
          };
        }
      }
    }
    return c.json({
      ...applyUserStates([shape(row, subKeywords, null, viewer)], pubUser)[0],
      ...(personalExtra ?? {}),
      ...(id.isAdmin ? { manualClassification: getManualClassification(row.id) } : {}),
    });
  });
  adminAlias(app, "patch", "/api/items/:id", async (c) => {
    const id = Number(c.req.param("id"));
    const body = await jsonObject<ItemStateBody>(c);
    // P2-4：双写入口必须封死。同时带 ADMIN_TOKEN 与登录 cookie 时，这个接口写 items 全局列，
    // 而列表/详情/统计对有登录用户的请求一律读 user_item_states —— 写一处读另一处，
    // 管理员点完收藏，自己刷新就「消失」（审查实测：PATCH 200、items 被改、user_item_states 无行、
    // 随后详情 starred:false）。
    //
    // 判据必须是「有 user 会话**且不是管理员**」（审查 R2-P1-1）：
    // 前端 installAuthFetch 对所有 /api/* 自动附 Bearer ADMIN_TOKEN，管理员在浏览器里登录过成员账号
    // 就同时带 cookie + token；旧判据只看 user 会话，于是「管理员用管理面板点关闭」被 400 挡掉，
    // 而错误文案让管理员改走 /api/me —— 那条只写个人视图、站点条目仍然是 active，照做也修不好。
    // 管理员带不带 cookie 都该拿到管理语义；普通登录用户才必须走 /api/me/*。
    const requester = identityOf(c);
    if (requester.user && !requester.isAdmin) {
      return c.json({ error: "已登录用户的个人状态请用 /api/me/items/:id；管理动作请用 /api/admin/items/:id/classification（需 ADMIN_TOKEN）" }, 400);
    }
    // items 上的这几列是自建站的「全局个人状态」，而公开站把同一个接口当作管理写入口（管理员改条目标题/状态）。
    // 公开站只有管理员能走到这里，但不能让管理操作顺手改掉站长的个人喜好：只放行 status / read。
    if (isPublicSite && (typeof body.starred === "boolean" || typeof body.liked === "boolean" || body.opened === true)) {
      return c.json({ error: "公开站的收藏与点赞请用 /api/me/items/:id" }, 400);
    }
    // 写入片段与 /api/self/items/:id 共用同一份（见 itemsStateAssignments）：两条路径的状态永远同步。
    if (!writeItemsState(id, body)) return c.json({ error: "nothing to update" }, 400);
    if (typeof body.status === "string") resyncBlockedForItem(id);
    // 写响应只回状态字段（审查必改第 8 条）：以前回整条 shape(row)，于是「详情 GET 已经 404」
    // 的条目（软删 / 非 active / 隐藏分类）还能从 PATCH 的 200 里读到标题、正文与站长的软删时间 ——
    // 详情与写入口的可见性判据必须一致，写入口不该成为第二个读入口。
    const row = get<ItemRow>("SELECT * FROM items WHERE id = ?", id);
    return row
      ? c.json({ ok: true, id, status: row.status, ...itemStateFlags(row, viewerOf(c)) })
      : c.json({ error: "not found" }, 404);
  });

  adminAlias(app, "post", "/api/items/batch", async (c) => {
    const body = await jsonObject<{ ids?: unknown; action?: unknown }>(c);
    if (!Array.isArray(body.ids) || !body.ids.length || typeof body.action !== "string" || !body.action) {
      return c.json({ error: "ids 与 action 必填" }, 400);
    }
    // 与 PATCH /api/items/:id 同一条口径（P2-4 + R2-P1-1）：非管理员的登录用户只能写 user_item_states，
    // 这条批量入口会把状态写进 items 全局列 —— 双写入口必须一起堵；管理员带 cookie 不受影响。
    const requester = identityOf(c);
    if (requester.user && !requester.isAdmin) {
      return c.json({ error: "已登录用户的个人状态请用 /api/me/items/batch；管理动作请用统计/管理接口（需 ADMIN_TOKEN）" }, 400);
    }
    // 与 /api/me/items/batch 统一（审查 R2-P1-2）：超过 200 显式 400，不再 slice(0,200) 静默丢弃。
    if (body.ids.length > 200) return c.json({ error: "单次最多 200 条" }, 400);
    const ids = body.ids.filter((n): n is number => Number.isInteger(n) && (n as number) > 0);
    if (!ids.length) return c.json({ updated: 0 });
    // 与 /api/me/items/batch、/api/self/items/batch 统一（审查 R3-P2-3）：id 不存在必须显式 404，
    // 而不是 UPDATE 命中 0 行后照常回 200 {"updated":N} —— 那个 N 是谎报，运维会误以为改成功了。
    const unique = [...new Set(ids)];
    const known = new Set(
      all<{ id: number }>(`SELECT id FROM items WHERE id IN (${unique.map(() => "?").join(",")})`, ...unique).map((r) => r.id),
    );
    const missing = unique.filter((itemId) => !known.has(itemId));
    if (missing.length) {
      return c.json({ error: `条目不存在：${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " 等" : ""}`, missing: missing.length }, 404);
    }
    // 与 PATCH /api/items/:id 同一条口径：公开站上 items.liked 是站长的个人喜好，管理动作不能顺手改。
    const statusAction = body.action === "like" || body.action === "unlike";
    if (isPublicSite && statusAction) return c.json({ error: "公开站的收藏与点赞请用 /api/me/items/:id" }, 400);
    // 与 /api/self/items/batch 共用同一份动作表（见 itemsBatchAssignments）：两边不会写岔。
    if (!writeItemsStateBatch(ids, body.action, resyncBlockedForItem)) {
      return c.json({ error: "unsupported action" }, 400);
    }
    return c.json({ ok: true, updated: ids.length });
  });

  /* ================================================================== *
   * 自建站：个人状态写入口（/api/self/*）
   *
   * 为什么需要它：自建站和公开站一样，个人状态只有一份（没登录时就是 items 上那几列），
   * 但 /api/items/:id 在自建站属于「管理写入口」——production 部署且没配 ADMIN_TOKEN 时整个管理区锁死，
   * 于是点赞/收藏/标已读全都写不进去。这里开一条对等的替代通道：
   *   - 纯个人列（starred/starred_at、liked/liked_at、read_at）走 itemsStateAssignments，
   *     但请求体必须先过 pickPersonalColumns —— 那份片段含 status 分支，原始 body 直接喂进去
   *     会绕过下面的受限校验（审查 R3-P0-1）；
   *   - status 是**受限**字段：只允许 active <-> ignored 的「不想看 / 恢复」往返，
   *     且只对当前状态本来就是 active 或 ignored 的条目生效（见 writePersonalVisibility）；
   *     expired（到期下线）与 review（待复核）一律 400 —— 那是站点内容状态，不是用户偏好。
   *     这条限制不能靠「先写个人列」实现，必须先校验再写，两步同事务（否则校验前状态已被改写）；
   *   - 站点配了 ADMIN_TOKEN 就必须带它（401），没设密码的自建站保持开放（向后兼容）；
   *   - 鉴权位置在 loginWallReject 之后、管理区门禁之前；注意自建站 loginWallActive() 恒 false，
   *     所以匿名者能走到这里，真正的闸是上面的 token 与受限 status；
   *   - 只认 SITE_MODE=selfhost，公开站一律 404（不是 403：不暴露路径存在性）。
   * 公开站已登录用户走 /api/me/*，URL 里带 me 才读得出「这是谁的数据」。
   * 单条写入片段与 /api/items/* 共用 itemsStateAssignments（写入前先剔除 status）；
   * 批量动作表**不共用**（itemsBatchAssignments 含 unrestricted 的 ignore/restore，
   * 个人通道的 ignore/restore 走下面那段独立的受限实现）。
   * ================================================================== */

  app.patch("/api/self/items/:id", async (c) => {
    const id = Number(c.req.param("id"));
    if (!Number.isSafeInteger(id) || id < 1) return c.json({ error: "条目 ID 无效" }, 400);
    const body = await jsonObject<ItemStateBody>(c);
    // status 是**受限**字段：只允许 active <-> ignored 的「不想看 / 恢复」往返，
    // expired / review 这类站点内容状态一律拒绝（见 writePersonalVisibility）。
    // 静默丢弃会让前端以为「关闭成功」，所以显式 400 并说清原因。
    const wantsStatus = hasStatusField(body);
    if (wantsStatus && body.status !== "active" && body.status !== "ignored") {
      return c.json({ error: "个人通道只能把条目标为 ignored 或恢复 active；expired / review 属于站点内容状态，请用管理入口" }, 400);
    }
    // 个人列必须是**剔除 status 的副本**：writeItemsState 与 /api/items 共用 itemsStateAssignments，
    // 那份片段含 status 分支；直接喂原始 body 会先把 expired/review 改成 active/ignored，
    // 让紧接着的受限校验形同虚设（审查 R3-P0-1，实测可复活 expired）。
    const personal = pickPersonalColumns(body);
    const writable = SELF_WRITABLE_KEYS.some((key) => typeof personal[key] === "boolean");
    if (!writable && !wantsStatus) return c.json({ error: "nothing to update" }, 400);
    if (!get("SELECT id FROM items WHERE id = ?", id)) return c.json({ error: "not found" }, 404);
    // 两步放进同一个事务：受限可见性先做（被拒就一步都不写），再写个人列；
    // 任何一步抛错整体回滚，不会留下「starred 已落库、status 被拒」的半写（审查 R3-P2-2）。
    let statusRejected: PersonalVisibilityResult | null = null;
    tx(() => {
      if (wantsStatus) {
        const result = writePersonalVisibility(id, body.status as "active" | "ignored");
        if (result !== "ok") {
          statusRejected = result;
          return;
        }
      }
      if (writable) writeItemsState(id, personal);
    });
    if (statusRejected === "ai-closed") {
      // 审查必改第 7 条：AI 判噪关闭的条目不给个人通道复活（它对访客本就不可见）。
      return c.json({ error: "这条是 AI 判定关闭的（不是你自己关掉的），不能从个人通道恢复；请用管理入口 /api/items/:id" }, 400);
    }
    if (statusRejected) {
      return c.json({ error: "这条当前的状态是 expired 或 review，不能从个人通道改；请用管理入口 /api/items/:id" }, 400);
    }
    if (wantsStatus) resyncBlockedForItem(id);
    // 同 /api/items/:id：写响应只回状态字段（审查必改第 8 条），不回传条目内容。
    const row = get<ItemRow>("SELECT * FROM items WHERE id = ?", id);
    return row
      ? c.json({ ok: true, id, status: row.status, ...itemStateFlags(row, viewerOf(c)) })
      : c.json({ error: "not found" }, 404);
  });

  app.post("/api/self/items/batch", async (c) => {
    const body = await jsonObject<{ ids?: unknown; action?: unknown }>(c);
    if (!Array.isArray(body.ids) || !body.ids.length || typeof body.action !== "string" || !body.action) {
      return c.json({ error: "ids 与 action 必填" }, 400);
    }
    // 与 /api/me/items/batch 同一套边界（审查 R2-P1-2）：超过 200 显式 400，不静默截断——
    // 匿名通道返回 updated:200 而实际只写 200 条，会让「全部标为已读」的提示骗人。
    if (body.ids.length > 200) return c.json({ error: "单次最多 200 条" }, 400);
    const ids = body.ids.filter((n): n is number => Number.isInteger(n) && (n as number) > 0);
    if (!ids.length) return c.json({ updated: 0 });
    // 动作白名单：ignore/restore 走受限的「不想看」通道（只对 active<->ignored 生效，见 writePersonalVisibility），
    // 其余是纯个人列动作。expired / review 的复活不在这条通道里。
    const SELF_ACTIONS = ["read", "unread", "like", "unlike", "ignore", "restore"] as const;
    if (!(SELF_ACTIONS as readonly string[]).includes(body.action)) {
      return c.json({ error: "不支持的动作" }, 400);
    }
    const unique = [...new Set(ids)];
    const known = new Set(
      all<{ id: number }>(`SELECT id FROM items WHERE id IN (${unique.map(() => "?").join(",")})`, ...unique).map((r) => r.id),
    );
    const missing = unique.filter((itemId) => !known.has(itemId));
    if (missing.length) {
      return c.json({ error: `条目不存在：${missing.slice(0, 5).join(", ")}${missing.length > 5 ? " 等" : ""}`, missing: missing.length }, 404);
    }
    const now = new Date().toISOString();
    // 受限动作先算好「哪些条目允许改」：expired / review 不参与 ignore/restore，
    // 整批里只要有一条不允许就整批拒绝（与「缺失 id → 404 整批不写」同一套原子语义）。
    if (body.action === "ignore" || body.action === "restore") {
      const next = body.action === "ignore" ? "ignored" : "active";
      const rows = all<{ id: number; status: string; ignored_by: string | null }>(
        `SELECT id, status, ignored_by FROM items WHERE id IN (${unique.map(() => "?").join(",")})`,
        ...unique,
      );
      const blocked = rows.filter((r) => r.status !== "active" && r.status !== "ignored");
      if (blocked.length) {
        return c.json({
          error: `有 ${blocked.length} 条当前不是 active/ignored（expired 或 review），不能从个人通道改；请用管理入口`,
          blocked: blocked.slice(0, 5).map((r) => r.id),
        }, 400);
      }
      // 审查必改第 7 条：AI 判噪关闭的条目不能从个人通道恢复（私人批量入口也一样）。
      // 判据与 writePersonalVisibility 逐字一致：只认 ignored_by='ai'，**不用 ai_keep 反推**
      // （复验第 1 条：老库历史行 ignored_by 为 NULL，属于「来源不明 = 人工」，必须可恢复）。
      if (next === "active") {
        const aiClosed = rows.filter((r) => r.ignored_by === "ai");
        if (aiClosed.length) {
          return c.json({
            error: `有 ${aiClosed.length} 条是 AI 判定关闭的（不是你自己关掉的），不能从个人通道恢复；请用管理入口`,
            blocked: aiClosed.slice(0, 5).map((r) => r.id),
          }, 400);
        }
      }
      // 关闭方向：只有 active → ignored 这一跳写人工来源（复验第 7 条），
      // 已经 ignored 的行保持原归因（COALESCE），否则 AI 的 'ai' 会被一次重复关闭洗成 'user'。
      const previous = new Map(rows.map((r) => [r.id, r.status]));
      tx(() => {
        for (const itemId of ids) {
          if (next === "active") {
            // restore 必须同时清软删标记，否则 retention 软删过的条目恢复后仍然不可见（R3-P1-1）。
            run("UPDATE items SET status = 'active', ignored_at = NULL, ignored_by = NULL, deleted_at = NULL WHERE id = ?", itemId);
            continue;
          }
          run(
            "UPDATE items SET status = 'ignored', ignored_at = CASE WHEN status = 'ignored' THEN ignored_at ELSE ? END, ignored_by = COALESCE(?, ignored_by) WHERE id = ?",
            now,
            previous.get(itemId) === "ignored" ? null : "user",
            itemId,
          );
        }
      });
      for (const itemId of ids) resyncBlockedForItem(itemId);
      return c.json({ ok: true, updated: ids.length });
    }
    tx(() => {
      for (const itemId of ids) writeItemsState(itemId, body.action === "read" ? { read: true } : body.action === "unread" ? { read: false } : body.action === "like" ? { liked: true } : { liked: false });
    });
    return c.json({ ok: true, updated: ids.length });
  });





  app.get("/api/self/preferences", (c) => {
    const profile = buildPreferenceProfile(SELFHOST_USER_ID, Date.now(), true);
    return c.json(serializePreferenceProfile(profile));
  });

  app.patch("/api/self/preferences", async (c) => {
    const body = await jsonObject<{ overrides?: unknown; resetManual?: unknown; resetAuto?: unknown; replaceAll?: unknown }>(c);
    const result = applyPreferencePatch(SELFHOST_USER_ID, body, true);
    if (!result.ok) return c.json({ error: result.error }, 400);
    return c.json(result.data);
  });

  app.post("/api/self/exposures", async (c) => {
    const body = await jsonObject<{ itemIds?: unknown; item_ids?: unknown; source?: unknown; kind?: unknown }>(c);
    const parsed = parseExposureRequest(body, "web");
    if (!parsed.ok) return c.json({ error: parsed.error }, 400);
    const res = recordUserExposure(SELFHOST_USER_ID, parsed.source, parsed.itemIds, { activeOnly: false });
    return c.json({ ok: true, recorded: res.recorded, skipped: res.skipped });
  });

  // ---- 分类口径（前端/第三方客户端据此渲染，与主页频道保持同一份定义）----
  app.get("/api/taxonomy", (c) => {
    const snapshot = getChannelsSnapshot();
    // 存储里的配置坏了要能排查，但错误串只给管理员：普通用户与游客静默用出厂频道，
    // 不把内部校验细节（哪个分类不存在、JSON 哪里坏了）透露给公开响应。
    const channelsError = identityOf(c).isAdmin ? (snapshot.error ?? null) : null;
    return c.json({
      categories: CATEGORY_KEYS.map((key) => ({ key, label: CATEGORY_LABEL[key], desc: CATEGORY_DESC[key] })),
      groups: CATEGORY_GROUPS,
      // channels 是运行时（可配置）频道，含 visible:false 的；defaultChannels 是出厂快照，供面板「恢复出厂」对照
      channels: snapshot.channels,
      // 配置损坏时的具体原因（仅管理员可见，其余为 null）
      channelsError,
      defaultChannels: DEFAULT_CHANNELS,
      // 版本号：写接口必须原样带回，落后就 409（两个页面各改一行时不会互相覆盖）
      channelsVersion: snapshot.version,
      kinds: KIND_ORDER.map((key) => ({ key, label: KIND_LABEL[key] })),
      obtains: OBTAIN_KEYS.map((key) => ({ key, label: OBTAIN_LABEL[key] })),
    });
  });
  app.get("/api/stats", (c) => {
    const q = c.req.query();
    const viewer = identityOf(c);
    const queryScope: QueryScope = {
      userId: viewer.user?.id ?? null,
      publicMode: viewer.siteMode === "public",
      // 「能看到全状态」只给**通过管理凭据认证**的站长（复验第 6 条：隐式管理员不算）。
      adminView: viewer.isAdmin && viewer.adminVerified,
      hideGlobalState: globalStateHidden(viewer),
    };
    const statsRules = blockRulesFor(viewer);
    /**
     * 统计口径 = 可见性口径（审查必改第 5 条）。
     *
     * 以前 totals/last24h 只有 `deleted_at IS NULL` + 隐藏分类，根本没有 status 判据 ——
     * 于是游客的 last24h 把 ignored / expired 也算了进去（实测 5 条，列表里只看得到 3 条），
     * 「总数 - 可见分类之和」还能反推出隐藏分类的日增量。现在统一走 visibleItemsWhere：
     *   - 公开站游客 / 普通成员：只能是 active（且不含自己关掉的、不含隐藏分类）；
     *   - 管理员：全部未软删行（与改动前一致，运维面板要能看到 expired/ignored 的量）。
     */
    const visible = visibleItemsWhere(queryScope, statsRules);
    const statsCutoff = new Date(Date.now() - 14 * 86_400_000).toISOString();
    /**
     * 游客个人口径（审查 R2-P1-4 / R8 的剩余部分）：
     * 公开站未登录访客既看不到站长的全局个人列，也看不到隐藏分类。
     * 列表 / 详情 / RSS / 日报 / 热点早已过 guestHiddenClause，只有 /api/stats 的聚合漏了 ——
     * 无筛选时 byCategory 直接把 pan:6 给出去（列表里这些条目是藏的），
     * unread 则读 items.read_at（站长读过几条能被反推）。
     * 这里把「隐藏分类」下推到每一条聚合；unread 在游客分支改用「可见的 active 条数」
     * （buildItemsQuery 里 q.unread 对游客本来就是 no-op，两侧口径要一致）。
     * 自建站 / 已登录用户 guestHiddenClause 返回 null，聚合 SQL 与改动前逐字节一致。
     */
    const guestHidden = guestHiddenClause({ publicMode: queryScope.publicMode, userId: queryScope.userId });
    const guestFilter = guestHidden ? guestHidden.clause : "";
    const guestFilterSql = guestFilter ? ` AND ${guestFilter}` : "";
    const guestParams = guestHidden?.params ?? [];
    const totals = get<{
      total: number;
      active: number;
      starred: number;
      expired: number;
      withCodes: number;
      unread: number;
      aiKept: number;
      aiRejected: number;
      cleanFree: number;
    }>(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active,
              SUM(CASE WHEN starred=1 THEN 1 ELSE 0 END) AS starred,
              SUM(CASE WHEN expires_at IS NOT NULL AND expires_at <= ? THEN 1 ELSE 0 END) AS expired,
              SUM(CASE WHEN status='active' AND codes != '[]' AND codes != '' THEN 1 ELSE 0 END) AS withCodes,
              SUM(CASE WHEN ai_keep = 1 THEN 1 ELSE 0 END) AS aiKept,
              SUM(CASE WHEN ai_keep = 0 THEN 1 ELSE 0 END) AS aiRejected,
              SUM(CASE WHEN ai_keep = 1 AND COALESCE(obtain,'free') = 'free' AND COALESCE(published_at, first_seen_at) >= ? THEN 1 ELSE 0 END) AS cleanFree,
              SUM(CASE WHEN status='active' AND read_at IS NULL THEN 1 ELSE 0 END) AS unread
       FROM items WHERE ${visible.where.join(" AND ")}`,
      new Date().toISOString(),
      statsCutoff,
      ...visible.params,
    );

    const hasChannelFilter = Boolean(
      q.preset || q.kind || q.obtain || q.excludeFriction || q.aiOnly || q.hideRejected || q.unexpired || q.freeOnly || q.maxPrice ||
      q.source || q.search || q.since || q.lang || q.hasCodes || q.expiring || q.starred ||
      q.unread || q.subscribed || q.minScore || q.status,
    );
    let byCategory: { category: string | null; n: number }[];
    if (hasChannelFilter) {
      const { category: _omit, ...restQ } = q;
      const rules = statsRules;
      const { where, params } = buildItemsQuery(restQ, rules, false, queryScope);
      const clause = where.length ? `WHERE ${where.join(" AND ")}` : "";
      byCategory = all<{ category: string | null; n: number }>(
        `SELECT category, COUNT(*) AS n FROM items ${clause} GROUP BY category ORDER BY n DESC`,
        ...params,
      );
    } else {
      // 无筛选分支：以前完全不过 guestHiddenClause，游客能拿到隐藏分类的名字与条数（R2-P1-4 证据 pan:6）。
      byCategory = all<{ category: string | null; n: number }>(
        `SELECT category, COUNT(*) AS n FROM items WHERE status='active' AND deleted_at IS NULL${guestFilterSql} GROUP BY category ORDER BY n DESC`,
        ...guestParams,
      );
    }
    const byKind = all<{ kind: string | null; n: number }>(
      `SELECT COALESCE(kind, 'freebie') AS kind, COUNT(*) AS n FROM items WHERE status='active' AND deleted_at IS NULL${guestFilterSql} GROUP BY kind ORDER BY n DESC`,
      ...guestParams,
    );
    const bySource = all<{ source_id: string; n: number }>(
      `SELECT source_id, COUNT(*) AS n FROM items WHERE status='active' AND deleted_at IS NULL${guestFilterSql} GROUP BY source_id ORDER BY n DESC`,
      ...guestParams,
    );
    // last24h 同样要过游客口径：它的语义是「最近一天新增多少条」，游客能看到的条目里
    // 不该包含隐藏分类；不过滤就能用「总数 - 可见分类之和」反推出隐藏分类的日增量
    // （审查 R3-P3-1：R8 声称「隐藏分类下推到每一条聚合」，而这里和下面的 price 都漏了）。
    const last24h = get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM items WHERE COALESCE(published_at, first_seen_at) >= ? AND ${visible.where.join(" AND ")}`,
      new Date(Date.now() - 86_400_000).toISOString(),
      ...visible.params,
    );
    const id = identityOf(c);
    // 与列表 / 详情同一口径：有登录用户就统计该用户的个人状态。
    const pubUser = id.user?.id ?? null;
    const userTotals = pubUser
      ? get<{ starred: number; hidden: number; read: number }>(
          // read 只统计**当前仍可见**的条目：以前把已失效/已软删条目的已读状态也算进来，
          // 「未读 = 可见 active 数 - 已读数」会算出负数（实测 active=0、unread=-2）。
          `SELECT SUM(s.starred) AS starred, SUM(s.hidden) AS hidden,
                  SUM(CASE WHEN s.read_at IS NOT NULL AND EXISTS (
                        SELECT 1 FROM items WHERE items.id = s.item_id AND ${visible.where.join(" AND ")}
                      ) THEN 1 ELSE 0 END) AS read
             FROM user_item_states s WHERE s.user_id = ?`,
          ...visible.params,
          pubUser,
        )
      : undefined;
    const blockRules =
      pubUser
        ? (get<{ n: number }>("SELECT COUNT(*) AS n FROM user_block_rules WHERE user_id = ? AND enabled = 1", pubUser)?.n ?? 0)
        : (get<{ n: number }>("SELECT COUNT(*) AS n FROM block_rules WHERE enabled = 1")?.n ?? 0);

    // P3-2：当前访问者不是 items 全局个人列的主人时（公开站任何人 / 有登录用户 /
    // 自建站开了登录的匿名访客，见 globalStateHidden），列表/详情/related 都已经清零，
    // 统计聚合不能漏 —— 否则 tourists 能反推站长收藏/读过多少条。
    // 只清 starred / unread 这两个个人口径字段：total/active/expired 等是站点内容量。
    // 自建站未登录且没开登录时必须保持原样：那种形态下 items 这几列就是「本人」的状态。
    const guestStarredHidden = !pubUser && globalStateHidden(viewer);
    return c.json({
      totals: {
        total: totals?.total ?? 0,
        active: totals?.active ?? 0,
        starred: userTotals ? (userTotals.starred ?? 0) : guestStarredHidden ? 0 : (totals?.starred ?? 0),
        expired: totals?.expired ?? 0,
        withCodes: totals?.withCodes ?? 0,
        // 不是本人时没有服务端已读状态：items.read_at 是站长的，直接返回会让「站长读过几条」被反推。
        // 与 buildItemsQuery 里 q.unread 对游客是 no-op 的口径一致 → 恒返回可见的 active 条数。
        unread: userTotals
          // 未读不能为负（审查必改第 5 条）：read 已经只在可见 active 里统计，这里再兜一次零 ——
          // 条目失活后它自己的已读状态会被算出去，但「active 数 - 已读数」的减法本身不该假设 ≥ 0。
          ? Math.max(0, (totals?.active ?? 0) - (userTotals.read ?? 0))
          : guestStarredHidden
            ? (totals?.active ?? 0)
            : Math.max(0, totals?.unread ?? 0),
        last24h: last24h?.n ?? 0,
        blockRules,
        aiKept: totals?.aiKept ?? 0,
        aiRejected: totals?.aiRejected ?? 0,
        cleanFree: totals?.cleanFree ?? 0,
      },
      byCategory,
      byKind,
      bySource,
      // 价格分布同理：只统计当前访问者可见的条目，否则隐藏分类的价格结构也能被反推。
      price: get<{ free: number; under5: number; under10: number; known: number }>(
        `SELECT SUM(CASE WHEN is_free = 1 OR price = 0 THEN 1 ELSE 0 END) AS free,
                SUM(CASE WHEN price IS NOT NULL AND price > 0 AND price <= 5 THEN 1 ELSE 0 END) AS under5,
                SUM(CASE WHEN price IS NOT NULL AND price > 5 AND price <= 10 THEN 1 ELSE 0 END) AS under10,
                SUM(CASE WHEN price IS NOT NULL OR is_free = 1 THEN 1 ELSE 0 END) AS known
         FROM items WHERE status = 'active' AND deleted_at IS NULL${guestFilterSql}`,
        ...guestParams,
      ),
      features: { ai: aiEnabled, push: pushEnabled, pushChannel: config.pushChannel },
    });
  });

  app.get("/api/hot", (c) => {
    const viewer = identityOf(c);
    // 热点报告是站级聚合，但「能看到哪些分类」是个人的：游客口径传进去，缓存键会跟着变。
    const guestHidden = guestHiddenClause({ publicMode: viewer.siteMode === "public", userId: viewer.user?.id ?? null });
    return c.json(buildHotReport(Number(c.req.query("hours") ?? 24), c.req.query("scope"), guestHidden?.params ?? []));
  });

  app.get("/api/source-quality", (c) => {
    const days = Number(c.req.query("days") ?? 7);
    const safeDays = Math.min(Math.max(Math.round(days) || 7, 1), 90);
    return c.json({ days: safeDays, sources: sourceQuality(safeDays) });
  });
}
