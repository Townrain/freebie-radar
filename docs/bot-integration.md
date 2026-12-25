# 个人 Bot 接入契约

给**没有公网 IP**的个人 bot（QQ / Discord / Telegram / 自建机器人等）用的出站拉取与个性化闭环接口。
站点不需要能访问你的 bot，bot 只要能访问站点即可：拿一枚独立 token，拉取 `GET /api/bot/items`，并在推送后回传曝光（`POST /api/bot/exposures`）、查询偏好画像（`GET /api/bot/preferences`）或同步聊天内反馈（`POST /api/bot/feedback`）。

这套凭证与登录会话 Cookie、`ADMIN_TOKEN`、`INGEST_TOKEN`、个人 `RSS token` **完全隔离**：
单独的表、单独的摘要、单独的鉴权入口，并支持可选绑定到某个 `userId`（自建单人站未绑定时默认对应站长画像；公开站需绑定具体用户才能使用个性化与曝光/反馈写入；绑定的用户一旦被禁用或删除，凭证立刻失效）。任何其它凭据都打不开 `/api/bot/*`，这个 token 也打不开任何其它接口。

---

## 1. 拿 token

凭证由管理员在管理区生成，管理接口本身仍走 `ADMIN_TOKEN` 闸门。

```sh
curl -X POST https://your-host/api/admin/bot-tokens \
  -H 'Authorization: Bearer <ADMIN_TOKEN>' \
  -H 'Content-Type: application/json' \
  -d '{"name":"我的 QQ 机器人"}'
```

响应（`token` 明文**只出现这一次**，请立刻存进 bot 的密钥管理；库里只存 sha256 摘要）：

```json
{
  "token": "frbot_<43 字符 base64url>",
  "view": {
    "id": 1,
    "name": "我的 QQ 机器人",
    "tokenMask": "frbot_***a1b2",
    "userId": null,
    "createdAt": "2026-12-22T12:00:00.000Z",
    "revokedAt": null,
    "lastUsedAt": null,
    "revoked": false
  }
}
```

其它管理动作：

| 动作 | 请求 | 说明 |
| --- | --- | --- |
| 列出 | `GET /api/admin/bot-tokens` | 只返回掩码、绑定的 `userId` 与状态，不含摘要/明文 |
| 绑定用户 | `PATCH /api/admin/bot-tokens/:id` | 传 `{"userId": 1}` 或 `{"userId": null}` 更新个性化归属（自建单人站留空即默认站长） |
| 撤销 | `POST /api/admin/bot-tokens/:id/revoke` | 旧 token **立刻**失效；首次调用返回 `200 {"ok":true}`，对已撤销或不存在的凭证返回 `404`（状态不变，重复调用不会产生副作用） |
| 轮换 | `POST /api/admin/bot-tokens/:id/rotate` | 生成新 token，旧 token 当场失效；已撤销的凭证不能轮换，要新建 |

轮换后 `id` 不变，便于追踪同一枚 bot 的审计轨迹；`lastUsedAt` 在轮换时清零。


### 用户自助签发（`/api/me/bot-tokens`）

公开站的登录用户可以在自己账号下自助签发 Bot token，不用等管理员代建（页面入口与三步上手见 [Muse 零部署接入](./muse-quickstart.md)）。四个端点都要求登录会话（`radar_session` Cookie），站点暂停个人功能（`personalSuspended`）期间一律 `403`，并按用户限流（读 60 次/分钟、写 10 次/分钟，超限 `429` + `Retry-After`）。

| 动作 | 请求 | 说明 |
| --- | --- | --- |
| 列出自己的 | `GET /api/me/bot-tokens` | 只返回 `userId = 当前登录用户` 的凭证掩码与元数据（`lastUsedAt` / `revoked` / `revokedAt`），不含摘要/明文 |
| 新建 | `POST /api/me/bot-tokens` | 请求体 `{"name":"我的 QQ 机器人"}`；强制绑定到当前登录用户（请求体里的 `userId` 会被忽略），明文 `token` 只在这次响应返回；每个用户最多保留 **3 个有效（未撤销）token**，超限返回 `409` |
| 轮换 | `POST /api/me/bot-tokens/:id/rotate` | 只能操作自己的凭证；旧 token 当场失效，新 token 明文只返回这一次；已撤销或不属于自己返回 `404` |
| 撤销 | `POST /api/me/bot-tokens/:id/revoke` | 只能操作自己的凭证；首次 `200 {"ok":true}`，重复撤销或已撤销返回 `404` |

越权操作他人的 token（轮换/撤销）一律返回 `404`，与「凭证不存在」不可区分，不泄露凭证是否存在。

管理区 `GET /api/admin/bot-tokens` 仍是站长全局审计与代管入口，支持 `?userId=<id>` 按用户筛选（非法值返回 `400`）；`POST /api/admin/bot-tokens`、`PATCH /api/admin/bot-tokens/:id`、`revoke`、`rotate` 的管理员语义与 200/404 口径不变。
---

## 2. 端点

### `GET /api/bot/items`

鉴权：`Authorization: Bearer <bot token>`。缺 token / token 错 / 已撤销 → `401`。


**单用户频率配额**：绑定用户的 bot token 按 `userId` 共享 **120 次/分钟**（`/api/bot/*` 各端点合并计数，与网页限流共用同一个限流器），超限返回 `429` + `Retry-After`；未绑定 token 不占用户配额，只受全站按 IP 的读写限流约束。
| 参数 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `limit` | number | 20 | 本页条数，1–100（超出夹紧） |
| `since` | ISO 时间 | 无 | 只返回 `COALESCE(published_at, first_seen_at) >= since OR first_seen_at >= since` 的条目（`first_seen_at` 兜底晚入库但 `published_at` 较旧的条目），**增量拉取用这个** |
| `after` | number | 无 | 仅 `sort=id` 可用：只返回 `id < after` 的条目，按 id 倒序**翻历史**用；可与 `since` 叠加（`sort=score` 下传 `after` 返回 400） |
| `offset` | number | 0 | 仅 `sort=score` 可用：候选池偏移量（0–500），配合 `next_offset` 稳定翻页（`sort=id` 下传 `offset` 返回 400） |

> **候选池上限（`sort=score`）**：先按 `score DESC, id DESC` 取评分最高的前 **500** 行，再在 JS 里复用推送口径做屏蔽词 / 筛选 / 去重 / 个性化重排，最后按 `offset` 切片；`offset` 夹紧在 0–500，超过候选池后返回空数组且 `next_offset: null`。
> 取舍：这些过滤与重排必须复用推送引擎的同一批函数，无法下推到 SQL，500 行上限把单次请求的扫描成本钉在常数级；日报/推送选条（`limit ≤ 100`）已够用，需要更早的历史条目请走 `sort=id` + `after` 游标增量拉取（其 SQL 扫描上限同样是 500 行 = `min(max(limit*4, 100), 500)`，被过滤的行不占 `limit`）。
| `sort` | `id` \| `score` | `id` | `id` 用于游标增量拉取；`score` 按评分降序召回，适合日报选条 |
| `personal` | `0` \| `1` | `0` | 传 `1` 时附带 `personal_score` / `personal_multiplier` 与顶层 `personal_active`（不改原始 `score`）；配合 `sort=score` 会按雷达个性化重排 |

> **公开站可见性**：`SITE_MODE=public` 时，未绑定 `userId` 的 bot token 没有登录身份，按游客口径过滤 `GUEST_HIDDEN_CATEGORIES`（默认 `pan,course`，复用 `guestHiddenClause`）；绑定到具体用户的 token 按该账号口径（与登录态 `/api/items` 一致，不受游客隐藏分类限制）；自建站没有游客概念，全部分类可见。

响应：

```json
{
  "items": [
    {
      "id": 123,
      "title": "...",
      "url": "https://...",
      "category": "game",
      "obtain": "free",
      "score": 82.5,
      "expires_at": "2026-12-30T00:00:00.000Z",
      "image_url": "https://...",
      "codes": ["ABCD-EFGH"],
      "ai_reason": "限时免费，可永久保留",
      "source": "epic-free",
      "published_at": "2026-12-22T09:00:00.000Z"
    }
  ],
  "next_cursor": 118,
  "has_more": true
}
```

**筛选口径不是另一套**：`kinds / categories / keywords / maxPrice / lang / 去重 / 屏蔽词 / AI 验真`
直接复用推送引擎的同一批函数 —— `loadActiveBlockRules()` + `isBlocked()`、`passesPushFilters()`、
`dedupeByTitle()`（同一个 `TitleDeduper`，候选带 `urlKey`/`canonicalId`/`title`；同 URL 在入库层另有 `items.url_key` 唯一索引兜底）与 `getAiSettings()`。管理员在推送面板改了规则，bot 立刻跟着变。
其中 `keywords` 来自全站推送路由（`routes[].keywords`），不会在 bot 接口里另开一套关键词配置。

### 字段表

默认返回下面 12 个核心字段；传 `personal=1` 时额外附带 `personal_score` 与 `personal_multiplier`（共 14 个字段）及顶层 `personal_active`。
**不含** `summary / tags / friction / raw / status / starred / liked / read / ai` 原对象等网页专用字段（网页与公开 RSS 列表接口 `/api/items`、`/api/items/:id` 额外返回 `friction` 领取门槛数组并支持 `?excludeFriction=card_required,auto_renew,realname_cn,edu_required,physical_ship,invite_only` 排除筛选）。
`null` 表示站点没有该数据；`codes` 恒为数组。

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `id` | number | 条目 id，也是 `after` 游标用的值 |
| `title` | string | 标题 |
| `url` | string | 领取链接 |
| `category` | string \| null | 小类 key（见 `src/shared/taxonomy.ts`） |
| `obtain` | string \| null | 获取方式（free / paid / conditional / lottery …） |
| `score` | number | 综合评分 |
| `expires_at` | string \| null | 截止时间（ISO） |
| `image_url` | string \| null | 封面图 |
| `codes` | string[] | 抽取到的兑换码 |
| `ai_reason` | string \| null | AI 推荐理由（已验真条目才有） |
| `source` | string | 数据源 id（如 `epic-free`） |
| `published_at` | string \| null | 发布时间（ISO） |
| `personal_score` | number | 仅 `personal=1` 时返回：雷达个性化加权分（保留一位小数），原始 `score` 保持不变 |
| `personal_multiplier` | number | 仅 `personal=1` 时返回：综合偏好倍率（自动贝叶斯 × 手动微调，保留两位小数） |

### `POST /api/bot/exposures`（上报推送曝光）

Bot 发完日报或即时推送后，把实际发出的条目 ID 上报给雷达，供个性化算法计算曝光分母。
写入独立表 `user_exposures`，**不会污染 `user_push_logs` 或消耗内置个人推送的每小时配额**。

```sh
curl -X POST 'https://your-host/api/bot/exposures' \
  -H 'Authorization: Bearer frbot_xxxxxxxx' \
  -H 'Content-Type: application/json' \
  -d '{"kind":"daily","itemIds":[101,102,103]}'
```

- 鉴权：`Authorization: Bearer <bot token>`；绑定用户的禁用/删除与 `personalSuspended` 维护暂停期同样会拦截（403）；
- `itemIds`（兼容 `item_ids`）：非空正整数数组，单次最多 200 条（超过直接 400；非整数/非正数条目会被过滤，过滤后为空返回 400）；
- 来源字段：`source` 优先、`kind` 兼容（两者同义，传其一即可）；缺省为 `"bot"`，可选值：
  - `"web"` → 网页浏览曝光；
  - `"daily"` / `"bot_daily"` → 日报曝光；
  - `"instant"` / `"bot_instant"` → 即时推送曝光；
  - `"batch"` / `"bot"` → 批量 / 通用 Bot 曝光；
  - 其它值返回 400（`不支持的曝光来源：…`），不会静默回落；
- 响应：`{ "ok": true, "recorded": 2, "skipped": 0, "userId": 1 }`；`recorded` 是真实在库且可见的条数，`skipped` 是被过滤的条数。写入 `user_exposures` 时会快照条目的分类 / 形态 / 获取方式 / 来源，60 天曝光窗口不依赖条目是否仍在库（`itemDays` 调短后口径不变）。

### `GET /api/bot/preferences`（查询偏好画像）

返回当前 Bot 绑定用户的个性化激活状态、近 60 天曝光与互动进度、自动倍率、手动分类微调与来源门控。

公开站未绑定用户的 Bot 凭证调用时返回 200 与固定结构（`reason: "unbound"`，与画像计算的 `ok` / `manual_only` / `cold_start` / `no_activity` / `no_spread` 并列；`PreferenceProfileReason` 类型已包含 `"unbound"`）：

```json
{
  "bound": false,
  "userId": null,
  "active": false,
  "bayesianActive": false,
  "reason": "unbound",
  "exposureCount": 0,
  "minExposures": 20,
  "totalActivity": 0,
  "minActivity": 0.5,
  "bounds": {
    "autoMin": 0.85,
    "autoMax": 1.15,
    "manualMin": 0.7,
    "manualMax": 1.3,
    "combinedMin": 0.65,
    "combinedMax": 1.35
  },
  "categories": [],
  "manualOverrides": {},
  "sourceClusterGates": []
}
```

已绑定用户返回 `{ "bound": true, "userId": <id>, ...画像字段 }`（与网页 `GET /api/me/preferences` 同一结构）。

### `POST /api/bot/feedback`（同步聊天内反馈）

把用户在聊天里对某条目的操作同步回雷达，与网页和 Telegram Bot 共用行为口径：

```json
{ "itemId": 101, "action": "star" }
```

`action` 可选：`star` / `unstar` / `like` / `unlike` / `open` / `hide` / `restore`。

---

## 3. 两种消费模式（都不需要公网 IP）

### 模式 A：轮询拉取（推荐）

最稳的路子。bot 用定时器主动出站请求，站点方零配置：

```sh
curl -sS 'https://your-host/api/bot/items?limit=20&since=2026-12-22T00:00:00Z' \
  -H 'Authorization: Bearer frbot_xxxxxxxx'
```

客户端记住**本轮处理过的最大非空 `published_at`**，下一轮把它作为 `since` 传回去。`published_at` 为 `null` 的条目不计入水位（它们继续靠 `first_seen_at` 命中，客户端按 `id` 去重即可，接口保证 at-least-once）。由于 `first_seen_at` 也参与比较，晚入库但 `published_at` 较旧的条目不会漏。
接口按 id 倒序返回，`next_cursor` + `after` 用于在一次任务里翻完一整批历史。
由于筛选发生在服务端，bot 拿到即可直接渲染，不需要自己再实现一套过滤。

实现要点：
- 失败（网络 / 5xx）按退避重试，别把 `since` 推进到还没成功处理的批次；
- 只有成功处理完一页才推进游标，保证 at-least-once，不会因为中断丢条目；
- 轮换 token 后旧 token 立即失效，要把新 token 写回配置再重启 bot。

### 模式 B：长连接（用轮询模拟，不新增入站端口）

现有 `/api/push/ws` 是**会话 Cookie 鉴权的 App 推送通道**，不能直接用 bot token 连（原因见第 4 节）。
所以「长连接」在 bot 侧用出站长轮询实现：连接保持由 bot 自己控制，防火墙只需放行出站 HTTPS。

伪代码：

```python
cursor = load_state()  # 上次成功处理的最大非空 published_at
while True:
    items = GET /api/bot/items?limit=20&since=cursor   # Authorization: Bearer <bot token>
    for it in items:
        handle(it)
        if it['published_at']:
            cursor = max(cursor, it['published_at'])
    save_state(cursor)
    sleep(60)          # 或按站点采集周期调整
```

这和真正的 WebSocket 在「无公网 IP」场景下效果等价：都是 bot 主动出站，没有任何入站监听。
差别只在延迟（一轮轮询周期）而不是可达性。

---

## 4. 关于复用 `/api/push/ws` 加 bot token 鉴权（评估结论：不做）

评估过给现有 `/api/push/ws` 增加 bot token 鉴权，**本次不改**，维持现状。理由：

1. **身份与会话模型不同**：那条 WS 是 `resolveIdentity()` + `radar_session` Cookie，连接表按会话与 `userId` 建，
   投递去重 (`broadcastPersonalPush` / `recent`) 与个人投递记录 (`user_push_deliveries`) 全是 App 推送语义；
   而 bot token 走独立的 `/api/bot/*` 契约（可按需绑定 `userId` 用于个性化与曝光/反馈，并非登录会话），强行塞进 App WS 会混杂两套连接与去重语义。
2. **握手通道不匹配**：WebSocket 升级请求里浏览器/通用客户端带不了 `Authorization` 头，
   只能退化成 query string 传 token —— URL 会进访问日志、代理日志与浏览器历史，等于把长期凭证散播出去。
3. **鉴权闸门风险**：该路由刻意绕开了 `/api/*` 的通用管理闸门，自己判登录墙与 `personalSuspended`。
   再加一种鉴权分支，很容易在改其一漏其一时让匿名连接绕过检查，代价远大于收益。
4. **收益有限**：bot 没有公网 IP，本来也只能出站；出站轮询已经满足「准实时」需求，
   再开一条长连接并没有解决新的可达性问题。

**现状**：`/api/push/ws` 仍然只认登录会话 Cookie，与 bot token 无关；给 bot 用的是一组独立的 `/api/bot/*` HTTP 端点（`GET /api/bot/items`、`POST /api/bot/exposures`、`GET /api/bot/preferences`、`POST /api/bot/feedback`）。
若以后确实需要推送式 bot 通道，建议新开一条独立的 WS 路径（如 `/api/bot/ws`）并单独设计消息帧，
而不是在现有 App 通道上叠鉴权分支。
