import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Hono } from "hono";

process.env.DATABASE_PATH = ":memory:";
process.env.SITE_MODE = "selfhost";
process.env.NODE_ENV = "test";
process.env.PUSH_CHANNEL = "none";
process.env.ENABLE_SCHEDULER = "false";

const db = await import("../src/server/db.ts");
const { CATEGORY_KEYS, CATEGORY_LABEL, CATEGORY_DESC, CATEGORY_GROUPS } = await import("../src/shared/taxonomy.ts");
const { DEFAULT_CHANNELS, FREEBIE_CATEGORY_KEYS, isFactoryChannel, validateChannels } = await import("../src/shared/channels.ts");
const { getChannelsSnapshot } = await import("../src/server/channels.ts");
const { verifyRankClusterPartition, clusterOfCategory } = await import("../src/server/rank/clusters.ts");
const { classify, demoteEditorialGoods, enforceFreebieEvidence, enrichItem, estimateBankcardRewardRmb, scoreItem } = await import("../src/server/enrich/index.ts");
const { alignKindWithCategory } = await import("../src/server/enrich/kind.ts");
const { bankcardPeriodicMergeKey, resolveDbMergeKey } = await import("../src/server/enrich/alias.ts");
const { TitleDeduper } = await import("../src/server/enrich/dedup.ts");
const { penaltyFactor } = await import("../src/server/enrich/score.ts");
const { titleKey: pushTitleKey } = await import("../src/server/push.ts");
const { reclassifyStoredItems } = await import("../src/server/ai-admin.ts");
const { reconcileSourceCategory } = await import("../src/server/source-settings.ts");
const { ensureSources, ingestItems } = await import("../src/server/collectors/index.ts");
const { registerApi } = await import("../src/server/routes.ts");
const { CATEGORY_ICONS } = await import("../src/web/src/lib/categoryIcons.ts");

const app = new Hono();

before(() => {
  db.migrate();
  ensureSources();
  registerApi(app);
});

after(() => {
  db.closeDb();
});

test("bankcard 第 27 分类词表、排序兴趣簇、Web 图标与 Flutter 图标全链路一致", () => {
  assert.equal(CATEGORY_KEYS.length, 27);
  assert.equal(CATEGORY_KEYS.includes("bankcard"), true);
  assert.equal(CATEGORY_LABEL.bankcard, "银行卡/支付");
  assert.ok(CATEGORY_DESC.bankcard.includes("立减金"));
  assert.equal(CATEGORY_GROUPS.find((g) => g.key === "freebie")?.categories.includes("bankcard"), true);
  assert.equal(FREEBIE_CATEGORY_KEYS.includes("bankcard"), true);

  for (const key of ["verified", "free", "deal", "info"]) {
    const ch = DEFAULT_CHANNELS.find((c) => c.key === key)!;
    assert.equal(ch.categories.includes("bankcard"), true, `出厂频道 ${key} 必须包含 bankcard`);
  }

  const partition = verifyRankClusterPartition();
  assert.equal(partition.ok, true, `27 分类真分区校验失败: ${JSON.stringify(partition)}`);
  assert.equal(clusterOfCategory("bankcard"), "life_deals");

  assert.equal(CATEGORY_ICONS.bankcard, "CreditCard");
  const dartThumb = readFileSync(resolve(import.meta.dirname, "../app/lib/widgets/item_thumb.dart"), "utf8");
  assert.match(dartThumb, /'bankcard':\s*Icons\.credit_card_outlined/);

  // validateChannels 保持严格，不接受未知分类
  const bad = validateChannels([{ key: "x", label: "X", categories: ["not-a-cat"], exclude: [] }]);
  assert.equal(bad.ok, false);
});

test("v57 迁移：升级前已保存的 settings.channels 追加 bankcard 保持 isFactoryChannel，且不改动自定义频道", () => {
  const preFreebie = FREEBIE_CATEGORY_KEYS.filter((c) => c !== "bankcard");
  const preDeal = DEFAULT_CHANNELS.find((c) => c.key === "deal")!.categories.filter((c) => c !== "bankcard");
  const preInfo = DEFAULT_CHANNELS.find((c) => c.key === "info")!.categories.filter((c) => c !== "bankcard");
  const saved = {
    rev: 4,
    channels: [
      { key: "verified", label: "真福利", categories: preFreebie, exclude: ["pan", "course", "offline", "lottery", "opensource"], visible: true, order: 0, labelStyle: "category" },
      { key: "deal", label: "我的好价", categories: preDeal, exclude: ["pan", "course"], visible: true, order: 1, labelStyle: "category" },
      { key: "info", label: "行业资讯", categories: preInfo, exclude: ["pan", "course"], visible: false, order: 2, labelStyle: "news" },
      { key: "free", label: "精简含实物", categories: ["goods", "vps"], exclude: [], visible: false, order: 3, labelStyle: "category" },
      { key: "only-ai", label: "只要 AI", categories: ["ai", "cloud"], exclude: [], visible: true, order: 4, labelStyle: "category" },
    ],
  };
  db.run(
    "INSERT INTO settings (key, value, updated_at) VALUES ('channels', ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    JSON.stringify(saved),
    "2026-12-01T00:00:00.000Z",
  );

  // 同时插入两条 P0 银行卡源历史条目（一条无人工纠正，一条有人工纠正）
  const now = new Date().toISOString();
  db.run("DELETE FROM items WHERE source_id = 'rss-flyformiles-hk'");
  const r1 = db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, kind, score, status, ai, first_seen_at, last_seen_at)
     VALUES ('rss-flyformiles-hk', 'bc1', 'https://bc.test/1', 'bc.test/1', '汇丰信用卡迎新回赠', 'k1', 'goods', 'deal', 70, 'active', '{"category":"goods","keep":true}', ?, ?)`,
    now, now,
  );
  const r2 = db.run(
    `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, kind, score, status, first_seen_at, last_seen_at)
     VALUES ('rss-flyformiles-hk', 'bc2', 'https://bc.test/2', 'bc.test/2', '人工保留在 goods 的条目', 'k2', 'goods', 'deal', 60, 'active', ?, ?)`,
    now, now,
  );
  const id1 = Number(r1.lastInsertRowid);
  const id2 = Number(r2.lastInsertRowid);
  db.run(
    "INSERT INTO item_classification_overrides (item_id, category, kind, note, updated_at) VALUES (?, 'goods', NULL, 'keep', ?)",
    id2, now,
  );

  // 回拨到 v56 重放迁移
  db.run("PRAGMA user_version = 56");
  assert.equal(db.migrate(), db.MIGRATION_VERSION);

  const snap = getChannelsSnapshot();
  assert.equal(snap.error, undefined);
  assert.equal(snap.version, 5, "发生迁移时 rev 应递增");
  const verified = snap.channels.find((c) => c.key === "verified")!;
  const deal = snap.channels.find((c) => c.key === "deal")!;
  const narrowed = snap.channels.find((c) => c.key === "free")!;
  const onlyAi = snap.channels.find((c) => c.key === "only-ai")!;
  assert.equal(isFactoryChannel(verified), true, "verified 追加 bankcard 后必须保持出厂口径");
  assert.equal(isFactoryChannel(deal), true, "deal 追加 bankcard 后必须保持出厂口径");
  assert.equal(deal.label, "我的好价", "管理员自定义频道名必须保留");
  assert.equal(narrowed.categories.includes("bankcard"), true, "手动缩窄过但仍含 goods 的出厂频道应追加 bankcard");
  assert.deepEqual(onlyAi.categories, ["ai", "cloud"], "不含 goods 的自定义频道不得被篡改");

  const row1 = db.get<{ category: string; ai: string }>("SELECT category, ai FROM items WHERE id = ?", id1)!;
  const row2 = db.get<{ category: string }>("SELECT category FROM items WHERE id = ?", id2)!;
  assert.equal(row1.category, "bankcard", "P0 银行卡源历史 goods 条目应迁至 bankcard");
  assert.equal((JSON.parse(row1.ai) as { category: string }).category, "bankcard", "ai JSON 里的 goods 应同步更新");
  assert.equal(row2.category, "goods", "人工纠正过的条目不得被覆盖");

  // 再次回拨重放：幂等不重复递增 rev
  db.run("PRAGMA user_version = 56");
  assert.equal(db.migrate(), db.MIGRATION_VERSION);
  assert.equal(getChannelsSnapshot().version, 5);

  db.run("DELETE FROM item_classification_overrides WHERE item_id = ?", id2);
  db.run("DELETE FROM items WHERE source_id = 'rss-flyformiles-hk'");
  db.run("DELETE FROM settings WHERE key = 'channels'");
});

test("bankcard 分类规则、降级隔离、分层评分与引流惩罚豁免", () => {
  assert.equal(classify("招行 12 月免费领 5 元微信立减金", "").category, "bankcard");
  assert.equal(classify("Chase Sapphire Preferred 75,000 points welcome bonus", "Amex/Chase credit card").category, "bankcard");
  assert.equal(classify("招商银行发布 2026 年三季报财报营收增长", "净利润与股价").category, "finance");

  // 不被 demoteEditorialGoods 降成 tech/offline，不被 EDITORIAL_CATEGORIES 强降成 info
  assert.equal(demoteEditorialGoods("bankcard", "freebie", { title: "招行 5 元微信立减金攻略" }), "bankcard");
  assert.equal(enforceFreebieEvidence("freebie", "free", "招行免费领 5 元微信立减金", "bankcard").kind, "freebie");
  assert.equal(alignKindWithCategory("info", { title: "招行免费领 5 元微信立减金", category: "bankcard" }), "freebie");

  // 金额估算：剥除「满 $4,000 / 消费满 3000」门槛，正确识别奖励额
  assert.equal(estimateBankcardRewardRmb("招行免费领 2 元微信立减金"), 2);
  assert.ok((estimateBankcardRewardRmb("消费满 $4,000 返现 $200") ?? 0) >= 1400);
  assert.ok((estimateBankcardRewardRmb("消费满 $4,000 返现 $200") ?? 0) < 2000, "不得把 $4000 刷卡门槛误算成奖励");
  assert.ok((estimateBankcardRewardRmb("Spend $4,000 earn 60,000 points bonus") ?? 0) >= 4000);

  const small = scoreItem({
    title: "招行免费领 2 元微信立减金",
    summary: "",
    publishedAt: new Date().toISOString(),
    sourceId: "tg-tossichannel",
    category: "bankcard",
    tags: ["bankcard"],
    expiresAt: null,
    isFree: true,
    kind: "freebie",
  });
  const big = scoreItem({
    title: "汇丰信用卡迎新开卡礼回赠 800 港元",
    summary: "",
    publishedAt: new Date().toISOString(),
    sourceId: "rss-flyformiles-hk",
    category: "bankcard",
    tags: ["bankcard"],
    expiresAt: null,
    isFree: false,
    kind: "deal",
  });
  assert.match(small.reason, /小额立减/);
  assert.match(big.reason, /大额奖励/);

  // 「微信立减金 / 微信立減金」与 bankcard「返现」不误吃 0.6x 引流惩罚；真正「加微信私信」仍惩罚
  assert.equal(penaltyFactor("招行免费领 5 元微信立减金", "", "bankcard").factor, 1);
  assert.deepEqual(penaltyFactor("微信立减金 5 元", "", "bankcard"), { factor: 1, notes: [] });
  assert.deepEqual(penaltyFactor("微信立減金 5 元", "", "bankcard"), { factor: 1, notes: [] });
  assert.equal(penaltyFactor("Amex 信用卡返现 $200", "", "bankcard").factor, 1);
  assert.ok(penaltyFactor("免费领立减金，加微信私信进群", "", "bankcard").factor < 1);
  assert.ok(penaltyFactor("返现推广链接点击购买", "", "goods").factor < 1);
});

test("bankcard 确定性周期去重：同银行同活动同自然月合并，跨月与跨行分离，不同开卡礼不误合并", () => {
  const k1 = bankcardPeriodicMergeKey("招行 12 月微信立减金 2 元", "2026-12-03T08:00:00Z");
  const k2 = bankcardPeriodicMergeKey("招商银行 微信立减金 5 元活动", "2026-12-20T08:00:00Z");
  const kNextMonth = bankcardPeriodicMergeKey("招商银行 微信立减金 5 元活动", "2027-01-02T08:00:00Z");
  const kOtherBank = bankcardPeriodicMergeKey("工商银行 微信立减金 5 元活动", "2026-12-20T08:00:00Z");

  assert.equal(k1, "bc:cmb:wx-lijianjin:2026-12");
  assert.equal(k2, k1);
  assert.equal(kNextMonth, "bc:cmb:wx-lijianjin:2027-01");
  assert.equal(kOtherBank, "bc:icbc:wx-lijianjin:2026-12");

  // resolveDbMergeKey 传入 category=bankcard 时启用周期合并键
  assert.equal(resolveDbMergeKey("招行微信立减金2元", "", { category: "bankcard", publishedAt: "2026-12-10T00:00:00Z" }), "bc:cmb:wx-lijianjin:2026-12");

  // 同银行不同卡种开卡礼不走泛化周期键，避免误合并
  assert.equal(bankcardPeriodicMergeKey("Chase Sapphire Preferred 75k welcome bonus", "2026-12-10T00:00:00Z"), null);
  assert.equal(bankcardPeriodicMergeKey("Chase Freedom Unlimited $200 bonus", "2026-12-10T00:00:00Z"), null);

  // 繁体港卡周期键支持
  assert.equal(
    bankcardPeriodicMergeKey("中銀香港 12 月微信立減金 10 港元", "2026-12-10T00:00:00Z"),
    "bc:bochk:wx-lijianjin:2026-12",
  );

  // TitleDeduper：同月跨 >48h 合并，跨月即使仅差 24h 也分离
  const dec3 = { title: "招行 微信立减金 2 元", category: "bankcard", publishedAt: "2026-12-03T08:00:00Z" };
  const dec20 = { title: "招商银行 微信立减金 5 元", category: "bankcard", publishedAt: "2026-12-20T08:00:00Z" };
  const dec31 = { title: "招行 微信立减金 5 元", category: "bankcard", publishedAt: "2026-12-31T12:00:00Z" };
  const jan1 = { title: "招行 微信立减金 5 元", category: "bankcard", publishedAt: "2027-01-01T12:00:00Z" };
  const td = new TitleDeduper([dec3, dec20, dec31, jan1], [], { maxGapHours: 48 });
  assert.equal(td.rootOf(dec3), td.rootOf(dec20), "同月 bc: 周期条目应突破 48h 窗口合并");
  assert.notEqual(td.rootOf(dec31), td.rootOf(jan1), "跨自然月周期条目即使仅差 24h 也不得合并");

  // UTC+8（Asia/Shanghai）月界：2026-12-31T16:00:00Z = 北京时间 2027-01-01 00:00:00
  assert.equal(bankcardPeriodicMergeKey("招行微信立减金", "2026-12-31T15:59:59Z"), "bc:cmb:wx-lijianjin:2026-12");
  assert.equal(bankcardPeriodicMergeKey("招行微信立减金", "2026-12-31T16:00:00Z"), "bc:cmb:wx-lijianjin:2027-01");
  assert.equal(bankcardPeriodicMergeKey("招行微信立减金", "2026-12-31 16:00:00"), "bc:cmb:wx-lijianjin:2027-01");
  assert.notEqual(bankcardPeriodicMergeKey("招行 2026/13 微信立减金", null), "bc:cmb:wx-lijianjin:2026-13");
});

test("bankcard 分类防误杀、繁体港卡覆盖、积分/数字误估修复与多词品牌冲突", () => {
  // 高频非卡类标题不得被误判为 bankcard
  assert.equal(classify("RTX 5090 新卡发布测评", "").category, "hardware");
  assert.notEqual(classify("中国移动新卡 19 元 100G 流量", "").category, "bankcard");
  assert.notEqual(classify("eSIM 新卡免费领取 1GB", "").category, "bankcard");
  assert.equal(classify("某 VPS 黑五特价，支持返现", "").category, "vps");
  assert.notEqual(classify("代码在运行中行不行", "").category, "bankcard");
  assert.notEqual(classify("表格支持新建行与删除行", "").category, "bankcard");
  assert.notEqual(classify("Git 提交行注释规范", "").category, "bankcard");
  assert.notEqual(classify("华为发布新款手机，广发邀请函", "").category, "bankcard");
  assert.equal(classify("恒生科技震荡走强，花旗看好下半年", "").category, "stock");
  assert.notEqual(classify("迎新晚会", "").category, "bankcard");
  assert.notEqual(classify("迎新晚会领红包抽奖", "").category, "bankcard");
  assert.notEqual(classify("年会回赠礼品福利", "").category, "bankcard");

  // 微信支付立减金与话费共现应归 bankcard，不被 goods 抢走
  assert.equal(classify("微信支付立减金 5 元充话费", "").category, "bankcard");

  // enrichItem：银行卡专源 categoryHint="bankcard" 可兜底落入 goods 的条目，但不覆盖 finance/stock
  assert.equal(classify("招行 12 月话费充值优惠券", "").category, "goods");
  const rescued = enrichItem(
    {
      externalId: "hint-1",
      url: "https://bc-hint.test/1",
      title: "招行 12 月话费充值优惠券",
      summary: "限时领取",
      publishedAt: "2026-12-10T08:00:00Z",
    },
    "tg-tossichannel",
    { categoryHint: "bankcard" },
  )!;
  assert.equal(rescued.category, "bankcard");
  assert.equal(
    resolveDbMergeKey(rescued.title, rescued.summary ?? "", { category: rescued.category, publishedAt: rescued.publishedAt }),
    "bc:cmb:topup:2026-12",
  );
  const finItem = enrichItem(
    { externalId: "hint-fin", url: "https://bc-hint.test/fin", title: "招商银行发布 2026 年三季报财报营收增长", summary: "净利润与股价" },
    "tg-tossichannel",
    { categoryHint: "bankcard" },
  )!;
  assert.equal(finItem.category, "finance");

  // 繁体港卡主力源应正确归类为 bankcard
  assert.equal(classify("中銀香港 12 月微信立減金 10 港元", "").category, "bankcard");
  assert.equal(classify("滙豐信用卡迎新簽賬滿 HK$8,000 回贈 HK$800 現金 / 20,000 里數", "").category, "bankcard");

  // 繁体港卡金额估算 + 门槛剥离 + 国内积分/裸年份防误估
  assert.equal(Math.round(estimateBankcardRewardRmb("滙豐信用卡迎新簽賬滿 HK$8,000 回贈 HK$800 現金") ?? 0), 736);
  assert.equal(Math.round(estimateBankcardRewardRmb("滙豐信用卡迎新簽賬滿 HK$8,000 回贈 20,000 里數") ?? 0), 1400);
  assert.equal(estimateBankcardRewardRmb("工行 10000 积分兑换"), 20);
  assert.equal(estimateBankcardRewardRmb("2026 返现活动指南"), null);
  assert.equal(estimateBankcardRewardRmb("存款 5000 元奖励"), null);

  // EXCLUSIVE_BRANDS 含空格英文品牌（capital one）与繁体（滙豐）生效，不误合并不同发卡行（走中文话题与 Jaccard 双路径）
  const capOne = { title: "Capital One 信用卡迎新限时开卡礼 75k 奖励活动", category: "bankcard" };
  const chase = { title: "Chase 信用卡迎新限时开卡礼 75k 奖励活动", category: "bankcard" };
  const brandTd = new TitleDeduper([capOne, chase]);
  assert.notEqual(brandTd.rootOf(capOne), brandTd.rootOf(chase), "capital one 与 chase 必须触发品牌冲突");

  const hsbcTrad = { title: "滙豐信用卡迎新限时签账回赠优惠活动攻略", category: "bankcard" };
  const sc = { title: "渣打信用卡迎新限时签账回赠优惠活动攻略", category: "bankcard" };
  const hkTd = new TitleDeduper([hsbcTrad, sc]);
  assert.notEqual(hkTd.rootOf(hsbcTrad), hkTd.rootOf(sc), "滙豐 与 渣打 必须触发品牌冲突");

  // 短银行简称（招行/工行/建行/农行）同样触发品牌冲突，不被 Jaccard 合并
  const cmbShort = { title: "招行信用卡新户限时消费达标领好礼活动攻略", category: "bankcard" };
  const icbcShort = { title: "工行信用卡新户限时消费达标领好礼活动攻略", category: "bankcard" };
  const shortTd1 = new TitleDeduper([cmbShort, icbcShort]);
  assert.notEqual(shortTd1.rootOf(cmbShort), shortTd1.rootOf(icbcShort), "招行 与 工行 短简称不得误合并");
  const ccbShort = { title: "建行信用卡新户限时消费达标领好礼活动攻略", category: "bankcard" };
  const abcShort = { title: "农行信用卡新户限时消费达标领好礼活动攻略", category: "bankcard" };
  const shortTd2 = new TitleDeduper([ccbShort, abcShort]);
  assert.notEqual(shortTd2.rootOf(ccbShort), shortTd2.rootOf(abcShort), "建行 与 农行 短简称不得误合并");
});

test("bankcard 全链路 title_key 同步、push 不覆盖、dedup_bucket 重建与列表按月折叠", async () => {
  // push.ts titleKey 保留 bc: 周期键
  assert.equal(
    pushTitleKey("招行微信立减金 2 元", { category: "bankcard", publishedAt: "2026-12-10T00:00:00Z" }),
    "bc:cmb:wx-lijianjin:2026-12",
  );

  // 模拟老库旧 dedup_bucket（无 bc: -1 桶），验证 v57 回拨重建虚拟列并补齐历史 bc: title_key
  const conn = db.getDb();
  conn.exec("DROP INDEX IF EXISTS idx_items_title_bucket");
  conn.exec("ALTER TABLE items DROP COLUMN dedup_bucket");
  conn.exec(
    "ALTER TABLE items ADD COLUMN dedup_bucket INTEGER GENERATED ALWAYS AS (CASE WHEN category = 'game' THEN -1 ELSE CAST(julianday(COALESCE(published_at, first_seen_at)) / 2 AS INTEGER) END) VIRTUAL",
  );
  conn.exec("CREATE INDEX idx_items_title_bucket ON items(status, title_key, dedup_bucket, score DESC, id) WHERE deleted_at IS NULL");

  const src = "tg-tossichannel";
  db.run("DELETE FROM items WHERE source_id = ?", src);
  const ins = (ext: string, title: string, pub: string, key = "old-key") =>
    Number(
      db.run(
        `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, kind, score, status, is_free, obtain, published_at, first_seen_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, 'bankcard', 'freebie', 75, 'active', 1, 'free', ?, ?, ?)`,
        src, ext, `https://bc-month.test/${ext}`, `bc-month.test/${ext}`, title, key, pub, pub, pub,
      ).lastInsertRowid,
    );
  const idDec3 = ins("m1", "招行 12 月微信立减金 2 元", "2026-12-03T08:00:00.000Z");
  const idDec20 = ins("m2", "招商银行 微信立减金 5 元", "2026-12-20T08:00:00.000Z");
  const idJan2 = ins("m3", "招商银行 微信立减金 5 元", "2027-01-02T08:00:00.000Z");
  const idNonPeriodic1 = ins("np1", "Chase Sapphire Preferred 迎新活动", "2026-12-03T08:00:00.000Z", "chase-sapphire-offer");
  const idNonPeriodic2 = ins("np2", "Chase Sapphire Preferred 迎新活动", "2026-12-20T08:00:00.000Z", "chase-sapphire-offer");

  db.run("PRAGMA user_version = 56");
  assert.equal(db.migrate(), db.MIGRATION_VERSION);

  assert.equal(db.get<{ title_key: string }>("SELECT title_key FROM items WHERE id = ?", idDec3)!.title_key, "bc:cmb:wx-lijianjin:2026-12");
  assert.equal(db.get<{ dedup_bucket: number }>("SELECT dedup_bucket FROM items WHERE id = ?", idDec3)!.dedup_bucket, -1);
  assert.notEqual(db.get<{ dedup_bucket: number }>("SELECT dedup_bucket FROM items WHERE id = ?", idNonPeriodic1)!.dedup_bucket, -1);

  // /api/items 列表合并：12-03 与 12-20 的 bc: 周期条目折成 1 条，01-02 独立，非周期银行卡跨 17 天仍独立
  const listRes = await app.request(`/api/items?source=${src}&merge=1&limit=20`);
  assert.equal(listRes.status, 200);
  const listBody = (await listRes.json()) as { items: Array<{ id: number }>; total: number };
  assert.equal(listBody.total, 4, "同月跨 17 天的 bc: 周期条目应折为 1 条，跨月与非周期条目保持独立");
  const keptDecId = listBody.items.find((x) => x.id === idDec3 || x.id === idDec20)!.id;
  const relRes = await app.request(`/api/items/${keptDecId}/related`);
  assert.equal(relRes.status, 200);
  const relBody = (await relRes.json()) as { items: Array<{ id: number }> };
  assert.equal(relBody.items.length, 1, "/related 应能展开同月另一条周期报道");
  assert.ok([idDec3, idDec20].includes(relBody.items[0]!.id));
  assert.ok(listBody.items.some((x) => x.id === idNonPeriodic1) && listBody.items.some((x) => x.id === idNonPeriodic2));

  // 二次采集更新已由 AI 归为 bankcard 的条目时（规则分类偏向 goods），不得用规则分类覆盖 title_key
  const neutralSrc = "rss-ithome";
  db.run("DELETE FROM items WHERE source_id = ? AND external_id = 'ai-reingest-goods'", neutralSrc);
  const mixedItem = {
    externalId: "ai-reingest-goods",
    url: "https://bc-month.test/ai-reingest-goods",
    title: "京东淘宝天猫拼多多包邮招商银行12月微信立减金",
    summary: "限时领取",
    publishedAt: "2026-12-12T00:00:00.000Z",
  };
  assert.equal(classify(mixedItem.title, mixedItem.summary).category, "goods", "前置条件：纯规则偏向 goods");
  assert.equal(ingestItems(neutralSrc, [mixedItem]).inserted, 1);
  const mixedRow = db.get<{ id: number; title_key: string }>(
    "SELECT id, title_key FROM items WHERE source_id = ? AND external_id = 'ai-reingest-goods'",
    neutralSrc,
  )!;
  assert.notEqual(mixedRow.title_key, "bc:cmb:wx-lijianjin:2026-12");
  db.run(
    "UPDATE items SET category = 'bankcard', ai = '{\"category\":\"bankcard\",\"keep\":true}', ai_keep = 1, title_key = 'bc:cmb:wx-lijianjin:2026-12' WHERE id = ?",
    mixedRow.id,
  );
  ingestItems(neutralSrc, [mixedItem]);
  assert.equal(
    db.get<{ title_key: string }>("SELECT title_key FROM items WHERE id = ?", mixedRow.id)!.title_key,
    "bc:cmb:wx-lijianjin:2026-12",
    "二次采集更新已由 AI 归为 bankcard 的行时必须按 nextClassification.category 保留 bc: title_key",
  );
  db.run("DELETE FROM items WHERE id = ?", mixedRow.id);

  // reclassifyStoredItems 刷新缺失/旧的 bc: title_key
  db.run("UPDATE items SET title_key = 'stale' WHERE id = ?", idDec3);
  reclassifyStoredItems("all", { itemId: idDec3 });
  assert.equal(
    db.get<{ title_key: string }>("SELECT title_key FROM items WHERE id = ?", idDec3)!.title_key,
    "bc:cmb:wx-lijianjin:2026-12",
  );

  // reconcileSourceCategory 切到 fixedCategory=bankcard 时同步更新 title_key
  const customSrc = "rss-bc-reconcile-test";
  db.run("DELETE FROM items WHERE source_id = ?", customSrc);
  db.run("DELETE FROM sources WHERE id = ?", customSrc);
  db.run(
    "INSERT INTO sources (id, name, kind, enabled, config, interval_sec, created_at) VALUES (?, 'BC Test', 'rss', 1, ?, 1800, ?)",
    customSrc, JSON.stringify({ fixedCategory: "bankcard", feeds: [] }), "2026-12-10T00:00:00.000Z",
  );
  const recId = Number(
    db.run(
      `INSERT INTO items (source_id, external_id, url, url_key, title, title_key, category, kind, score, status, published_at, first_seen_at, last_seen_at)
       VALUES (?, 'r1', 'https://bc-rec.test/1', 'bc-rec.test/1', '工商银行微信立减金 3 元', 'plain-key', 'goods', 'freebie', 70, 'active', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z', '2026-12-15T00:00:00.000Z')`,
      customSrc,
    ).lastInsertRowid,
  );
  reconcileSourceCategory(customSrc);
  assert.equal(
    db.get<{ title_key: string }>("SELECT title_key FROM items WHERE id = ?", recId)!.title_key,
    "bc:icbc:wx-lijianjin:2026-12",
  );

  db.run("DELETE FROM items WHERE source_id IN (?, ?)", src, customSrc);
  db.run("DELETE FROM sources WHERE id = ?", customSrc);
  assert.ok(idJan2 > 0);
});
