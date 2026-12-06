import assert from "node:assert/strict";
import { after, test } from "node:test";

// 必须在 import db 之前设置：否则会连到真实的 data/radar.db，
// 把 v30 迁移重放一遍、改写线上 items 的分类（其它测试文件都做了这一步）
process.env.DATABASE_PATH = ":memory:";

const { closeDb, all, get, migrate, run } = await import("../src/server/db.ts");
const { discountRatio, extractOriginalPrice, extractPrice } = await import("../src/server/enrich/pricing.ts");
const { enrichItem } = await import("../src/server/enrich/index.ts");

migrate();

after(() => {
  closeDb();
});

const USD_TO_CNY = 7.2;

test("原价：采集器给的结构化原价优先于文案里的「原价 $X」", () => {
  // CheapShark 的 normalPrice 是接口一手数据，标题里那句「原价 $17.99」只是我们自己拼的可读文本
  const p = extractPrice("【免费领】 Strange Antiquities (Epic Games Store 原价 $9.99)", "免费领取 (100% off)", {
    original: 17.99 * USD_TO_CNY,
    freeFromSource: true,
  });
  assert.equal(p.price, 0);
  assert.equal(p.isFree, true);
  assert.ok(Math.abs((p.originalPrice ?? 0) - 17.99 * USD_TO_CNY) < 0.02, `结构化原价应优先，实际 ${p.originalPrice}`);
  assert.equal(p.discountPct, 1, "现价 0、原价 129.5 → 折扣 100%");
});

test("原价：没有结构化原价时回退到文案里的「原价 ￥99」", () => {
  const p = extractPrice("免费领取软件授权，原价 ￥99", "");
  assert.equal(p.price, 0);
  assert.equal(p.isFree, true);
  assert.equal(p.originalPrice, 99);
  assert.equal(p.discountPct, 1);
});

test("原价：折扣率按现价/原价算，原价缺失或不高于现价时为 null", () => {
  const deal = extractPrice("【$0.99】 Tomb Raider", "现价 $0.99，原价 $8.99", { original: 8.99 * USD_TO_CNY });
  assert.equal(deal.isFree, false);
  assert.ok(deal.discountPct !== null && deal.discountPct > 0.88 && deal.discountPct < 0.9, `实际 ${deal.discountPct}`);
  // 没有原价 → 没有折扣率（不是 0）
  assert.equal(extractPrice("某网盘会员 9.9 元", "").discountPct, null);
  // 原价 == 现价 → 不打折也不是折扣 0%
  assert.equal(discountRatio(100, 100), null);
  assert.equal(discountRatio(null, 100), null);
  assert.equal(discountRatio(50, 100), 0.5);
});

test("永久免费：和限时免费分开，且被识别后不参与折扣", () => {
  const permanent = extractPrice("Warframe 免费网游", "常驻免费，F2P");
  assert.equal(permanent.isFree, true);
  assert.equal(permanent.isPermanentFree, true);
  const limited = extractPrice("【本周免费】Them's Fightin' Herds", "原价 US$19.99", {
    original: 19.99 * USD_TO_CNY,
    freeFromSource: true,
  });
  assert.equal(limited.isFree, true);
  assert.equal(limited.isPermanentFree, false, "限时免费不能被当成永久免费");
});

test("freeFromSource：GOG discount=100 的标题里没有「免费」二字也要判成免费", () => {
  // 真实场景：GOG 返回 title="Heroes of Might and Magic 3"，摘要只有分类 + 原价
  const withoutFlag = extractPrice("Heroes of Might and Magic 3", "RPG / 原价 $9.99", { original: 9.99 * USD_TO_CNY });
  assert.equal(withoutFlag.isFree, false, "没有采集器声明时只靠文案不该判免费");
  const withFlag = extractPrice("Heroes of Might and Magic 3", "RPG / 原价 $9.99", {
    original: 9.99 * USD_TO_CNY,
    freeFromSource: true,
  });
  assert.equal(withFlag.isFree, true);
  assert.equal(withFlag.price, 0);
  assert.equal(withFlag.discountPct, 1);
});

test("原价：撤销免费的条目不能靠原价把 isFree 救回来", () => {
  const revoked = extractPrice("取消免费额度，套餐恢复原价 ￥99/月");
  assert.equal(revoked.isFree, false);
  // 恢复原价后 99 元是当前售价，不是「原价 99」
  assert.equal(revoked.price, 99);
});

test("extractOriginalPrice：只认明确标注的原价，不把售价当原价", () => {
  assert.equal(extractOriginalPrice("现价 5 元", ""), null);
  const hit = extractOriginalPrice("免费领", "原价 ￥199，现价 0 元");
  assert.ok(hit !== null && Math.abs(hit.value - 199) < 0.01);
});

test("enrichItem：采集器声明的原价与免费标记会一路带到 EnrichedItem", () => {
  const e = enrichItem(
    {
      externalId: "gog-free-1",
      url: "https://www.gog.com/en/game/some-game",
      title: "Some Old Game",
      summary: "Adventure / 原价 $9.99",
      originalPrice: 9.99 * USD_TO_CNY,
      freeFromSource: true,
      tags: [],
    },
    "gog-free",
  );
  assert.ok(e);
  assert.equal(e.isFree, true);
  assert.equal(e.price, 0);
  assert.ok(Math.abs((e.originalPrice ?? 0) - 9.99 * USD_TO_CNY) < 0.02);
  assert.equal(e.discountPct, 1);
  assert.equal(e.isPermanentFree, false);
});

test("永久免费：不能把带限时语义的 F2P 活动误判成永久免费（Steam Free Weekend 回归）", () => {
  // 真实标题（tests/routes-and-collect.test.ts:170）：含 "FREE WEEKEND" + "F2P Event" 且带截止时间
  const steamFreeWeekend =
    "🚨 FREE WEEKEND ALERT 🚨 Cities: Skylines II 🔔 Company of Heroes 3 🔔 Deep Rock Galactic: Rogue Core 💥 Have a F2P Event on #Steam 🗓️ The Event Ends Nov 16 @ 6PM U";
  const p = extractPrice(steamFreeWeekend, "");
  assert.equal(p.isFree, true, "限时免费游玩是免费");
  assert.equal(p.isPermanentFree, false, "带 FREE WEEKEND / Ends 的是限时活动，不能判永久免费，否则推送侧会整条拦掉");
  // 真正永久免费的仍然要认出来
  assert.equal(extractPrice("Warframe 免费网游", "常驻免费，F2P").isPermanentFree, true);
  assert.equal(extractPrice("某软件永久免费版", "").isPermanentFree, true);
  // 限时领取不算永久
  assert.equal(extractPrice("免费领取 7 天会员", "").isPermanentFree, false);
});

test("数据库迁移：v33 可重放（ALTER TABLE 幂等），且新列能正常读写", () => {
  // tests/classification.test.ts 会把 user_version 改回去再跑 migrate()，重放不能炸
  run("PRAGMA user_version = 29");
  migrate();
  run("PRAGMA user_version = 29");
  migrate();
  const columns = all<{ name: string }>("PRAGMA table_info(items)").map((c) => c.name);
  for (const col of ["original_price", "discount_pct", "is_permanent_free"]) {
    assert.ok(columns.includes(col), `缺少列 ${col}`);
  }
  const table = get<{ name: string }>("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_items_discount'");
  assert.ok(table, "缺少折扣索引");
});
