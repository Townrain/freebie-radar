import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Hono } from "hono";

/**
 * P1 个性化重排（issue #18 第一阶段）。
 *
 * 口径：曝光位置来自 user_push_logs.item_ids 顺序，行为来自 user_item_states。
 * 这里把「无偏好必须逐条一致」放在最前面——它是这次改动唯一可能悄悄破坏现有列表的地方，
 * 其余用例验证倍数公式、钳制、位置权重、半衰期与排序稳定性。
 */

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.ADMIN_TOKEN = "";
process.env.AI_BASE_URL = "";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const {
  clearPersonalizeCache,
  MIN_MULTIPLIER,
  MAX_MULTIPLIER,
  MIN_TOTAL_MULTIPLIER,
  behaviorWeight,
  buildCategoryMultipliers,
  buildPreferenceProfile,
  parseExposureIds,
  positionWeight,
  reorderByPreference,
  scoreItemMultiplier,
  SELFHOST_USER_ID,
  timeDecay,
} = await import("../src/server/personalize.ts");
const { clusterOfCategory, verifyRankClusterPartition } = await import("../src/server/rank/clusters.ts");
const { registerApi } = await import("../src/server/routes.ts");

const DAY = 86_400_000;
const NOW = Date.now();
const iso = (daysAgo: number) => new Date(NOW - daysAgo * DAY).toISOString();

let app: Hono;
before(() => {
  db.migrate();
  app = new Hono();
  registerApi(app);
});
after(() => db.closeDb());

let seq = 0;
const nextId = () => ++seq;

function makeUser(): number {
  const n = nextId();
  const now = new Date().toISOString();
  const result = db.run(
    "INSERT INTO users (linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (?, ?, ?, ?, ?)",
    900_000 + n,
    `personalize-${n}`,
    `rss-${n}`,
    now,
    now,
  );
  return Number(result.lastInsertRowid);
}

/** 标题用完全无关的单字词，避免跨源聚类把测试条目并成一簇 */
const WORDS = [
  "Zephyr", "Quasar", "Nimbus", "Orchard", "Lantern", "Compass", "Mercury", "Willow",
  "Falcon", "Basalt", "Coral", "Dune", "Ember", "Frost", "Glacier", "Harbor",
  "Indigo", "Jasper", "Kelp", "Lumen", "Meadow", "Nectar", "Onyx", "Prairie",
  "Ridge", "Summit", "Tundra", "Umber", "Vortex", "Walnut", "Xenon", "Yarrow",
];

function makeItem(
  category: string,
  score: number,
  publishedDaysAgo: number,
  extra: { kind?: string | null; obtain?: string | null; sourceId?: string } = {},
): number {
  const n = nextId();
  const published = iso(publishedDaysAgo);
  const result = db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, category, kind, obtain, score, published_at, first_seen_at, last_seen_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    extra.sourceId ?? "test-source",
    `ext-${n}`,
    `https://example.com/personalize/${n}`,
    `https://example.com/personalize/${n}`,
    `${WORDS[(n - 1) % WORDS.length]!}${n}`,
    category,
    extra.kind ?? "freebie",
    extra.obtain ?? "free",
    score,
    published,
    published,
    published,
  );
  return Number(result.lastInsertRowid);
}

function pushLog(userId: number, ids: number[], daysAgo = 0): void {
  db.run(
    "INSERT INTO user_push_logs (user_id, kind, item_ids, text, count, ok, created_at) VALUES (?, 'digest', ?, '', ?, 1, ?)",
    userId,
    JSON.stringify(ids),
    ids.length,
    iso(daysAgo),
  );
}

function setState(
  userId: number,
  itemId: number,
  patch: { starred?: boolean; liked?: boolean; read?: boolean; opened?: boolean; hidden?: boolean; daysAgo?: number },
): void {
  const at = iso(patch.daysAgo ?? 0);
  db.run(
    `INSERT INTO user_item_states (user_id, item_id, hidden, starred, liked, read_at, opened_at, starred_at, liked_at, hidden_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, item_id) DO UPDATE SET
       hidden = excluded.hidden, starred = excluded.starred, liked = excluded.liked,
       read_at = excluded.read_at, opened_at = excluded.opened_at,
       starred_at = excluded.starred_at, liked_at = excluded.liked_at, hidden_at = excluded.hidden_at,
       updated_at = excluded.updated_at`,
    userId,
    itemId,
    patch.hidden ? 1 : 0,
    patch.starred ? 1 : 0,
    patch.liked ? 1 : 0,
    patch.read ? at : null,
    patch.opened ? at : null,
    patch.starred ? at : null,
    patch.liked ? at : null,
    patch.hidden ? at : null,
    at,
  );
}

const multipliersFor = (userId: number) => buildCategoryMultipliers(userId, NOW);

/** 建 n 条同类条目（指定分类与分数） */
function makeItems(category: string, n: number, score = 50, daysAgo = 0): number[] {
  return Array.from({ length: n }, (_, i) => makeItem(category, score, daysAgo + i / 1000));
}

const plainItems = (...entries: Array<[number, string, number]>) =>
  entries.map(([id, category, score]) => ({ id, category, score }));
const keyOf = (item: { category: string; score: number }) => item;

test("无行为、无曝光：倍数为空，重排结果与原顺序逐条一致", () => {
  const noLogs = makeUser();
  assert.equal(multipliersFor(noLogs).size, 0, "没有推送日志时不能算出偏好");

  // 有曝光但一条行为都没有：全被压到同一下限，那不是偏好而是噪声
  const exposedOnly = makeUser();
  const game = makeItems("game", 12);
  const ai = makeItems("ai", 12);
  pushLog(exposedOnly, [...game, ...ai]);
  assert.equal(multipliersFor(exposedOnly).size, 0, "只有曝光、没有行为时必须保持 1.0");

  const list = plainItems([3, "game", 80], [1, "ai", 60], [2, "game", 40], [4, "pan", 30]);
  const before = list.map((item) => item.id);
  const reordered = reorderByPreference(list, new Map(), keyOf);
  assert.deepEqual(reordered.map((item) => item.id), before);
  assert.deepEqual(list.map((item) => item.id), before, "重排不得就地修改入参");
});

test("冷启动：曝光去重后 < 20 或分类样本 < 5 时不做个性化", () => {
  const tooFew = makeUser();
  const fewGame = makeItems("game", 10);
  const fewAi = makeItems("ai", 9);
  pushLog(tooFew, [...fewGame, ...fewAi]);
  setState(tooFew, fewGame[0]!, { starred: true });
  assert.equal(multipliersFor(tooFew).size, 0, "18 条曝光不足 20，应保持原顺序");

  // 两个大样本分类能算出偏好；第三类只有 4 条样本 → 保持 1.0（不出现在 Map 里）
  const smallCategory = makeUser();
  const game = makeItems("game", 10);
  const ai = makeItems("ai", 10);
  const pan = makeItems("pan", 4);
  pushLog(smallCategory, [...game, ...ai]);
  pushLog(smallCategory, pan);
  setState(smallCategory, game[0]!, { starred: true });
  for (const id of game.slice(1)) setState(smallCategory, id, { read: true });
  for (const id of ai) setState(smallCategory, id, { read: true });
  for (const id of pan) setState(smallCategory, id, { starred: true });
  const multipliers = multipliersFor(smallCategory);
  assert.ok(multipliers.has("game") && multipliers.has("ai"));
  assert.equal(multipliers.has("pan"), false, "样本 < 5 的分类必须保持 1.0");
});

test("偏好倍数钳制在 [0.85, 1.15]", () => {
  const userId = makeUser();
  // 大样本高对比度：极端喜好(40 条全收藏) vs 三个零行为/全关闭类别，验证上下限钳制
  const game = makeItems("game", 40);
  const ai = makeItems("ai", 40);
  const pan = makeItems("pan", 40);
  const goods = makeItems("goods", 40);
  pushLog(userId, game);
  pushLog(userId, ai);
  pushLog(userId, pan);
  pushLog(userId, goods);
  for (const id of game) setState(userId, id, { starred: true });
  for (const id of ai) setState(userId, id, { hidden: true });

  const multipliers = multipliersFor(userId);
  assert.equal(multipliers.get("game"), MAX_MULTIPLIER, "极端喜好也必须被钳到 1.15");
  assert.equal(multipliers.get("ai"), MIN_MULTIPLIER, "极端厌恶也必须被钳到 0.85");
  for (const value of multipliers.values()) {
    assert.ok(value >= 0.85 && value <= 1.15, `倍数越界：${value}`);
  }
});

test("PBM 归一化位置去偏：任意批长均值恒为 1.0，后排正反馈比前排更能抬升偏好", () => {
  for (const n of [6, 12, 18, 30]) {
    let sum = 0;
    for (let i = 0; i < n; i += 1) sum += positionWeight(i, n);
    assert.ok(Math.abs(sum - n) < 1e-9, `批长 ${n} 的归一化位置权重之和必须等于 ${n}，实际 ${sum}`);
  }
  assert.ok(positionWeight(0, 18) > 2.7 && positionWeight(0, 18) < 2.75);
  assert.ok(positionWeight(17, 18) > 0.64 && positionWeight(17, 18) < 0.65);

  // 两组各 12 条曝光、各收藏 4 条；top 组总在前排(0..2)，bot 组总在后排(9..11)
  // 后排曝光倾向更低，仍愿意翻下去收藏说明真实兴趣更强 → bot 组倍数必须高于 top 组
  const userId = makeUser();
  const topCat = makeItems("pbm-top", 12);
  const midCat = makeItems("pbm-mid", 24);
  const botCat = makeItems("pbm-bot", 12);
  for (let batch = 0; batch < 4; batch += 1) {
    const slice = [
      ...topCat.slice(batch * 3, batch * 3 + 3),
      ...midCat.slice(batch * 6, batch * 6 + 6),
      ...botCat.slice(batch * 3, batch * 3 + 3),
    ];
    pushLog(userId, slice);
  }
  for (let i = 0; i < 4; i += 1) {
    setState(userId, topCat[i]!, { starred: true });
    setState(userId, botCat[i]!, { starred: true });
  }
  const multipliers = multipliersFor(userId);
  const topMult = multipliers.get("pbm-top") ?? 1;
  const botMult = multipliers.get("pbm-bot") ?? 1;
  assert.ok(botMult > topMult + 0.03, `PBM 反偏：后排收藏(${botMult}) 应高于前排同等收藏(${topMult})`);
});

test("同一类别只有「数量多」不产生虚高：全点开原文时保持 1.0", () => {
  const userId = makeUser();
  const game = makeItems("game", 30);
  const ai = makeItems("ai", 6);
  // 交错放入同一批，确保曝光位置分布一致，纯验证「30 条 vs 6 条」不因曝光量大产生虚高
  const mixed: number[] = [];
  for (let i = 0; i < 6; i += 1) {
    mixed.push(ai[i]!, ...game.slice(i * 5, i * 5 + 5));
  }
  pushLog(userId, mixed);
  // 用同等位置分布的两批验证（每条同等点开率 = 0.2）
  const user2 = makeUser();
  const g1 = makeItems("vol-big", 12);
  const g2 = makeItems("vol-big", 12);
  const s1 = makeItems("vol-small", 12);
  pushLog(user2, g1);
  pushLog(user2, g2);
  pushLog(user2, s1);
  for (const id of [...g1, ...g2, ...s1]) setState(user2, id, { opened: true });
  assert.equal(multipliersFor(user2).size, 0, "同样的打开行为不应因为曝光次数多两倍而抬高");
});

test("同一条同时收藏 + 点开原文：行为权重取 1.0，不叠加成 1.2（纯标已读为 0）", () => {
  assert.equal(behaviorWeight({ starred: 1, opened_at: iso(0), hidden: 0 }), 1);
  assert.equal(behaviorWeight({ starred: 0, opened_at: iso(0), hidden: 0 }), 0.2);
  assert.equal(behaviorWeight({ starred: 0, opened_at: null, read_at: iso(0), hidden: 0 }), 0);
  assert.equal(behaviorWeight({ starred: 0, opened_at: null, hidden: 1 }), -0.5);
  assert.equal(behaviorWeight({ starred: 0, opened_at: null, hidden: 0 }), 0);
  // 关闭必须压过「点开原文」：先点开再关掉是负反馈，不能因为 opened_at 有值就变 +0.2
  assert.equal(behaviorWeight({ starred: 0, opened_at: iso(0), hidden: 1 }), -0.5);

  // 两个分类行为完全一致：收藏+点开 vs 只收藏 → 偏好必须相同（Map 为空 = 双方都是 1.0）
  const userId = makeUser();
  const game = makeItems("game", 12);
  const ai = makeItems("ai", 12);
  pushLog(userId, game);
  pushLog(userId, ai);
  setState(userId, game[0]!, { starred: true, opened: true });
  setState(userId, ai[0]!, { starred: true });
  assert.equal(multipliersFor(userId).size, 0, "收藏+点开若被相加，两个分类的倍数就会分叉");
});

test("30 天半衰期：60 天前的收藏只剩约 1/4", () => {
  assert.equal(timeDecay(0), 1);
  assert.ok(Math.abs(timeDecay(30) - 0.5) < 1e-9);
  assert.ok(Math.abs(timeDecay(60) - 0.25) < 1e-9);

  const userId = makeUser();
  const stale = makeItems("game", 12);
  const fresh = makeItems("ai", 12);
  pushLog(userId, stale);
  pushLog(userId, fresh);
  for (let i = 0; i < 6; i += 1) {
    setState(userId, stale[i]!, { starred: true, daysAgo: 60 });
    setState(userId, fresh[i]!, { starred: true });
  }
  const multipliers = multipliersFor(userId);
  const staleMult = multipliers.get("game") ?? 1;
  const freshMult = multipliers.get("ai") ?? 1;
  assert.ok(staleMult < 1, `60 天前的收藏衰减后应低于全局均值，实际 ${staleMult}`);
  assert.ok(freshMult > 1, `刚收藏的分类应高于全局均值，实际 ${freshMult}`);
  assert.ok(freshMult - staleMult > 0.1, `新鲜收藏应明显高于 60 天前收藏（${freshMult} vs ${staleMult}）`);
});

test("hidden 降权生效：被关闭多的分类倍数 < 1", () => {
  const userId = makeUser();
  const game = makeItems("game", 12);
  const ai = makeItems("ai", 12);
  pushLog(userId, game);
  pushLog(userId, ai);
  for (const id of game) setState(userId, id, { hidden: true });
  for (const id of ai) setState(userId, id, { opened: true });
  const multipliers = multipliersFor(userId);
  assert.ok((multipliers.get("game") ?? 1) < 1, "被关闭的分类必须降权");
  assert.ok((multipliers.get("ai") ?? 1) > 1);
});

test("重排稳定性：分数 × 倍数相同时保持原相对顺序", () => {
  const list = plainItems([1, "game", 60], [2, "ai", 60], [3, "game", 60], [4, "ai", 60]);
  const reordered = reorderByPreference(list, new Map([["game", 1.1]]), keyOf);
  assert.deepEqual(reordered.map((item) => item.id), [1, 3, 2, 4]);

  // 倍数缺失 / 分类为空的条目按 1.0 参与，且不与有倍数的类别互换同分位置
  const sparse = plainItems([7, "pan", 100], [8, "game", 100], [9, "game", 50]);
  assert.deepEqual(reorderByPreference(sparse, new Map([["game", 1.2]]), keyOf).map((item) => item.id), [8, 7, 9]);
});

test("曝光解析：同一次推送里的重复条目保留首次出现的位置", () => {
  assert.deepEqual(parseExposureIds("[7, 8, 7, 9, 8]"), [7, 8, 9]);
  assert.deepEqual(parseExposureIds("[]"), []);
  assert.deepEqual(parseExposureIds("not json"), []);
  assert.deepEqual(parseExposureIds('{"a":1}'), []);
});

/* ------------------------------------------------------------------ *
 * API 层：personal=1 只在登录用户且显式传参时生效
 * ------------------------------------------------------------------ */

function sessionHeaders(userId: number): Record<string, string> {
  const sid = `personalize-session-${nextId()}`;
  const now = new Date().toISOString();
  db.run(
    "INSERT INTO sessions (id, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)",
    sid,
    userId,
    new Date(NOW + DAY).toISOString(),
    now,
  );
  return { cookie: `radar_session=${sid}` };
}

async function itemIds(url: string, headers: Record<string, string> = {}): Promise<number[]> {
  const response = await app.request(url, { headers });
  assert.equal(response.status, 200);
  const body = (await response.json()) as { items: Array<{ id: number }> };
  return body.items.map((item) => item.id);
}

test("API：登录用户无行为时 personal=1 与默认逐条一致；未登录时参数被忽略", async () => {
  const userId = makeUser();
  const headers = sessionHeaders(userId);
  // 用本用例专属分类，避免其它用例的条目混进列表（数据库是同一个内存库）
  const scope = "category=api-id-game,api-id-ai";
  for (let i = 0; i < 6; i += 1) makeItem(i % 2 === 0 ? "api-id-game" : "api-id-ai", 50 + i, i / 1000);

  const plain = await itemIds(`/api/items?limit=20&merge=0&${scope}`, headers);
  const personal = await itemIds(`/api/items?limit=20&merge=0&personal=1&${scope}`, headers);
  assert.ok(plain.length >= 6);
  assert.deepEqual(personal, plain, "没有偏好时 personal=1 不能改变任何顺序");

  const mergedPlain = await itemIds(`/api/items?limit=20&${scope}`, headers);
  const mergedPersonal = await itemIds(`/api/items?limit=20&personal=1&${scope}`, headers);
  assert.deepEqual(mergedPersonal, mergedPlain, "跨源合并路径同样必须逐条一致");

  // 自建模式（测试环境 SITE_MODE=selfhost）下未登录请求也会走个性化路径，
  // 但此时 items 上没有任何行为、也没有 digests 曝光，偏好为空 → 必须与不带参数完全一致。
  const anonymousPlain = await itemIds(`/api/items?limit=20&merge=0&personal=1&${scope}`);
  const anonymousDefault = await itemIds(`/api/items?limit=20&merge=0&${scope}`);
  assert.deepEqual(anonymousPlain, anonymousDefault, "自建模式无行为时 personal=1 不能改变顺序");
});

/** 有偏好（game）但分数更低（95 vs 100）的用户：只有 sort=score 时个性化才可能翻盘 */
function buildPreferenceUser(prefix: string) {
  const userId = makeUser();
  const headers = sessionHeaders(userId);
  const gameCat = `${prefix}-game`;
  const aiCat = `${prefix}-ai`;
  const game = makeItems(gameCat, 12, 95, 10);
  const ai = makeItems(aiCat, 12, 100, 1);
  pushLog(userId, [...game, ...ai]);
  setState(userId, game[0]!, { starred: true });
  for (const id of game.slice(1)) setState(userId, id, { read: true });
  for (const id of ai) setState(userId, id, { read: true });
  return { userId, headers, game, ai, scope: `category=${gameCat},${aiCat}` };
}

test("API：非按分数排序下 personal=1 与不带参数逐条一致", async () => {
  const { headers, scope } = buildPreferenceUser("api-noscore");
  for (const sort of [undefined, "newest", "oldest", "expiring", "price_asc"] as const) {
    const suffix = sort ? `&sort=${sort}` : "";
    const plain = await itemIds(`/api/items?limit=50&merge=0${suffix}&${scope}`, headers);
    const personal = await itemIds(`/api/items?limit=50&merge=0${suffix}&personal=1&${scope}`, headers);
    assert.deepEqual(personal, plain, `${sort ?? "默认"} 视图下 personal=1 不能改变任何顺序`);
  }
  // 合并路径同理：非 score 时不得重排这一页
  const mergedPlain = await itemIds(`/api/items?limit=50&sort=newest&${scope}`, headers);
  const mergedPersonal = await itemIds(`/api/items?limit=50&sort=newest&personal=1&${scope}`, headers);
  assert.deepEqual(mergedPersonal, mergedPlain);
});

test("API：sort=score 时 personal=1 生效，且不改条数与分页语义", async () => {
  const { headers, game, ai, scope } = buildPreferenceUser("api-score");

  const plain = await itemIds(`/api/items?limit=50&merge=0&sort=score&${scope}`, headers);
  const personal = await itemIds(`/api/items?limit=50&merge=0&sort=score&personal=1&${scope}`, headers);
  assert.deepEqual(plain, [...ai, ...game], "纯按分数时 ai(100) 在 game(95) 之前");
  assert.deepEqual(personal, [...game, ...ai], "个性化后偏好分类整体前移");
  assert.equal(personal.length, plain.length, "重排不能丢条目");
  assert.deepEqual(personal.slice().sort((a, b) => a - b), plain.slice().sort((a, b) => a - b));

  const page = await app.request(`/api/items?limit=5&merge=0&sort=score&personal=1&${scope}`, { headers });
  const body = (await page.json()) as { total: number; limit: number; offset: number; items: unknown[] };
  assert.equal(body.limit, 5);
  assert.equal(body.offset, 0);
  assert.equal(body.items.length, 5, "重排只作用于这一页，不改变 limit");
  assert.equal(body.total, 24, "total 仍然是召回总数，不受重排影响");

  const mergedPlain = await itemIds(`/api/items?limit=50&sort=score&${scope}`, headers);
  const mergedPersonal = await itemIds(`/api/items?limit=50&sort=score&personal=1&${scope}`, headers);
  assert.equal(mergedPlain[0], ai[0], "合并路径纯按分数时首条是 ai");
  assert.equal(mergedPersonal[0], game[0], "合并路径同样要应用个性化重排");
});

/* ------------------------------------------------------------------ *
 * 个人日报：候选集按偏好重排，条数 / 隐藏 / 屏蔽语义保持不变
 * ------------------------------------------------------------------ */

const { selectDailyDigestItems } = await import("../src/server/user-push.ts");
const { DEFAULT_SETTINGS } = await import("../src/server/push.ts");

/** 日报筛选全部放开，只留「候选集重排」这一条变量 */
const digestSettings = {
  ...DEFAULT_SETTINGS,
  maxAgeHours: 0,
  aiFallbackMode: "ignore_ai" as const,
  kinds: [],
  obtainModes: [],
  categories: [],
  maxPrice: null,
  dedupeByTitle: false,
};
const digestUser = (userId: number) => ({ userId, settings: digestSettings, useGlobalBlocks: false });

type DigestRow = {
  id: number;
  source_id: string;
  title: string;
  summary: string | null;
  url: string;
  category: string | null;
  kind: string | null;
  score: number;
  codes: string;
  price: number | null;
  is_free: number;
  obtain: string | null;
  expires_at: string | null;
  published_at: string | null;
  ai: string | null;
  canonical_id: number | null;
};

/** 与 user-push.ts 的候选查询同口径：按分数倒序召回 */
function digestRows(ids: number[]): DigestRow[] {
  return db.all<DigestRow>(
    `SELECT id, source_id, title, summary, url, category, kind, score, codes, price, is_free, obtain,
            expires_at, published_at, ai, canonical_id
       FROM items WHERE id IN (${ids.map(() => "?").join(",")}) ORDER BY score DESC, id ASC`,
    ...ids,
  );
}

test("个人日报：无偏好时候选顺序与截取条数与改动前逐条一致", () => {
  const user = makeUser();
  const low = makeItems("digest-plain-low", 8, 80);
  const high = makeItems("digest-plain-high", 8, 90);
  const rows = digestRows([...low, ...high]);
  const before = rows.map((row) => row.id);
  const picked = selectDailyDigestItems(digestUser(user), rows, 8);
  assert.deepEqual(picked.map((p) => p.row.id), before.slice(0, 8), "无偏好时必须保持原顺序原条数");
  assert.equal(picked.length, 8);
});

test("个人日报：有偏好时按 score×倍数重排，条数不变且上限仍是 12", () => {
  const { userId } = buildPreferenceUser("digest-personal");
  const scopeRows = digestRows(db.all<{ id: number }>("SELECT id FROM items WHERE category LIKE 'digest-personal-%'").map((r) => r.id));
  const picked = selectDailyDigestItems(digestUser(userId), scopeRows, 8);
  const ids = picked.map((p) => p.row.id);
  assert.equal(ids.length, 8, "重排不能改变条数");
  assert.equal(new Set(ids).size, ids.length, "重排不能引入重复条目");
  assert.ok(ids.every((id) => scopeRows.find((row) => row.id === id)?.category === "digest-personal-game"), "偏好分类（更低的原始分）必须整体前移");

  const capped = selectDailyDigestItems(digestUser(userId), scopeRows, 50);
  assert.equal(capped.length, 12, "候选集重排后仍按原来的 12 条上限截取");
});

test("个人日报：重排后隐藏与屏蔽条目仍被过滤", () => {
  const user = makeUser();
  const ids = makeItems("digest-filter", 12, 90);
  const rows = digestRows(ids);
  const hiddenId = rows[0]!.id;
  const blockedId = rows[1]!.id;
  setState(user, hiddenId, { hidden: true });
  db.run(
    "INSERT INTO user_block_rules (user_id, pattern, mode, scope, enabled, created_at) VALUES (?, ?, 'keyword', 'all', 1, ?)",
    user,
    rows[1]!.title,
    new Date().toISOString(),
  );

  const picked = selectDailyDigestItems(digestUser(user), rows, 12);
  const selected = picked.map((p) => p.row.id);
  assert.equal(selected.includes(hiddenId), false, "隐藏条目不能被重排捞回来");
  assert.equal(selected.includes(blockedId), false, "屏蔽条目不能被重排捞回来");
  assert.equal(selected.length, 10, "过滤后只剩 12 - 2 条");
  assert.deepEqual(selected, rows.map((row) => row.id).filter((id) => id !== hiddenId && id !== blockedId), "无偏好时过滤后的相对顺序也不变");
});


/* ------------------------------------------------------------------ *
 * 自建模式（selfhost）：没有登录用户，行为在 items 全局列、曝光在 digests
 * ------------------------------------------------------------------ */

/**
 * 自建模式的曝光来源：全局日报 item_ids（与个人推送日志无关）。
 *
 * 注意：多个用例共用同一个内存库，而 buildCategoryMultipliers 会把**所有** digests
 * 一起算进曝光池。所以每个用例开始前必须清掉此前遗留的 digests，
 * 否则前一个用例的曝光会稀释当前用例的偏好，导致倍数被抹平。
 */
function digestLog(ids: number[], daysAgo = 0): void {
  const at = iso(daysAgo);
  db.run(
    "INSERT INTO digests (date, item_ids, payload, created_at, kind) VALUES (?, ?, '{}', ?, 'daily')",
    at.slice(0, 10) + "-selfhost-" + nextId(),
    JSON.stringify(ids),
    at,
  );
}

/**
 * 每个自建用例开始前调用：清空曝光池 + 清掉偏好缓存。
 *
 * 两个必要动作：
 *   1. DELETE FROM digests —— buildCategoryMultipliers 会把所有 digests 一起算进曝光池，
 *      前一个用例遗留的曝光会稀释当前用例的偏好；且 digests.date 是主键，反复插入会冲突。
 *   2. clearPersonalizeCache() —— 偏好有 60s TTL + dbRevision 缓存，
 *      同一进程内连续调用会命中上一次的结果。
 */
/**
 * 自建用例的统一前置：清掉本文件自造的曝光与行为，再清偏好缓存。
 *
 * 契约：**本文件所有条目都必须走 makeItem()（source_id='test-source'）**。
 * 自建模式的曝光池是全部 digests、行为池是 items 全表，没有 user_id 能隔离；
 * 若有人往这个文件里插一条其它 source_id 的条目（例如走 ingestItems），
 * 它不会被清掉，会静默稀释后面每条用例的偏好。
 *
 * 缓存必须清：buildCategoryMultipliers 有 60s TTL + dbRevision 缓存，
 * 同一进程内连续调用会命中上一次的结果。
 */
function resetExposurePool(): void {
  db.run("DELETE FROM items WHERE source_id = 'test-source'");
  db.run("DELETE FROM user_item_states");
  db.run("DELETE FROM digests");
  clearPersonalizeCache();
}

/**
 * 自建模式的行为落点：items 全局列。
 *
 * 必须与 HTTP 写路径（routes.ts 的单条 PATCH 与 /api/items/batch）同口径：
 * 「用户关闭」同时写 status='ignored' 与 ignored_at；置回 active 时清掉 ignored_at。
 * 个性化只把「ignored + ignored_at 非空」认成用户负反馈——AI 审核队列把 review 改成 ignored
 * 时不写 ignored_at（那是机器的噪音判定）。只写 status 不写时间戳的夹具模拟的是 AI，不是用户，
 * 会让专门验证「用户关闭降权」的用例失真。
 */
function setItemBehavior(
  itemId: number,
  patch: { starred?: boolean; liked?: boolean; read?: boolean; opened?: boolean; ignored?: boolean; daysAgo?: number },
): void {
  const now = new Date().toISOString();
  if (patch.starred !== undefined) db.run("UPDATE items SET starred = ? WHERE id = ?", patch.starred ? 1 : 0, itemId);
  if (patch.liked !== undefined) db.run("UPDATE items SET liked = ? WHERE id = ?", patch.liked ? 1 : 0, itemId);
  if (patch.read !== undefined) db.run("UPDATE items SET read_at = ? WHERE id = ?", patch.read ? now : null, itemId);
  if (patch.opened !== undefined) db.run("UPDATE items SET opened_at = ? WHERE id = ?", patch.opened ? now : null, itemId);
  if (patch.ignored !== undefined) {
    db.run(
      "UPDATE items SET status = ?, ignored_at = ? WHERE id = ?",
      patch.ignored ? "ignored" : "active",
      patch.ignored ? now : null,
      itemId,
    );
  }
}

test("自建模式：items.liked 能算出偏好倍数（不依赖 user_item_states）", () => {
  resetExposurePool();
  // daysAgo 必须取近期：30 天半衰期下，300 天前的行为只剩 0.001，等于没有信号
  const liked = makeItems("sh-like-liked", 12, 90, 0);
  const other = makeItems("sh-like-other", 12, 95, 0);
  for (const id of liked) setItemBehavior(id, { liked: true });
  digestLog([...liked, ...other]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const likedMultiplier = multipliers.get("sh-like-liked");
  assert.ok(likedMultiplier !== undefined, "被点赞的分类必须拿到倍数");
  assert.ok(likedMultiplier! > 1, "点赞多的分类倍数应 > 1");
  assert.ok(multipliers.get("sh-like-other") === undefined || multipliers.get("sh-like-other")! < 1, "没有行为的分类不能被抬高");
});

test("自建模式：items.status='ignored' 视同 hidden 降权", () => {
  resetExposurePool();
  const ignored = makeItems("sh-ign-ignored", 12, 90, 0);
  const kept = makeItems("sh-ign-kept", 12, 95, 0);
  for (const id of ignored) setItemBehavior(id, { ignored: true });
  for (const id of kept) setItemBehavior(id, { liked: true });
  digestLog([...ignored, ...kept]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const ignoredMultiplier = multipliers.get("sh-ign-ignored");
  assert.ok(ignoredMultiplier !== undefined, "被关闭的分类应产生倍数");
  assert.ok(ignoredMultiplier! < 1, "被关闭的分类倍数应 < 1");
});

test("自建模式：先点开再关闭的类别必须降权，而不是被当成『点开过』抬高", () => {
  resetExposurePool();
  const dropped = makeItems("sh-ign-dropped", 12, 90, 0);
  const kept = makeItems("sh-ign-kept", 12, 95, 0);
  // 最常见的负反馈路径：点开看过（opened_at 有值），然后判定不想要、关掉（status=ignored）
  for (const id of dropped) setItemBehavior(id, { opened: true, read: true, ignored: true });
  for (const id of kept) setItemBehavior(id, { opened: true, read: true });
  digestLog([...dropped, ...kept]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const droppedMultiplier = multipliers.get("sh-ign-dropped");
  assert.ok(droppedMultiplier !== undefined, "被关闭的分类应产生倍数");
  assert.ok(droppedMultiplier! < 1, `点开又关掉必须降权，实际 ${droppedMultiplier}`);
  assert.ok((multipliers.get("sh-ign-kept") ?? 1) > 1, "点开原文的分类仍然算正信号");
});

test("自建模式：只有负反馈（关掉不想看的）时也必须降权", () => {
  resetExposurePool();
  // 自建站最典型的用法：日报里关掉不感兴趣的分类，一条正行为都没有。
  // 旧实现会把全局均值算成负数、再被 MIN_BASELINE 兜底，所有分类一起撞下限 → 判「无区分度」→ 静默失效。
  const dropped = makeItems("sh-neg-dropped", 12, 90, 0);
  const neutral = makeItems("sh-neg-neutral", 12, 95, 0);
  for (const id of dropped) setItemBehavior(id, { ignored: true });
  digestLog([...dropped, ...neutral]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok(multipliers.size > 0, "纯负反馈也必须算出偏好，不能静默返回空");
  assert.ok((multipliers.get("sh-neg-dropped") ?? 1) < 1, "被关闭的分类必须降权");
  assert.equal(multipliers.get("sh-neg-neutral") ?? 1, 1, "零行为的分类停在 1.0，不被一起压低");
});

test("自建模式：只有一个分类攒够样本时，其它分类仍按 1.0 参与区分度", () => {
  resetExposurePool();
  // 低频自建站很容易落在「只有一个大分类达标」的档位：
  // 旧实现把未达标的分类整段跳过，于是 lowest/highest 只反映一个分类 → 误判「全部相同」→ 返回空 Map。
  const big = makeItems("sh-only-big", 8, 90, 0);
  const small1 = makeItems("sh-only-s1", 4, 95, 0);
  const small2 = makeItems("sh-only-s2", 4, 95, 0);
  const small3 = makeItems("sh-only-s3", 4, 95, 0);
  for (const id of big) setItemBehavior(id, { liked: true });
  digestLog([...big, ...small1, ...small2, ...small3]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok(multipliers.size > 0, "单个分类达标时也要能算出偏好");
  assert.ok((multipliers.get("sh-only-big") ?? 1) > 1, "达标的偏好分类应被抬高");
});

test("自建模式：行为时间按 liked_at / ignored_at 算，不拿条目入库时间顶替", () => {
  resetExposurePool();
  // 条目 200 天前入库（first_seen_at 很旧），但点赞刚发生
  const fresh = makeItems("sh-time-fresh", 12, 90, 200);
  const other = makeItems("sh-time-other", 12, 95, 200);
  const now = new Date().toISOString();
  for (const id of fresh) {
    db.run("UPDATE items SET liked = 1, liked_at = ? WHERE id = ?", now, id);
  }
  digestLog([...fresh, ...other]);

  const freshMultiplier = buildCategoryMultipliers(SELFHOST_USER_ID).get("sh-time-fresh");
  assert.ok(freshMultiplier !== undefined, "刚点的赞必须能算出偏好");
  // 若错用 first_seen_at（200 天前）当行为时间，衰减到 0.0098，该分类会被压到下限
  assert.ok(freshMultiplier! > 1, `更新时间戳必须让新鲜点赞保持正向，实际 ${freshMultiplier}`);
});

test("自建模式：即使有登录用户，曝光也只认 digests（站点形态决定曝光源）", () => {
  resetExposurePool();
  const userId = makeUser();
  const game = makeItems("sh-login-game", 12, 90, 0);
  const ai = makeItems("sh-login-ai", 12, 95, 0);
  // 登录用户的行为在 user_item_states（与公开站一致）
  for (const id of game) {
    db.run(
      `INSERT INTO user_item_states (user_id, item_id, hidden, starred, liked, read_at, updated_at) VALUES (?, ?, 0, 1, 0, NULL, ?)
       ON CONFLICT(user_id, item_id) DO UPDATE SET starred = 1, updated_at = excluded.updated_at`,
      userId, id, new Date().toISOString(),
    );
  }
  // 曝光只在 digests（自建站的日报）；user_push_logs 是空的——自建站从不写它
  digestLog([...game, ...ai]);

  // 显式传 exposuresFromDigests=true：这正是 routes 在 selfhost 下的调用口径
  const multipliers = buildCategoryMultipliers(userId, Date.now(), true);
  assert.ok(multipliers.get("sh-login-game") !== undefined, "自建站已登录时个性化必须生效");
  assert.ok(multipliers.get("sh-login-game")! > 1, "收藏过的分类应被抬高");

  // 反证：若误按「有 userId 就读 user_push_logs」，同一批数据算不出任何偏好
  clearPersonalizeCache();
  assert.equal(buildCategoryMultipliers(userId, Date.now(), false).size, 0, "user_push_logs 为空时不能算出偏好");
});

test("自建模式：ignored_at 决定负反馈的时间，不用入库时间或 read_at 顶替", () => {
  resetExposurePool();
  // 两个分类的条目都是 200 天前入库、200 天前读过；
  // 区别只在「关闭」的时间：fresh 是刚关的，stale 是 200 天前关的。
  // 用 ignored_at 时 fresh 的负反馈强、stale 已衰减到近乎中性 → fresh 必须比 stale 更被压低。
  // 若实现退回 first_seen_at（两者都是 200 天前），两类会被算成同一个数 →
  // 无区分度 → 返回空 Map（这条断言会以「undefined」失败，从而抓住回归）。
  const fresh = makeItems("sh-ign-time-fresh", 12, 90, 200);
  const stale = makeItems("sh-ign-time-stale", 12, 95, 200);
  const old = iso(200);
  const now = new Date().toISOString();
  for (const id of fresh) {
    db.run("UPDATE items SET status = 'ignored', ignored_at = ?, read_at = ? WHERE id = ?", now, old, id);
  }
  for (const id of stale) {
    db.run("UPDATE items SET status = 'ignored', ignored_at = ?, read_at = ? WHERE id = ?", old, old, id);
  }
  digestLog([...fresh, ...stale]);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const freshMultiplier = multipliers.get("sh-ign-time-fresh");
  const staleMultiplier = multipliers.get("sh-ign-time-stale") ?? 1;
  assert.ok(freshMultiplier !== undefined, "刚关闭的分类必须产生倍数");
  assert.ok(freshMultiplier! < staleMultiplier, `刚关闭应比 200 天前关闭压得更低（${freshMultiplier} vs ${staleMultiplier}）`);
});

test("自建模式：starred_at 决定收藏的时间，不用入库时间或 read_at 顶替", () => {
  resetExposurePool();
  // 同样的构型换成收藏：条目 200 天前入库、200 天前读过，收藏刚刚发生。
  const fresh = makeItems("sh-star-time", 12, 90, 200);
  const neutral = makeItems("sh-star-time-other", 12, 95, 0);
  const old = iso(200);
  const now = new Date().toISOString();
  for (const id of fresh) {
    db.run("UPDATE items SET starred = 1, starred_at = ?, read_at = ? WHERE id = ?", now, old, id);
  }
  digestLog([...fresh, ...neutral]);

  const multiplier = buildCategoryMultipliers(SELFHOST_USER_ID).get("sh-star-time");
  assert.ok(multiplier !== undefined, "被收藏的分类必须产生倍数");
  // 用 starred_at（刚发生，衰减≈1）时该分类的加权均值明显高于全局；若退回 first_seen_at/read_at（200 天前，
  // 衰减≈0.01），均值会被压到接近 0，倍数掉到下限 0.85 附近。1.05 足够把两种实现分开。
  assert.ok(multiplier! > 1.05, `刚收藏的正反馈必须保持为正向，实际 ${multiplier}`);
  assert.notEqual(multiplier, MIN_MULTIPLIER);
});

test("自建模式：只从 digests 取曝光，user_push_logs 里的记录不影响结果", () => {
  resetExposurePool();
  // 造一个真实用户，把曝光写进 user_push_logs（公开站路径）
  const userId = makeUser();
  const game = makeItems("sh-src-game", 12, 90, 0);
  const ai = makeItems("sh-src-ai", 12, 95, 0);
  pushLog(userId, [...game, ...ai]);
  for (const id of game) {
    db.run(
      `INSERT INTO user_item_states (user_id, item_id, hidden, starred, read_at, updated_at) VALUES (?, ?, 0, 1, NULL, ?)
       ON CONFLICT(user_id, item_id) DO UPDATE SET starred = 1, updated_at = excluded.updated_at`,
      userId, id, new Date().toISOString(),
    );
  }

  // 自建哨兵只认 digests；此时没有 digests 记录，因此拿不到倍数
  const selfhostMultipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(selfhostMultipliers.get("sh-src-game"), undefined, "自建模式不能读 user_push_logs 的曝光");

  // 同一批数据补上 digests 曝光后，自建模式才算出倍数
  for (const id of game) setItemBehavior(id, { starred: true });
  digestLog([...game, ...ai]);
  const after = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok(after.get("sh-src-game") !== undefined, "补上 digests 曝光后自建模式应生效");
});

test("自建模式：HTTP PATCH 点赞真的写进 items.liked / liked_at，列表带出，并驱动个性化", async () => {
  resetExposurePool();
  // 这条用例专门钉住「写路径」：上面的用例都用 SQL 直接改列，
  // 把 PATCH 里的 liked 分支整块删掉也不会红（评审实测过）。
  const liked = makeItems("sh-api-write-liked", 12, 90, 0);
  const other = makeItems("sh-api-write-other", 12, 99, 0);
  digestLog([...liked, ...other]);

  const patch = await app.request(`/api/items/${liked[0]}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ liked: true }),
  });
  assert.equal(patch.status, 200);
  const first = liked[0]!;
  const row = db.get<{ liked: number; liked_at: string | null }>("SELECT liked, liked_at FROM items WHERE id = ?", first)!;
  assert.equal(row.liked, 1, "PATCH 必须把 liked 写进 items");
  assert.ok(row.liked_at, "PATCH 必须同时写行为时间戳，否则个性化拿入库时间衰减");

  // 列表必须带出 liked（LIST_COLUMNS 少了这一列前端永远显示未赞）
  const list = (await (await app.request(`/api/items?limit=24&merge=0&category=sh-api-write-liked`)).json()) as {
    items: { id: number; liked: boolean }[];
  };
  assert.equal(list.items.find((item) => item.id === liked[0])?.liked, true, "列表必须带出自建站的点赞状态");

  // 反向：取消赞后同一列要落回 0
  const unlike = await app.request(`/api/items/${liked[0]}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ liked: false }),
  });
  assert.equal(unlike.status, 200);
  assert.equal(db.get<{ liked: number }>("SELECT liked FROM items WHERE id = ?", first)!.liked, 0);

  // 再全部点上，确认 HTTP 写入能驱动个性化倍数
  for (const id of liked) {
    await app.request(`/api/items/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ liked: true }),
    });
  }
  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok((multipliers.get("sh-api-write-liked") ?? 1) > 1, "通过 HTTP 写入的点赞必须能算出偏好");
});

test("自建模式：HTTP 写入的 starred_at / ignored_at 都会被落库（批量关闭也写）", async () => {
  resetExposurePool();
  const ids = makeItems("sh-api-stamp", 3, 90, 0);
  const json = { "content-type": "application/json" };

  const starred = await app.request(`/api/items/${ids[0]}`, { method: "PATCH", headers: json, body: JSON.stringify({ starred: true }) });
  assert.equal(starred.status, 200);
  const starredRow = db.get<{ starred: number; starred_at: string | null }>("SELECT starred, starred_at FROM items WHERE id = ?", ids[0]!)!;
  assert.equal(starredRow.starred, 1);
  assert.ok(starredRow.starred_at, "收藏要落 starred_at，否则个性化按入库时间衰减");

  const ignored = await app.request(`/api/items/${ids[1]}`, { method: "PATCH", headers: json, body: JSON.stringify({ status: "ignored" }) });
  assert.equal(ignored.status, 200);
  assert.ok(
    db.get<{ ignored_at: string | null }>("SELECT ignored_at FROM items WHERE id = ?", ids[1]!)!.ignored_at,
    "单条关闭要落 ignored_at",
  );

  // 批量关闭走另一条写入路径（/api/items/batch），同样必须写 ignored_at
  const batch = await app.request("/api/items/batch", { method: "POST", headers: json, body: JSON.stringify({ ids: [ids[2]], action: "ignore" }) });
  assert.equal(batch.status, 200);
  assert.ok(
    db.get<{ ignored_at: string | null }>("SELECT ignored_at FROM items WHERE id = ?", ids[2]!)!.ignored_at,
    "批量关闭也要落 ignored_at",
  );
});

test("自建模式：API 未登录 + personal=1 且 items 有行为时真正重排", async () => {
  resetExposurePool();
  // 两类各 12 条（共 24 条曝光，越过 MIN_EXPOSURE_ITEMS=20 冷启动门槛），
  // limit 给足 24 保证两类都完整出现在结果里
  const liked = makeItems("sh-api-liked", 12, 90, 0);
  const other = makeItems("sh-api-other", 12, 99, 0);
  for (const id of liked) setItemBehavior(id, { liked: true });
  digestLog([...liked, ...other]);

  const scope = "category=sh-api-liked,sh-api-other";
  const url = (personal: boolean) =>
    `/api/items?limit=24&merge=0&sort=score${personal ? "&personal=1" : ""}&${scope}`;

  const plain = await itemIds(url(false));
  const personal = await itemIds(url(true));
  assert.equal(personal.length, plain.length, "重排不能改变条数");
  assert.deepEqual([...personal].sort((a, b) => a - b), [...plain].sort((a, b) => a - b), "重排不能增删条目");

  // 原始分更低(90)但被点赞的分类应上浮到原始分更高(99)的分类前面
  const firstLiked = personal.findIndex((id) => liked.includes(id));
  const firstOther = personal.findIndex((id) => other.includes(id));
  assert.ok(firstLiked >= 0, "结果里应包含被点赞的分类");
  assert.ok(firstOther >= 0, "结果里应包含另一分类");
  assert.ok(firstLiked < firstOther, "被点赞的分类应整体前移");
  // 对照组：不带 personal 时高分分类在前
  const plainFirstLiked = plain.findIndex((id) => liked.includes(id));
  const plainFirstOther = plain.findIndex((id) => other.includes(id));
  assert.ok(plainFirstOther < plainFirstLiked, "不带 personal 时应按原始分排序");
});
/* ------------------------------------------------------------------ *
 * 审查修复回归
 *   P1-5：AI 置 ignored（不写 ignored_at）不是用户负反馈
 *   P1-6：ignored 档的时间兜底不借用 read_at（与 starred/liked 档刻意不对称）
 *   P1-4：自建站匿名期写进 items 的行为，登录后仍参与个性化（items 列 ∪ user_item_states）
 * ------------------------------------------------------------------ */

test("自建模式（P1-5）：老库三列全 NULL 的 ignored 与 AI 置 ignored 都不产生负反馈", () => {
  resetExposurePool();
  // 三类各单独落相同位置分布的日报：排除位置倾向差异，只比行为本身
  const opened = makeItems("sh-old-opened", 12, 90, 200);
  const oldIgnored = makeItems("sh-old-ignored", 12, 95, 200);
  const untouched = makeItems("sh-old-untouched", 12, 93, 200);
  const closed = makeItems("sh-old-closed", 12, 92, 200);
  const now = new Date().toISOString();
  for (const id of opened) db.run("UPDATE items SET opened_at = ?, read_at = ? WHERE id = ?", now, now, id);
  // 老库关闭：即使曾经点开过（opened_at 非空），status='ignored' 且 ignored_at NULL 仍退化为无行为
  for (const id of oldIgnored) db.run("UPDATE items SET status = 'ignored', opened_at = ?, read_at = ? WHERE id = ?", now, now, id);
  for (const id of closed) db.run("UPDATE items SET status = 'ignored', ignored_at = ? WHERE id = ?", now, id);
  digestLog(opened);
  digestLog(oldIgnored);
  digestLog(untouched);
  digestLog(closed);

  const oldDb = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(
    oldDb.get("sh-old-ignored") ?? 1,
    oldDb.get("sh-old-untouched") ?? 1,
    `老库 ignored（ignored_at NULL）必须严格等同于未碰过的分类（实际：${JSON.stringify([...oldDb])}）`,
  );
  assert.ok((oldDb.get("sh-old-opened") ?? 1) > 1, "非 ignored 的『点开原文』仍然是 +0.2 弱正反馈");
  assert.equal(oldDb.get("sh-old-closed"), MIN_MULTIPLIER, "ignored_at 非空的关闭仍然是强负反馈");

  // 同一形态换成「AI 刚把 review 判成 ignored」：用户没有任何行为 → 同样必须是空 Map。
  resetExposurePool();
  const aiIgnored = makeItems("sh-ai-ignored", 12, 90, 0);
  const plain = makeItems("sh-ai-plain", 12, 95, 0);
  for (const id of aiIgnored) db.run("UPDATE items SET status = 'ignored' WHERE id = ?", id);
  digestLog([...aiIgnored, ...plain]);

  const ai = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(ai.size, 0, `AI 置 ignored 不是用户偏好，不得产生倍数（实际：${JSON.stringify([...ai])}）`);
});

test("自建模式（P1-6）：老库 ignored 的时间不借 read_at、ignored_at 非空时按它衰减；收藏档保留借用", () => {
  resetExposurePool();
  // 第一段（时间维度）：两类老库 ignored 行的 read_at 相差 200 天。
  // 若时间兜底借了 read_at，两类会因衰减不同而分叉（旧的 ELSE read_at 实现里
  // 「刚读过」那类拿 +0.2 新鲜正反馈、「200 天前读过」那类拿 +0.002 的残余正反馈）；
  // 现在 ignored 档只认 ignored_at（NULL 就留空），两类都退化成「无行为」，
  // 无论 read_at 新旧都停在 1.0 —— 这正是「不借用 read_at」的可观测后果。
  // 第三类是真负反馈，把计算推到负支（零行为分类=1.0 而不是被推到下限，见 R1 用例）。
  const freshRead = makeItems("sh-p16-readnow", 12, 90, 200);
  const staleRead = makeItems("sh-p16-readold", 12, 95, 200);
  const closed = makeItems("sh-p16-closed", 12, 92, 200);
  const now = new Date().toISOString();
  const oldReadAt = iso(200);
  for (const id of freshRead) db.run("UPDATE items SET status = 'ignored', read_at = ? WHERE id = ?", now, id);
  for (const id of staleRead) db.run("UPDATE items SET status = 'ignored', read_at = ? WHERE id = ?", oldReadAt, id);
  for (const id of closed) db.run("UPDATE items SET status = 'ignored', ignored_at = ? WHERE id = ?", now, id);
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(freshRead[i]!, staleRead[i]!, closed[i]!);
  digestLog(interleaved);

  const timeIsolation = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(
    timeIsolation.get("sh-p16-readnow") ?? 1,
    1,
    `老库 ignored 行不得因 read_at 是刚才就拿到 +0.2（实际：${JSON.stringify([...timeIsolation])}）`,
  );
  assert.equal(timeIsolation.get("sh-p16-readold") ?? 1, 1, "read_at 是 200 天前也一样：ignored 档根本不看 read_at");
  assert.equal(timeIsolation.get("sh-p16-closed"), MIN_MULTIPLIER, "ignored_at 非空的关闭仍按 ignored_at 落负反馈");
  // 反证：若 ignored 档的时间退回借用 read_at（旧的 ELSE read_at / COALESCE(ignored_at, read_at, ...)），
  // 「刚读过」那类会拿到新鲜的 +0.2、而「200 天前读过」只会拿到 +0.002，
  // 两者分叉 → timeIsolation 里同时出现 0.85 / 1.15 / 1.0 三档之外的值，上面两个等号断言必然红。
  assert.equal(
    [...timeIsolation.keys()].sort().join(","),
    "sh-p16-closed",
    `只有真关闭的分类该进 Map，历史关闭必须整体停在 1.0（实际：${JSON.stringify([...timeIsolation])}）`,
  );

  // ignored_at 非空时按它衰减：200 天前关的几乎中性，刚才关的落下限（不能改用 read_at）。
  resetExposurePool();
  const stale = makeItems("sh-ign-time-stale", 12, 90, 200);
  const fresh = makeItems("sh-ign-time-fresh", 12, 95, 200);
  const old = iso(200);
  // 两类 read_at 都是「刚才」：旧实现若借 read_at，两类会算成同一个数（无区分度 → 空 Map）。
  for (const id of stale) db.run("UPDATE items SET status = 'ignored', ignored_at = ?, read_at = ? WHERE id = ?", old, now, id);
  for (const id of fresh) db.run("UPDATE items SET status = 'ignored', ignored_at = ?, read_at = ? WHERE id = ?", now, now, id);
  digestLog([...stale, ...fresh]);

  const ignored = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(ignored.get("sh-ign-time-fresh"), MIN_MULTIPLIER, "刚关闭的负反馈必须落在下限 0.85");
  assert.ok(
    (ignored.get("sh-ign-time-stale") ?? 1) > 0.99,
    `很久以前关掉的必须按 ignored_at 衰减到中性，实际 ${ignored.get("sh-ign-time-stale")}`,
  );

  // 刻意的不对称（P1-6 明确保留）：收藏档的 starred_at 为 NULL 时仍然借用 read_at——对正反馈有利。
  resetExposurePool();
  const starred = makeItems("sh-star-borrow", 12, 90, 200);
  const readOnly = makeItems("sh-star-borrow-other", 12, 95, 200);
  for (const id of starred) db.run("UPDATE items SET starred = 1, read_at = ? WHERE id = ?", now, id);
  for (const id of readOnly) db.run("UPDATE items SET read_at = ? WHERE id = ?", now, id);
  digestLog([...starred, ...readOnly]);

  const starredMultipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok(
    (starredMultipliers.get("sh-star-borrow") ?? 1) > 1,
    "starred_at 为 NULL 时收藏档借用 read_at 拿到正反馈（刻意保留的不对称）",
  );
  assert.notEqual(starredMultipliers.get("sh-star-borrow"), MIN_MULTIPLIER);
});

test("自建模式（P1-4）：匿名期写进 items 的行为在登录后仍参与个性化（并集，冲突以用户行为为准）", () => {
  resetExposurePool();
  // 写侧按登录态分流：匿名期 PATCH 落 items 全局列，登录后落 /api/me → user_item_states。
  // 读侧必须取并集，否则站长匿名攒的偏好在建号登录后全部消失（旧实现：登录口径返回空 Map）。
  const anon = makeItems("sh-union-anon", 12, 90, 0);
  const other = makeItems("sh-union-other", 12, 95, 0);
  for (const id of anon) setItemBehavior(id, { liked: true }); // 匿名期点赞 → items.liked
  digestLog([...anon, ...other]);

  const anonMultipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.ok((anonMultipliers.get("sh-union-anon") ?? 1) > 1, "匿名口径（哨兵 0）应能算出点赞偏好");

  const userId = makeUser();
  // routes 在 selfhost 下正是这么传的：真实 userId + allowDigestFallback=true
  const loggedIn = buildCategoryMultipliers(userId, Date.now(), true);
  assert.ok(loggedIn.size > 0, "登录后不能因为 user_item_states 为空就把匿名期偏好整个丢掉");
  assert.ok(
    (loggedIn.get("sh-union-anon") ?? 1) > 1,
    `匿名期点赞的分类在登录后仍应被抬高，实际 ${loggedIn.get("sh-union-anon")}`,
  );

  // 反证：公开站口径（allowDigestFallback=false）没有个人推送日志 → 仍然算不出偏好。
  clearPersonalizeCache();
  assert.equal(buildCategoryMultipliers(userId, Date.now(), false).size, 0, "公开站口径不得被并集改动影响");

  // 冲突裁决：同一批条目匿名期点过赞（items.liked=1），登录后用户把它们关掉了（user_item_states.hidden=1）。
  resetExposurePool();
  const kept = makeItems("sh-union-kept", 12, 85, 0);
  const conflict = makeItems("sh-union-conflict", 12, 92, 0);
  const liked = makeItems("sh-union-liked", 12, 88, 0);
  for (const id of liked) setItemBehavior(id, { liked: true });
  for (const id of conflict) {
    setItemBehavior(id, { liked: true }); // 匿名期：items 全局列
    setState(userId, id, { hidden: true }); // 登录后：user_item_states → 以它为准
  }
  for (const id of kept) setItemBehavior(id, { starred: true });
  // 三类交错曝光：digests 是**有序** item_ids，位置越靠前权重越高（positionWeight 1, 1/2, 1/3…）。
  // 若按「整类连续」拼接，三类的位置分布会不同，负基线一侧会把位置靠后的分类整体压低，
  // 把「并集裁决」这件事和「曝光位置权重」混在一起（评审 P2-b 记过同样现象）。
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(kept[i]!, conflict[i]!, liked[i]!);
  digestLog(interleaved);

  clearPersonalizeCache();
  const union = buildCategoryMultipliers(userId, Date.now(), true);
  assert.ok((union.get("sh-union-kept") ?? 1) > 1, "匿名期收藏仍应被抬高");
  assert.ok((union.get("sh-union-liked") ?? 1) > 1, "匿名期点赞仍应被抬高");
  assert.ok(
    (union.get("sh-union-conflict") ?? 1) < 1,
    `两处冲突时以 user_item_states 为准：登录后关闭过的分类必须降权，实际 ${union.get("sh-union-conflict")}`,
  );
});

/* ------------------------------------------------------------------ *
 * 第二轮审查 P0-A：老库历史关闭不得反转成正反馈
 * ------------------------------------------------------------------ */

/**
 * 老库形态（v43 之前升级上来的库）：v43 加 ignored_at 列时不补历史行，
 * 所以「用户亲手关闭」的条目 status='ignored' 而 ignored_at 为 NULL。
 *
 * 修复前（HEAD cb2aeb1）的实测方向反转：
 *   被反复关闭的分类 1.15、从未碰过的分类 0.85 —— 用户最讨厌的类别被抬到最高分。
 * 修复后：read_at 列对 status='ignored' 一律投影成 NULL，行为时间也只认 ignored_at，
 *   这类行退化成「无行为」（权重 0），不再拿 READ_WEIGHT=+0.2 的正反馈。
 *
 * 这里用**可比较的一对**钉住方向，而不是只断言「返回空 Map」：
 * 「关闭分类的倍数不得高于从未碰过的分类」就是 P0-A 的原话，
 * 任何让关闭行重新拿到正反馈的实现都会立刻违反它。
 */
test("自建模式（P0-A）：老库历史关闭（ignored_at NULL）不得反转成正反馈，严格等同于从未碰过", () => {
  resetExposurePool();
  // 同等位置分布（各 12 条独立日报），排除位置因素，直接比对「老库历史关闭 == 从未碰过」
  const histClosed = makeItems("p0a-hist-closed", 12, 90, 0);
  const untouched = makeItems("p0a-untouched", 12, 95, 0);
  const starred = makeItems("p0a-starred", 12, 92, 0);
  const now = new Date().toISOString();
  // 老库关闭：先点开再关掉 → opened_at 与 read_at 都有值，但 status='ignored' 投影为 NULL
  for (const id of histClosed) db.run("UPDATE items SET status = 'ignored', opened_at = ?, read_at = ? WHERE id = ?", now, now, id);
  for (const id of starred) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", now, id);
  digestLog(histClosed);
  digestLog(untouched);
  digestLog(starred);

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const closedMultiplier = multipliers.get("p0a-hist-closed") ?? 1;
  const untouchedMultiplier = multipliers.get("p0a-untouched") ?? 1;
  assert.equal(
    closedMultiplier,
    untouchedMultiplier,
    `老库历史关闭(${closedMultiplier}) 必须严格等同于从未碰过(${untouchedMultiplier})，绝不借 opened_at/read_at 反转成正反馈`,
  );
  assert.ok((multipliers.get("p0a-starred") ?? 1) > 1, "同一批数据里的真收藏仍然要被抬高");

  // 叠加纯负反馈参照：纯负反馈下，历史关闭与未碰过均精确停在 1.0，真关闭落下限
  resetExposurePool();
  const negHist = makeItems("p0a-neg-hist", 12, 90, 0);
  const negUntouched = makeItems("p0a-neg-untouched", 12, 95, 0);
  const anchor = makeItems("p0a-anchor", 12, 96, 0);
  for (const id of negHist) db.run("UPDATE items SET status = 'ignored', opened_at = ?, read_at = ? WHERE id = ?", now, now, id);
  for (const id of anchor) db.run("UPDATE items SET status = 'ignored', ignored_at = ? WHERE id = ?", now, id);
  digestLog(negHist);
  digestLog(negUntouched);
  digestLog(anchor);
  clearPersonalizeCache();
  const negativeSide = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(negativeSide.get("p0a-neg-hist") ?? 1, 1, "纯负反馈下历史关闭必须精确停在 1.0（= 无行为）");
  assert.equal(negativeSide.get("p0a-neg-untouched") ?? 1, 1, "纯负反馈下零行为分类同样停在 1.0");
  assert.equal(negativeSide.get("p0a-anchor"), MIN_MULTIPLIER, "真负反馈参照落在下限");

  // 回填 ignored_at 后恢复成真负反馈
  resetExposurePool();
  const backfilled = makeItems("p0a-backfilled", 12, 90, 0);
  const other = makeItems("p0a-backfill-other", 12, 95, 0);
  for (const id of backfilled) {
    db.run("UPDATE items SET status = 'ignored', ignored_at = ?, opened_at = ?, read_at = ? WHERE id = ?", now, now, now, id);
  }
  const pairs: number[] = [];
  for (let i = 0; i < 12; i += 1) pairs.push(backfilled[i]!, other[i]!);
  digestLog(pairs);
  const backfilledMultipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  assert.equal(
    backfilledMultipliers.get("p0a-backfilled"),
    MIN_MULTIPLIER,
    `回填 ignored_at 之后这些行必须恢复成强负反馈（实际 ${JSON.stringify([...backfilledMultipliers])}）`,
  );
});

/* ------------------------------------------------------------------ *
 * 第二轮审查 P0-B：登录后的任何一次「标已读」不得清零匿名期偏好
 * ------------------------------------------------------------------ */

test("自建模式（P0-B）：登录后一次「全部标已读」不得清零匿名期收藏偏好", async () => {
  resetExposurePool();
  const userId = makeUser();
  const fav = makeItems("p0b-fav", 12, 90, 0);
  const plain = makeItems("p0b-plain", 12, 95, 0);
  const starredAt = new Date().toISOString();
  for (const id of fav) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", starredAt, id);
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(fav[i]!, plain[i]!);
  digestLog(interleaved);

  const headers = { ...sessionHeaders(userId), "content-type": "application/json" };
  const evalNow = Date.now() + 1000;
  const before = buildCategoryMultipliers(userId, evalNow, true);
  const beforeFav = before.get("p0b-fav");
  const beforePlain = before.get("p0b-plain");
  assert.ok(beforeFav !== undefined && beforeFav > 1.05, `匿名期收藏登录后应立即抬高（实际 ${JSON.stringify([...before])}）`);
  assert.ok(beforePlain !== undefined && beforePlain < 1, "零行为分类相对被压低");

  // 触发点：markVisibleRead 的落点 POST /api/me/items/batch {action:"read"}
  const response = await app.request("/api/me/items/batch", {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: [...fav, ...plain], action: "read" }),
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, updated: 24 });

  const stateRows = db.all<{ starred: number; liked: number; hidden: number; read_at: string | null; opened_at: string | null }>(
    "SELECT starred, liked, hidden, read_at, opened_at FROM user_item_states WHERE user_id = ?",
    userId,
  );
  assert.equal(stateRows.length, 24, "标已读会为每条写一整行状态");
  assert.ok(
    stateRows.every((row) => row.starred === 0 && row.liked === 0 && row.hidden === 0 && row.read_at && row.opened_at === null),
    "批量标已读只写 read_at，绝不写 opened_at",
  );

  // 核心断言：同一观测时刻下，偏好与批量标已读之前逐位一致
  clearPersonalizeCache();
  const after = buildCategoryMultipliers(userId, evalNow, true);
  assert.equal(
    after.get("p0b-fav"),
    beforeFav,
    `标已读不得改变或清零匿名期收藏偏好（before=${beforeFav}, after=${after.get("p0b-fav")}）`,
  );
  assert.equal(after.get("p0b-plain"), beforePlain, "零行为分类同样不受标已读影响");
});

test("自建模式（P0-B）：用户侧只写了 read 时按字段合并，不丢匿名期的 starred / liked / hidden", () => {
  resetExposurePool();
  const userId = makeUser();
  const star = makeItems("p0b-star", 12, 90, 0);
  const like = makeItems("p0b-like", 12, 91, 0);
  const hidden = makeItems("p0b-hidden", 12, 92, 0);
  const plain = makeItems("p0b-clean", 12, 95, 0);
  const stamp = new Date().toISOString();
  for (const id of star) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", stamp, id);
  for (const id of like) db.run("UPDATE items SET liked = 1, liked_at = ? WHERE id = ?", stamp, id);
  for (const id of hidden) setItemBehavior(id, { liked: true });
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(star[i]!, like[i]!, hidden[i]!, plain[i]!);
  digestLog(interleaved);

  for (const id of hidden) setState(userId, id, { hidden: true });
  for (const id of [...star, ...like, ...plain]) setState(userId, id, { read: true });

  clearPersonalizeCache();
  const multipliers = buildCategoryMultipliers(userId, Date.now(), true);
  const mStar = multipliers.get("p0b-star") ?? 1;
  const mLike = multipliers.get("p0b-like") ?? 1;
  const mClean = multipliers.get("p0b-clean") ?? 1;
  const mHidden = multipliers.get("p0b-hidden") ?? 1;
  assert.ok(mStar > mLike && mLike > 1, `收藏(${mStar}) > 点赞(${mLike}) > 1 必须保留`);
  assert.ok(mClean < 1, `纯对照分类(${mClean}) 相对被压低`);
  assert.ok(mHidden < mClean, `登录后主动关闭(${mHidden}) 必须低于对照分类(${mClean})`);
});

test("自建模式（P0-B 边界）：两处都只有 opened_at 时取更晚的那次打开做衰减，不拿 A 的权重配 B 的时间", () => {
  resetExposurePool();
  const userId = makeUser();
  const onlyOld = makeItems("p0b-only-old", 12, 90, 200);
  const refreshed = makeItems("p0b-refreshed", 12, 95, 200);
  const anchor = makeItems("p0b-anchor", 12, 92, 200);
  const oldAt = iso(200);
  const nowAt = new Date().toISOString();
  for (const id of onlyOld) db.run("UPDATE items SET opened_at = ? WHERE id = ?", oldAt, id);
  for (const id of refreshed) db.run("UPDATE items SET opened_at = ? WHERE id = ?", oldAt, id);
  for (const id of anchor) db.run("UPDATE items SET status = 'ignored', ignored_at = ? WHERE id = ?", nowAt, id);
  for (const id of refreshed) setState(userId, id, { opened: true }); // 登录后重新点开原文 → user 侧 opened_at = now
  const interleaved: number[] = [];
  for (let i = 0; i < 12; i += 1) interleaved.push(onlyOld[i]!, refreshed[i]!, anchor[i]!);
  digestLog(interleaved);

  clearPersonalizeCache();
  const multipliers = buildCategoryMultipliers(userId, Date.now(), true);
  assert.equal(multipliers.get("p0b-anchor"), MIN_MULTIPLIER, "真负反馈参照落在下限");
  const refreshedMultiplier = multipliers.get("p0b-refreshed");
  const onlyOldMultiplier = multipliers.get("p0b-only-old");
  assert.ok(refreshedMultiplier !== undefined, "登录后重开原文的分类必须拿到倍数");
  assert.ok(
    refreshedMultiplier! > (onlyOldMultiplier ?? 1),
    `重开后的弱正反馈必须比 200 天前的强：时间戳要取「更晚的那次打开」（实际 ${refreshedMultiplier} vs ${onlyOldMultiplier}）`,
  );
});

/* ------------------------------------------------------------------ *
 * P2 连续性验证（彻底修复原 R1 / P2-a / P2-b 正负基线断层）
 * ------------------------------------------------------------------ */

test("P2 连续性：新增负反馈分类不再把温和正反馈分类直接掀到 1.15 上限", () => {
  resetExposurePool();
  const now = new Date().toISOString();
  const liked = makeItems("r1-pos", 24, 90, 0);
  for (const id of liked) db.run("UPDATE items SET liked = 1, liked_at = ? WHERE id = ?", now, id);
  digestLog(liked);
  assert.equal(buildCategoryMultipliers(SELFHOST_USER_ID).size, 0, "纯单分类无区分度仍返回空 Map");

  const closed = makeItems("r1-neg", 12, 95, 0);
  for (const id of closed) setItemBehavior(id, { ignored: true });
  digestLog(closed);
  clearPersonalizeCache();

  const multipliers = buildCategoryMultipliers(SELFHOST_USER_ID);
  const posMult = multipliers.get("r1-pos") ?? 1;
  assert.ok(posMult > 1 && posMult < MAX_MULTIPLIER, `贝叶斯平滑下正反馈分类应温和抬升而不直接撞顶，实际 ${posMult}`);
  assert.equal(multipliers.get("r1-neg"), MIN_MULTIPLIER, "全关闭分类落在下限 0.85");
});

test("P2 连续性：29 天 vs 31 天衰减下零行为分类完全连续，不再在 0.85 与 1.0 之间跳变", () => {
  const build = (starDaysAgo: number) => {
    resetExposurePool();
    const starred = makeItems("r1-jump-star", 12, 90, 0);
    const zero = makeItems("r1-jump-zero", 12, 95, 0);
    const hidden = makeItems("r1-jump-hidden", 12, 92, 0);
    const at = iso(starDaysAgo);
    for (const id of starred) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", at, id);
    for (const id of hidden) setItemBehavior(id, { ignored: true });
    digestLog(starred);
    digestLog(zero);
    digestLog(hidden);
    clearPersonalizeCache();
    return buildCategoryMultipliers(SELFHOST_USER_ID);
  };

  const day29 = build(29);
  const day31 = build(31);
  const z29 = day29.get("r1-jump-zero") ?? 1;
  const z31 = day31.get("r1-jump-zero") ?? 1;
  assert.ok(Math.abs(z29 - z31) < 0.01, `29 天(${z29}) 与 31 天(${z31}) 必须平滑连续，不得出现 0.15 断层`);
  assert.ok((day29.get("r1-jump-star") ?? 1) > z29 && z29 > (day29.get("r1-jump-hidden") ?? 1), "三档单调顺序恒成立");
});

test("P2 信号纯净化：手动标已读不产生 +0.2 正反馈，点击外链 opened_at 才产生，且不污染已有时间戳", async () => {
  resetExposurePool();
  const userId = makeUser();
  const headers = { ...sessionHeaders(userId), "content-type": "application/json" };
  const readOnly = makeItems("clean-read", 12, 90, 0);
  const untouched = makeItems("clean-plain", 12, 95, 0);
  pushLog(userId, [...readOnly, ...untouched]);

  // 全部手动标已读：不应产生任何偏好
  const batchRead = await app.request("/api/me/items/batch", {
    method: "POST",
    headers,
    body: JSON.stringify({ ids: readOnly, action: "read" }),
  });
  assert.equal(batchRead.status, 200);
  assert.equal(multipliersFor(userId).size, 0, "手动标已读不得产生个性化偏好");

  // 真正点开原文（opened: true）才写入 opened_at 并产生正偏好，且重复点击不覆盖首次时间
  const firstOpen = await app.request(`/api/me/items/${readOnly[0]}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ opened: true, read: true }),
  });
  assert.equal(firstOpen.status, 200);
  const body = (await firstOpen.json()) as { opened: boolean; read: boolean };
  assert.equal(body.opened, true);
  assert.equal(body.read, true);
  const firstStamp = db.get<{ opened_at: string | null }>(
    "SELECT opened_at FROM user_item_states WHERE user_id = ? AND item_id = ?",
    userId,
    readOnly[0]!,
  )!.opened_at;
  assert.ok(firstStamp, "opened:true 必须落库 opened_at");

  // 对其余条目都触发点开原文
  for (const id of readOnly.slice(1)) {
    await app.request(`/api/me/items/${id}`, {
      method: "PATCH",
      headers,
      body: JSON.stringify({ opened: true, read: true }),
    });
  }
  // 重复点击第一条：首次 opened_at 不被覆盖
  await app.request(`/api/me/items/${readOnly[0]}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ opened: true }),
  });
  const secondStamp = db.get<{ opened_at: string | null }>(
    "SELECT opened_at FROM user_item_states WHERE user_id = ? AND item_id = ?",
    userId,
    readOnly[0]!,
  )!.opened_at;
  assert.equal(secondStamp, firstStamp, "重复点开外链不得覆盖首次 opened_at");

  clearPersonalizeCache();
  const afterOpen = multipliersFor(userId);
  assert.ok((afterOpen.get("clean-read") ?? 1) > 1, "真正点开原文的分类必须获得正向倍数");

  // 自建模式 /api/self/items/:id 同样支持 opened: true 且不混写
  const selfItem = makeItem("clean-self", 80, 0);
  const selfPatch = await app.request(`/api/self/items/${selfItem}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ opened: true, read: true }),
  });
  assert.equal(selfPatch.status, 200);
  const selfRow = db.get<{ opened_at: string | null; read_at: string | null }>(
    "SELECT opened_at, read_at FROM items WHERE id = ?",
    selfItem,
  )!;
  assert.ok(selfRow.opened_at && selfRow.read_at, "自建通道点外链应同时落 opened_at 与 read_at");
});

/* ------------------------------------------------------------------ *
 * P2 新能力：7 同质兴趣簇分层借力 + 多因子(kind/obtain) + 来源门控 + UCB + 多样性打散
 * ------------------------------------------------------------------ */

test("P2 同质兴趣簇：26 个内置分类构成严格真分区，ai/vps 与 game/lottery 不再混桶", () => {
  const check = verifyRankClusterPartition();
  assert.equal(check.ok, true, `26 细分类分区必须完整无重复：${JSON.stringify(check)}`);
  assert.equal(clusterOfCategory("ai"), clusterOfCategory("vps"));
  assert.equal(clusterOfCategory("ai"), clusterOfCategory("cloud"));
  assert.notEqual(clusterOfCategory("ai"), clusterOfCategory("game"));
  assert.notEqual(clusterOfCategory("ai"), clusterOfCategory("lottery"));
  assert.notEqual(clusterOfCategory("game"), clusterOfCategory("lottery"));
});

test("P2 两级分层经验贝叶斯：高赞 ai 自动惠及同簇低曝光 vps，绝不连带抬高 lottery/game", () => {
  const userId = makeUser();
  const ai = makeItems("ai", 16);
  const vps = makeItems("vps", 2); // 仅 2 条曝光，同属 infra_ai 簇
  const lottery = makeItems("lottery", 12);
  const game = makeItems("game", 12);
  pushLog(userId, [...ai, ...vps, ...lottery, ...game]);
  for (const id of ai) setState(userId, id, { starred: true });

  const profile = buildPreferenceProfile(userId, NOW);
  assert.equal(profile.active, true);
  const mAi = scoreItemMultiplier(profile, { category: "ai" });
  const mVps = scoreItemMultiplier(profile, { category: "vps" });
  const mCloud = scoreItemMultiplier(profile, { category: "cloud" }); // 0 条历史曝光，仍继承 infra_ai 簇
  const mLottery = scoreItemMultiplier(profile, { category: "lottery" });
  const mGame = scoreItemMultiplier(profile, { category: "game" });

  assert.ok(mAi > 1.05, `ai 应明显抬高，实际 ${mAi}`);
  assert.ok(mVps > 1.02, `同簇低曝光 vps 应借力 infra_ai 簇抬高，实际 ${mVps}`);
  assert.ok(mCloud > 1.02, `同簇 0 曝光 cloud 应继承 infra_ai 簇正向偏好，实际 ${mCloud}`);
  assert.ok(mLottery < 1, `不同簇 lottery 不得被 ai 连带抬高，实际 ${mLottery}`);
  assert.ok(mGame < 1, `不同簇 game 不得被 ai 连带抬高，实际 ${mGame}`);
});

test("P2 低基数多因子融合：kind 与 obtain 偏好跨分类生效", () => {
  const userId = makeUser();
  // 两个大类内部混合不同 kind/obtain，用户只收藏 opensource+free，从不碰 news+lottery
  const goodA = Array.from({ length: 8 }, () => makeItem("mf-cat-a", 80, 0, { kind: "opensource", obtain: "free" }));
  const badA = Array.from({ length: 8 }, () => makeItem("mf-cat-a", 80, 0, { kind: "news", obtain: "lottery" }));
  const goodB = Array.from({ length: 8 }, () => makeItem("mf-cat-b", 80, 0, { kind: "opensource", obtain: "free" }));
  const badB = Array.from({ length: 8 }, () => makeItem("mf-cat-b", 80, 0, { kind: "news", obtain: "lottery" }));
  pushLog(userId, [...goodA, ...badA, ...goodB, ...badB]);
  for (const id of [...goodA, ...goodB]) setState(userId, id, { starred: true });

  const profile = buildPreferenceProfile(userId, NOW);
  assert.equal(profile.active, true);
  assert.ok((profile.kindLogRatio.get("opensource") ?? 0) > 0, "opensource 形态应拿到正向对数比");
  assert.ok((profile.obtainLogRatio.get("free") ?? 0) > 0, "free 获取方式应拿到正向对数比");
  assert.ok((profile.obtainLogRatio.get("lottery") ?? 0) < 0, "lottery 获取方式应被压低");

  const candGood = { id: 1, category: "mf-cat-a", kind: "opensource", obtain: "free", source_id: "test-source", score: 78 };
  const candBad = { id: 2, category: "mf-cat-a", kind: "news", obtain: "lottery", source_id: "test-source", score: 80 };
  const ordered = reorderByPreference([candBad, candGood], profile, (x) => x);
  assert.equal(ordered[0]!.id, 1, "同分类下高偏好 kind+obtain 应翻过略高原始分但低偏好形态的条目");
});

test("P2 (source_id, cluster, day) 无状态连续门控：踩综合源的 game 触发门控，绝不连坐同源 ai（且大 unit_k 同样触发）", () => {
  const userId = makeUser();
  // 连续 12 天，综合源 mix-forum 每天出 8 条 game（大 unit_k=8）+ 2 条 ai；
  // 用户把 mix-forum 的 game 全部关闭，ai 正常保留
  for (let day = 0; day < 12; day += 1) {
    const games = Array.from({ length: 8 }, () => makeItem("game", 80, day, { sourceId: "mix-forum" }));
    const ais = Array.from({ length: 2 }, () => makeItem("ai", 80, day, { sourceId: "mix-forum" }));
    pushLog(userId, [...games, ...ais], day);
    for (const id of games) setState(userId, id, { hidden: true, daysAgo: day });
  }

  const profile = buildPreferenceProfile(userId, NOW);
  assert.equal(profile.active, true);
  const gameGate = profile.sourceClusterGates.get(`mix-forum\u0000gaming_media`) ?? 1;
  const aiGate = profile.sourceClusterGates.get(`mix-forum\u0000infra_ai`) ?? 1;
  assert.ok(gameGate < 0.85, `连续 12 天大 unit_k=8 全关闭必须触发门控，实际 gate=${gameGate}`);
  assert.equal(aiGate, 1, `同源不同簇(ai) 绝不能被 game 门控连坐，实际 gate=${aiGate}`);

  // 总倍率下限受 MIN_TOTAL_MULTIPLIER (0.80) 硬边界保护
  const totalGameMult = scoreItemMultiplier(profile, { category: "game", source_id: "mix-forum" });
  assert.ok(totalGameMult >= MIN_TOTAL_MULTIPLIER && totalGameMult < MIN_MULTIPLIER, `门控叠乘后应落在 [0.80, 0.85)，实际 ${totalGameMult}`);
});

test("P2 列表级贪心多样性打散：≥ 3 分类候选池防单类霸屏", () => {
  const userId = makeUser();
  const ai = makeItems("ai", 12);
  const dev = makeItems("dev", 12);
  const goods = makeItems("goods", 12);
  pushLog(userId, [...ai, ...dev, ...goods]);
  for (const id of ai) setState(userId, id, { starred: true });
  for (const id of dev) setState(userId, id, { liked: true });

  const profile = buildPreferenceProfile(userId, NOW);
  // 构造 6 条同分 ai + 2 条 dev + 2 条 goods
  const candidates = [
    ...Array.from({ length: 6 }, (_, i) => ({ id: 100 + i, category: "ai", kind: "freebie", obtain: "free", source_id: "s1", score: 80 })),
    { id: 201, category: "dev", kind: "freebie", obtain: "free", source_id: "s2", score: 80 },
    { id: 202, category: "dev", kind: "freebie", obtain: "free", source_id: "s3", score: 80 },
    { id: 301, category: "goods", kind: "freebie", obtain: "free", source_id: "s4", score: 80 },
    { id: 302, category: "goods", kind: "freebie", obtain: "free", source_id: "s5", score: 80 },
  ];
  const diversified = reorderByPreference(candidates, profile, (x) => x);
  const top4Cats = new Set(diversified.slice(0, 4).map((x) => x.category));
  assert.equal(diversified[0]!.category, "ai", "最偏好类别仍排第一");
  assert.ok(top4Cats.size >= 2, `开启多样性打散后前 4 位不应被单一类别霸屏，实际：${diversified.slice(0, 4).map((x) => x.category).join(",")}`);
});

/* ------------------------------------------------------------------ *
 * 审查回归（F1–F5 + UCB 探索）
 * ------------------------------------------------------------------ */

test("审查 F1：PATCH /api/self/items/:id 传 { opened: false } 必须返回 400（与 /api/items、/api/me 一致）", async () => {
  const id = makeItem("f1-self", 80, 0);
  const json = { "content-type": "application/json" };
  const selfRes = await app.request(`/api/self/items/${id}`, { method: "PATCH", headers: json, body: JSON.stringify({ opened: false }) });
  const itemsRes = await app.request(`/api/items/${id}`, { method: "PATCH", headers: json, body: JSON.stringify({ opened: false }) });
  assert.equal(selfRes.status, 400, "/api/self 不得把不支持的 opened:false 静默返回 200");
  assert.equal(itemsRes.status, 400);
});

test("审查 F2：延迟关闭老曝光条目时门控单位分母同步提升，严禁出现分子 > 分母（单条被算成多日）", () => {
  const userId = makeUser();
  // 45 天前单日同源同簇 2 条，今天只关闭其中 1 条（50% 踩率）；另外 18 条今天正常曝光凑够冷启动
  const oldPair = Array.from({ length: 2 }, () => makeItem("game", 80, 45, { sourceId: "f2-src" }));
  const filler = Array.from({ length: 18 }, () => makeItem("ai", 80, 0, { sourceId: "f2-other" }));
  pushLog(userId, oldPair, 45);
  pushLog(userId, filler, 0);
  setState(userId, oldPair[0]!, { hidden: true, daysAgo: 0 });

  const profile = buildPreferenceProfile(userId, NOW);
  // 1 个 source-day 的 50% 踩率：(0.5 + 1) / (1 + 10) = 0.136 < 0.15 → gate 必须仍为 1.0（修前分母 0.353 被算成 142% 踩率）
  assert.equal(profile.sourceClusterGates.get("f2-src\u0000gaming_media") ?? 1, 1, "单日 50% 延迟关闭在 +1/+10 收缩下不应误触门控");
});

test("审查 F3：缺失 category 的候选条目不得在 kind/obtain 维度上被放大权重", () => {
  const profile = {
    active: true,
    categoryMultipliers: new Map([["ai", 1.1]]),
    categoryLogRatio: new Map([["ai", 0.5]]),
    clusterLogRatio: new Map(),
    kindLogRatio: new Map([["opensource", 1.0]]),
    obtainLogRatio: new Map(),
    sourceClusterGates: new Map(),
  };
  const mNeutral = scoreItemMultiplier(profile, { category: "goods", kind: "opensource" });
  const mNull = scoreItemMultiplier(profile, { category: null, kind: "opensource" });
  assert.equal(mNull, mNeutral, `缺失 category(${mNull}) 必须与中性 category(${mNeutral}) 拿到完全一致的倍率`);
});

test("审查 F4：候选集所有条目拿到相同非 1 倍率时无区分度，原样返回不重排", () => {
  const list = [
    { id: 1, category: "a", score: 50 },
    { id: 2, category: "b", score: 90 },
    { id: 3, category: "c", score: 70 },
  ];
  const uniform = new Map([["a", 0.85], ["b", 0.85], ["c", 0.85]]);
  const out = reorderByPreference(list, uniform, (x) => x);
  assert.deepEqual(out.map((x) => x.id), [1, 2, 3], "所有候选同为 0.85 时不得按 score 重排或打乱顺序");
});

test("审查 F5：v54 升级前老行（starred=1 但 starred_at=NULL）被标已读时，继承原 updated_at 而非刷成刚刚收藏", async () => {
  const userId = makeUser();
  const headers = { ...sessionHeaders(userId), "content-type": "application/json" };
  const itemId = makeItem("f5-legacy", 80, 40);
  const oldAt = iso(40);
  // 模拟 v54 之前的历史行：starred=1，starred_at 为 NULL，updated_at 是 40 天前
  db.run(
    "INSERT INTO user_item_states (user_id, item_id, hidden, starred, liked, read_at, opened_at, starred_at, liked_at, hidden_at, updated_at) VALUES (?, ?, 0, 1, 0, NULL, NULL, NULL, NULL, NULL, ?)",
    userId,
    itemId,
    oldAt,
  );
  const res = await app.request(`/api/me/items/${itemId}`, {
    method: "PATCH",
    headers,
    body: JSON.stringify({ read: true }),
  });
  assert.equal(res.status, 200);
  const row = db.get<{ starred_at: string | null; read_at: string | null }>(
    "SELECT starred_at, read_at FROM user_item_states WHERE user_id = ? AND item_id = ?",
    userId,
    itemId,
  )!;
  assert.equal(row.starred_at, oldAt, "标已读必须把老收藏原来的 updated_at 固化进 starred_at，不得刷新成现在");
  assert.ok(row.read_at && row.read_at !== oldAt, "read_at 正常写入当前时间");
});

test("审查补充：Gamma-Poisson UCB 轻量探索（等转化率下仅低曝光无负反馈拿正向增量，删掉 UCB 必败）", () => {
  const userId = makeUser();
  // 精准消除贝叶斯收缩混杂：
  //   - ucb-hot (12/12 藏) 与 ucb-cold (0/12) 构成 50% 全局均率 muPos = 0.50 且保证 hasCatDiff = true；
  //   - 同属 infra_ai 簇的 vps (2 条 1 藏，exp=2.0) 与 cloud (12 条 6 藏，exp=12.0) 正反馈率严格等于 0.50 = muPos，
  //     两者的兄弟先验 parentPos 与自身 pCat 均严格等于 0.50 → baseDelta 恒为 0；
  //   - 因此 cloud (exp=12 ≥ 8) 倍率必须精确为 1.000，而 vps (exp=2 < 8 且 neg=0) 任何 > 1.000 的增量全部来自 UCB。
  const hot = makeItems("ucb-hot", 12);
  const cold = makeItems("ucb-cold", 12);
  const vps = makeItems("vps", 2);
  const cloud = makeItems("cloud", 12);
  pushLog(userId, hot);
  pushLog(userId, cold);
  pushLog(userId, vps);
  pushLog(userId, cloud);
  for (const id of hot) setState(userId, id, { starred: true });
  setState(userId, vps[0]!, { starred: true });
  for (const id of cloud.slice(0, 6)) setState(userId, id, { starred: true });

  const profile = buildPreferenceProfile(userId, NOW);
  const mVps = scoreItemMultiplier(profile, { category: "vps" });
  const mCloud = scoreItemMultiplier(profile, { category: "cloud" });
  assert.equal(mCloud, 1, `高曝光等均率 cloud 的 baseDelta=0 且不触发 UCB，应精确为 1.0，实际 ${mCloud}`);
  assert.ok(mVps > 1.002 && mVps <= MAX_MULTIPLIER, `低曝光等均率 vps 必须纯靠 UCB 拿到 > 1 的探索增量（且 ≤ 1.15），实际 ${mVps}`);

  // 负反馈关闭 UCB：再加入低曝光且有关闭记录的 domain（2 条全关闭），绝不能借 UCB 反超 cloud
  const domain = makeItems("domain", 2);
  pushLog(userId, domain);
  for (const id of domain) setState(userId, id, { hidden: true });
  clearPersonalizeCache();
  const withDomain = buildPreferenceProfile(userId, NOW);
  const mDomain = scoreItemMultiplier(withDomain, { category: "domain" });
  const mCloud2 = scoreItemMultiplier(withDomain, { category: "cloud" });
  assert.ok(mDomain < mCloud2, `被关闭过的低曝光 domain(${mDomain}) 不得拿探索加成反超无负反馈的 cloud(${mCloud2})`);
});

/* ------------------------------------------------------------------ *
 * 二轮独立审查回归（P1-1 ~ P1-3、P2-1 ~ P2-3）
 * ------------------------------------------------------------------ */

test("审查 P1-1：个人日报先过滤再重排，已关闭/不在白名单内的条目不得污染可见条目的多样性排序", () => {
  const userId = makeUser();
  const aiHist = Array.from({ length: 12 }, () => makeItem("ai", 80, 0, { sourceId: "p11-s1" }));
  const devHist = Array.from({ length: 12 }, () => makeItem("dev", 80, 0, { sourceId: "p11-s2" }));
  const goodsHist = Array.from({ length: 12 }, () => makeItem("goods", 80, 0, { sourceId: "p11-s3" }));
  pushLog(userId, [...aiHist, ...devHist, ...goodsHist]);
  for (const id of aiHist) setState(userId, id, { starred: true });
  for (const id of devHist.slice(0, 6)) setState(userId, id, { liked: true });

  // 3 条高分已关闭 ai（同源 p11-s1）+ 1 条不在白名单内的 goods + 2 条合规候选 ai(82, s1) 与 dev(84, s2)
  const hiddenAi = Array.from({ length: 3 }, () => makeItem("ai", 95, 0, { sourceId: "p11-s1" }));
  for (const id of hiddenAi) setState(userId, id, { hidden: true });
  const filteredGoods = makeItem("goods", 99, 0, { sourceId: "p11-s3" });
  const eligAi = makeItem("ai", 82, 0, { sourceId: "p11-s1" });
  const eligDev = makeItem("dev", 84, 0, { sourceId: "p11-s2" });

  const rows = digestRows([...hiddenAi, filteredGoods, eligAi, eligDev]);
  const settings = {
    ...digestSettings,
    categories: ["ai", "dev"],
    kinds: ["freebie"],
    minScore: 60,
    batchScore: 60,
    instantScore: 70,
  };
  clearPersonalizeCache();
  const picked = selectDailyDigestItems({ userId, settings, useGlobalBlocks: false }, rows, 12);
  assert.deepEqual(
    picked.map((x) => x.row.id),
    [eligAi, eligDev],
    "已关闭与不合规条目绝不能在重排阶段耗尽同分类/同来源多样性配额并翻转 Top-1",
  );
});

test("审查 P1-2：categoryLogRatio 保留精确 0 值，已估计细分类净偏好为 0 时绝不静默回落到 clusterLogRatio", () => {
  // 1) 单元直验：vps 已独立估计为 0，不能回落到 infra_ai=+0.6；0 曝光的 cloud 正常继承 infra_ai
  const synthetic = {
    active: true,
    categoryMultipliers: new Map([["ai", 1.1]]),
    categoryLogRatio: new Map([["ai", 0.6], ["vps", 0]]),
    clusterLogRatio: new Map([["infra_ai", 0.6]]),
    kindLogRatio: new Map(),
    obtainLogRatio: new Map(),
    sourceClusterGates: new Map(),
  };
  assert.equal(scoreItemMultiplier(synthetic, { category: "vps" }), 1, "已估计且 delta=0 的 vps 必须保持 1.0");
  assert.ok(scoreItemMultiplier(synthetic, { category: "cloud" }) > 1.05, "未估计的同簇 cloud 正常继承 clusterLogRatio");

  // 2) 端到端数据库验证：ai 全藏推高 infra_ai 簇，vps 经关闭时间精确抵消落到 |delta| <= 1e-6 时，
  //    scoreItemMultiplier 与 buildCategoryMultipliers 必须完全一致（不得阶跃跳变）
  const userId = makeUser();
  const ai = makeItems("ai", 20);
  const vps = makeItems("vps", 10);
  const goods = makeItems("goods", 20);
  pushLog(userId, ai);
  pushLog(userId, vps);
  pushLog(userId, goods);
  for (const id of ai) setState(userId, id, { starred: true });
  for (const id of vps.slice(0, 4)) setState(userId, id, { starred: true });
  // 二分定位 vps 净偏好过零点
  let lo = 0;
  let hi = 120;
  for (let i = 0; i < 45; i += 1) {
    const mid = (lo + hi) / 2;
    setState(userId, vps[7]!, { hidden: true, daysAgo: mid });
    setState(userId, vps[8]!, { hidden: true, daysAgo: mid });
    setState(userId, vps[9]!, { hidden: true, daysAgo: mid });
    clearPersonalizeCache();
    const p = buildPreferenceProfile(userId, NOW);
    const d = p.categoryLogRatio.get("vps") ?? 0;
    if (Math.abs(d) <= 1e-6) break;
    if (d > 0) hi = mid;
    else lo = mid;
  }
  const profile = buildPreferenceProfile(userId, NOW);
  assert.ok((profile.clusterLogRatio.get("infra_ai") ?? 0) > 0.15, "同簇 infra_ai 应有明显正向偏好");
  assert.equal(profile.categoryLogRatio.has("vps"), true, "已估计的 vps 即使过零点也必须留在 categoryLogRatio 键集中");
  assert.equal(profile.categoryLogRatio.get("vps"), 0, "二分过零点应精确写入 0，确保覆盖零值分支而非空断言");
  const multApi = profile.categoryMultipliers.get("vps") ?? 1;
  const multScore = scoreItemMultiplier(profile, { category: "vps" });
  assert.equal(multScore, 1, `过零点细分类 scoreItemMultiplier(${multScore}) 必须精确停在 1.0，禁止跳回簇倍率`);
  assert.ok(Math.abs(multScore - multApi) < 1e-6, `scoreItemMultiplier(${multScore}) 必须与 categoryMultipliers(${multApi}) 严格一致`);
});

test("审查 P1-3：活跃混合正负反馈用户中位数锚定 1.00±0.02，且未碰分类不被压成与重度关闭同触 0.85 地板", () => {
  // 1) 活跃用户 5 分类各 30 曝光，含日常收藏与日常关闭
  const user1 = makeUser();
  const specs = [
    { cat: "ai", star: 6, hide: 3 },
    { cat: "dev", star: 3, hide: 6 },
    { cat: "software", star: 3, hide: 8 },
    { cat: "goods", star: 1, hide: 10 },
    { cat: "game", star: 1, hide: 10 },
  ];
  for (const s of specs) {
    const ids = makeItems(s.cat, 30);
    pushLog(user1, ids);
    for (const id of ids.slice(0, s.star)) setState(user1, id, { starred: true });
    for (const id of ids.slice(s.star, s.star + s.hide)) setState(user1, id, { hidden: true });
  }
  const p1 = buildPreferenceProfile(user1, NOW);
  const factors = specs.map((s) => scoreItemMultiplier(p1, { category: s.cat }));
  const sorted = [...factors].sort((a, b) => a - b);
  const median = sorted[Math.floor(sorted.length / 2)]!;
  assert.ok(Math.abs(median - 1) <= 0.02, `活跃用户因子中位数应锚定在 1.00±0.02，实际 ${median} (${factors.map((x) => x.toFixed(4)).join(",")})`);
  assert.ok(factors[1]! > 1, `中等偏上活跃分类 dev(${factors[1]}) 应高于未见分类 1.00`);
  assert.ok(factors[1]! > factors[2]!, `关闭更少的 dev(${factors[1]}) 应高于 software(${factors[2]})`);

  // 2) 未碰分类 (20 曝光 0 行为) vs 主动关闭 50% 的分类：必须清晰分层，不能一起砸死在 0.85
  const user2 = makeUser();
  const ai = makeItems("ai", 20);
  const dev = makeItems("dev", 20);
  const lottery = makeItems("lottery", 20);
  pushLog(user2, ai);
  pushLog(user2, dev);
  pushLog(user2, lottery);
  for (const id of ai.slice(0, 5)) setState(user2, id, { starred: true });
  for (const id of lottery.slice(0, 10)) setState(user2, id, { hidden: true });
  const p2 = buildPreferenceProfile(user2, NOW);
  const mDev = scoreItemMultiplier(p2, { category: "dev" });
  const mLottery = scoreItemMultiplier(p2, { category: "lottery" });
  assert.ok(mDev > MIN_MULTIPLIER + 0.02, `20 曝光未碰分类 dev(${mDev}) 不应直接撞死 0.85 地板`);
  assert.equal(mLottery, MIN_MULTIPLIER, "50% 主动关闭的 lottery 落到 0.85 下限");
  assert.ok(mDev > mLottery + 0.02, `未碰分类(${mDev}) 必须明显高于重度关闭分类(${mLottery})`);
});

test("审查 P2-1：无分类基础区分度时，单类 UCB 或全员等值负反馈不得激活分类维并稀释 kind 权重", () => {
  // 场景 A：ai 10 opensource 收藏 + 10 freebie 未碰；另加 2 条同为 50% 收藏率的 vps（分类维无差异）
  const userA = makeUser();
  const aOs = Array.from({ length: 10 }, () => makeItem("ai", 80, 0, { kind: "opensource" }));
  const aFr = Array.from({ length: 10 }, () => makeItem("ai", 80, 0, { kind: "freebie" }));
  pushLog(userA, [...aOs, ...aFr]);
  for (const id of aOs) setState(userA, id, { starred: true });
  const pBase = buildPreferenceProfile(userA, NOW);
  const baseSpread =
    scoreItemMultiplier(pBase, { category: "ai", kind: "opensource" }) -
    scoreItemMultiplier(pBase, { category: "ai", kind: "freebie" });

  const userB = makeUser();
  const bOs = Array.from({ length: 10 }, () => makeItem("ai", 80, 0, { kind: "opensource" }));
  const bFr = Array.from({ length: 10 }, () => makeItem("ai", 80, 0, { kind: "freebie" }));
  const vOs = [makeItem("vps", 80, 0, { kind: "opensource" })];
  const vFr = [makeItem("vps", 80, 0, { kind: "freebie" })];
  pushLog(userB, [...bOs, ...bFr]);
  pushLog(userB, [...vOs, ...vFr]);
  for (const id of [...bOs, ...vOs]) setState(userB, id, { starred: true });
  const pWithVps = buildPreferenceProfile(userB, NOW);
  const withVpsSpread =
    scoreItemMultiplier(pWithVps, { category: "ai", kind: "opensource" }) -
    scoreItemMultiplier(pWithVps, { category: "ai", kind: "freebie" });
  assert.equal(pWithVps.categoryLogRatio.size, 0, "分类基础差为 0 时不得因单类 UCB 激活 categoryLogRatio");
  assert.ok(withVpsSpread >= baseSpread * 0.9, `kind 区分度(${withVpsSpread}) 不得被低曝光 vps 稀释（基线 ${baseSpread}）`);

  // 场景 B：ai 与 game 关闭率完全相同且全部关闭落在 kind=news 上 → 只降权 news，不牵连 opensource
  const userC = makeUser();
  const cAiOs = Array.from({ length: 5 }, () => makeItem("ai", 80, 0, { kind: "opensource" }));
  const cAiNw = Array.from({ length: 5 }, () => makeItem("ai", 80, 0, { kind: "news" }));
  const cGmOs = Array.from({ length: 5 }, () => makeItem("game", 80, 0, { kind: "opensource" }));
  const cGmNw = Array.from({ length: 5 }, () => makeItem("game", 80, 0, { kind: "news" }));
  pushLog(userC, [...cAiOs, ...cAiNw]);
  pushLog(userC, [...cGmOs, ...cGmNw]);
  for (const id of [...cAiNw, ...cGmNw]) setState(userC, id, { hidden: true });
  const pC = buildPreferenceProfile(userC, NOW);
  assert.equal(pC.categoryLogRatio.size, 0, "所有分类关闭率相同时分类维无区分度，应让位给 kind 维度");
  assert.equal(scoreItemMultiplier(pC, { category: "ai", kind: "opensource" }), 1, "未关闭的 opensource 保持 1.0");
  assert.ok(scoreItemMultiplier(pC, { category: "ai", kind: "news" }) < 0.9, "全关闭的 news 明显降权");
});

test("审查 P2-2：自建模式开启登录时，selectDailyDigestItems 与 /api/items 一致回落 digests 并合并匿名期收藏", () => {
  resetExposurePool();
  const userId = makeUser();
  const fav = makeItems("p22-fav", 12, 82, 0);
  const plain = makeItems("p22-plain", 12, 86, 0);
  const stamp = new Date().toISOString();
  for (const id of fav) db.run("UPDATE items SET starred = 1, starred_at = ? WHERE id = ?", stamp, id);
  digestLog([...fav, ...plain]);
  clearPersonalizeCache();

  const candFav = makeItem("p22-fav", 82, 0);
  const candPlain = makeItem("p22-plain", 86, 0);
  const rows = digestRows([candPlain, candFav]);
  const picked = selectDailyDigestItems(digestUser(userId), rows, 12);
  assert.equal(picked[0]!.row.id, candFav, "自建模式个人日报必须与列表同口径回落 digests 并吃到匿名期收藏偏好");
});

test("审查 P2-3：失败推送(ok=0)不计入曝光，同日 instant+daily 重复推送不翻倍计权", () => {
  // 1) ok=0 失败推送不计入曝光
  const userFail = makeUser();
  const delivered = makeItems("p23-ok", 10);
  const failed = makeItems("p23-fail", 12);
  pushLog(userFail, delivered);
  db.run(
    "INSERT INTO user_push_logs (user_id, kind, item_ids, text, count, ok, created_at) VALUES (?, 'daily', ?, '', ?, 0, ?)",
    userFail,
    JSON.stringify(failed),
    failed.length,
    iso(0),
  );
  for (const id of delivered) setState(userFail, id, { starred: true });
  assert.equal(buildPreferenceProfile(userFail, NOW).active, false, "仅 10 条 ok=1 曝光不得因 ok=0 失败记录越过 20 条冷启动门槛");

  // 2) 同日 instant + daily 重复推送：与纯 daily 推送算出完全一致的倍率
  const userDup = makeUser();
  const userClean = makeUser();
  const dupA = makeItems("p23-a", 12);
  const dupB = makeItems("p23-b", 12);
  const clnA = makeItems("p23-a", 12);
  const clnB = makeItems("p23-b", 12);
  pushLog(userDup, dupA);
  pushLog(userDup, dupB);
  for (const id of dupA.slice(0, 6)) {
    db.run(
      "INSERT INTO user_push_logs (user_id, kind, item_ids, text, count, ok, created_at) VALUES (?, 'instant', ?, '', 1, 1, ?)",
      userDup,
      JSON.stringify([id]),
      iso(0),
    );
    setState(userDup, id, { starred: true });
  }
  pushLog(userClean, clnA);
  pushLog(userClean, clnB);
  for (const id of clnA.slice(0, 6)) setState(userClean, id, { starred: true });

  const mDup = buildCategoryMultipliers(userDup, NOW);
  const mCln = buildCategoryMultipliers(userClean, NOW);
  assert.equal(mDup.get("p23-a"), mCln.get("p23-a"), "同日 instant+daily 重复推送不得改变收藏分类倍率");
  assert.equal(mDup.get("p23-b"), mCln.get("p23-b"), "同日 instant+daily 重复推送不得改变对照分类倍率");
});

/* ------------------------------------------------------------------ *
 * R3（审查 P2-d）：SELFHOST_USER_ID=0 靠 users.id 的 CHECK 保证不可达
 * ------------------------------------------------------------------ */

test("R3：users.id 有 CHECK(id > 0)，哨兵 userId=0 不可能与真实用户撞键", () => {
  const now = new Date().toISOString();
  // 建表 DDL 里带了 CHECK (id > 0)（db.ts 的 v28 建表 + v41/v44 users 重建两处）：
  // AUTOINCREMENT 本身不会自增出 0，但显式 INSERT ... id = 0（测试夹具、导入工具）照样写得进去，
  // 所以约束必须落在 DDL 上。这条用例就是证明「哨兵 0 不可达」，而不是只靠注释约定。
  assert.throws(
    () =>
      db.run(
        "INSERT INTO users (id, linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (0, 910001, 'sentinel-zero', 'rss-sentinel-zero', ?, ?)",
        now,
        now,
      ),
    /CHECK constraint failed/i,
    "users.id = 0 必须被 CHECK 拒绝：personalize 用 0 当自建站哨兵",
  );
  assert.throws(
    () =>
      db.run(
        "INSERT INTO users (id, linuxdo_id, username, rss_token, created_at, last_login_at) VALUES (-1, 910002, 'sentinel-negative', 'rss-sentinel-negative', ?, ?)",
        now,
        now,
      ),
    /CHECK constraint failed/i,
    "负数 id 同样要被拒绝（负号将来若被拿去做别的哨兵也要面对这条约束）",
  );
  // 反向对照：正常自增仍然可用，且 id 从 1 起 —— 没有把建表写坏。
  const created = makeUser();
  assert.ok(created >= 1, `正常插入必须拿到正整数 id，实际 ${created}`);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM users WHERE id = 0")?.n, 0, "库里不可能存在 id=0 的用户");
});
