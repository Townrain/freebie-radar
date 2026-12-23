# Webhook 渠道模板与个人 Bot 接入提示词

个人推送的 Webhook 通道支持「渠道类型 + Payload 模板」：选好接收端类型后，表单自动预填一份可直接使用的 JSON 模板，站点按这份模板发 `POST`，接收端不必再自己写转换层。模板可改，留空时按渠道类型使用预置模板；老配置（没有类型和模板）仍发原来的 `{source, text, sentAt}`。

个人 Bot（无公网 IP 的 QQ / Discord / Telegram / muse / grokbot / Claude Code 等）的 token 签发与 `/api/bot/items` 端点契约见 [个人 Bot 接入契约](#_2-给个人-bot-的接入提示词-可直接复制)，文末第 4 节给出可直接复制给 Bot 的完整提示词。

---

## 1. 渠道类型与预置模板

在「个人推送 → Webhook 凭据」里选择渠道类型，地址、校验密钥与模板一起保存。

| 渠道类型 | 适用接收端 | 预置 Payload 模板 | 地址填写提示 |
| --- | --- | --- | --- |
| 通用 JSON | 自建转发 / OneBot 桥 / 自定义服务 | `{"source":"{{source}}","text":"{{text}}","sentAt":"{{sentAt}}"}` | 任意最终 HTTP(S) 地址 |
| 飞书 | 飞书自定义机器人 | `{"msg_type":"text","content":{"text":"{{text}}"}}` | 飞书机器人的 Webhook URL |
| 钉钉 | 钉钉自定义机器人 | `{"msgtype":"text","text":{"content":"{{text}}"}}` | 钉钉机器人的 Webhook URL |
| Slack | Slack Incoming Webhook | `{"text":"{{text}}"}` | `https://hooks.slack.com/services/...` |
| Bark | Bark App | `{"title":"{{source}}","body":"{{text}}"}` | `https://api.day.app/<设备密钥>` |
| Discord | Discord Webhook | `{"content":"{{text}}","username":"{{source}}"}` | Discord 频道 Webhook URL |
| Server酱 | Server酱³（JSON 推送接口） | `{"title":"{{source}}","desp":"{{text}}"}` | `https://<uid>.push.ft07.com/send/<sendkey>.send` |
| WxPusher | WxPusher 应用消息 | `{"appToken":"{{secret}}","content":"{{text}}","summary":"{{source}}","contentType":1,"topicIds":[],"uids":[]}` | `https://wxpusher.zjiecode.com/api/send/message` |

WxPusher 需要把 `appToken` 填进「校验密钥」字段（模板中的 `{{secret}}` 会替换成它；该字段仍会照常发送 `X-Radar-Secret` 请求头），并在模板里补上 `topicIds` 或 `uids` 再保存。Server酱 Turbo 版用的是表单编码，不在 JSON 通道内；要用 Server酱³ 的 JSON 接口。

### 模板占位符与校验

- `{{text}}`：本次推送的正文；
- `{{source}}`：固定 `freebie-radar`；
- `{{sentAt}}`：ISO 时间戳；
- `{{secret}}`：保存的「校验密钥」，供 WxPusher 这类把凭据放在 body 里的接收端使用。

模板必须是合法 JSON 且根节点为对象，最多 4000 字；占位符只替换字符串值，最终统一由 `JSON.stringify` 转义，正文里的引号、反斜杠和换行不会破坏报文。保存时会校验模板合法性；投递失败会记进个人推送的最近一次失败原因。

**安全边界不变**：`validateWebhookUrl` / `resolveWebhookTarget` 的 SSRF 防护完全保留——只放行 HTTP(S) 且无用户名/密码/片段的地址，公开站拒绝本机、内网、保留地址与云端元数据地址（即使 `WEBHOOK_ALLOW_PRIVATE` 打开，元数据地址仍永久封锁），DNS 解析结果固定到 socket 且绝不跟随重定向；`X-Radar-Secret` 不会转发到重定向目标。模板化只改投递的 JSON 格式，不改变这些边界。

---

## 2. 给个人 Bot 的接入提示词（可直接复制）

把下面整段发给你的个人 Bot（muse / grokbot / Claude Code 等），把 `{BASE_URL}` 换成站点地址即可；凭据从密钥管理读取，不要写进提示词或代码库。

```text
你是我的个人福利雷达接入代理。请按下面步骤把「资源雷达」接进我的工作流：不要改站点代码，不要猜接口，只用这里给出的契约。

1. 拿 token（只需管理员操作一次）
   POST {BASE_URL}/api/admin/bot-tokens
   Header: Authorization: Bearer <ADMIN_TOKEN>
   Header: Content-Type: application/json
   Body: {"name":"我的个人 Bot"}
   响应中的 token 明文（形如 frbot_...）只出现这一次，请立刻存进我的密钥管理，不要回显到聊天、日志或代码库；数据库只存 sha256 摘要。
   管理动作：GET /api/admin/bot-tokens 列出（只回掩码）、POST /api/admin/bot-tokens/:id/revoke 撤销、POST /api/admin/bot-tokens/:id/rotate 轮换（旧 token 立即失效）。

2. 连端点（出站轮询，我不需要公网 IP）
   GET {BASE_URL}/api/bot/items?limit=20&since=<上次成功处理的 published_at>
   Header: Authorization: Bearer <BOT_TOKEN>
   参数：limit 1–100（默认 20）；since 为 ISO 时间，增量拉取用；after 仅 sort=id 可用（id 倒序游标）；sort=score 时改用 offset 翻页（返回 next_offset）。
   个性化：加 personal=1 额外返回 personal_score / personal_multiplier（不改原始 score）与顶层 personal_active；日报选条用 sort=score&personal=1。
   响应：{"items":[...],"next_cursor":118,"has_more":true}；默认每条 12 个字段（personal=1 为 14 个），站点已用与推送引擎相同的规则完成屏蔽词、标题去重、AI 验真、价格/形态/分类筛选，拿到即可直接渲染，不要另起一套过滤。

3. 消费、游标与曝光回传
   - 按 title / url / codes / ai_reason 渲染成我常用的渠道消息，兑换码和截止时间优先展示；
   - 发完日报或即时推送后，调 POST {BASE_URL}/api/bot/exposures 上报 {"kind":"daily","itemIds":[...]}（写独立曝光表，不要改库或写 user_push_logs）；
   - 查询当前偏好画像调 GET {BASE_URL}/api/bot/preferences；同步聊天内收藏/点赞/不想看调 POST {BASE_URL}/api/bot/feedback；
   - 只有整页成功处理完才把 since 推进到本轮最大的 published_at（at-least-once，不因中断丢条目）；
   - 网络异常或 5xx 退避重试，绝不提前推进游标；
   - 轮换 token 后旧 token 立即失效，把新 token 写回配置再重启任务。
   - 我没有公网 IP 时不要开入站监听，用出站长轮询即可；/api/push/ws 只认登录会话 Cookie，不能用 bot token 连。

4. 可选：如果我给了站点公网 Webhook 地址
   在「个人推送 → Webhook」里选渠道类型（飞书 / 钉钉 / Slack / Bark / Discord / Server酱 / WxPusher / 通用 JSON），站点会预填对应 payload 模板并直接 POST 该格式，我不用自己写转换；模板可改，留空按类型回落预置模板。校验密钥会以 X-Radar-Secret 头发送；WxPusher 的 appToken 填到校验密钥字段，并在模板里用 {{secret}} 引用、补上 topicIds 或 uids。
   通用 JSON 仍发 {"source":"freebie-radar","text":"...","sentAt":"<ISO>"}，兼容旧接收端。公开站禁止本机/内网/元数据地址与重定向，请填最终 HTTPS 地址。

现在请先帮我生成拿 token 和首次拉取的命令，再按我指定的渠道写好消费脚本。
```

---

## 3. 关于 `llms.txt` / `/api/bot/manifest`

本次**跳过**：接入契约已在本页与 [个人 Bot 接入契约](#_2-给个人-bot-的接入提示词-可直接复制) 完整给出，端点与字段表稳定且可直接粘给 Bot；新增机器发现文件要额外维护一份与代码同步的清单，当前收益不足以抵消漂移成本。若后续 Bot 生态需要自动发现，可在 `/api/bot/manifest` 直接由服务端现有配置生成，而不用手写静态文件。
