import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bot,
  Check,
  Code,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  RotateCw,
  Trash2,
  Wand2,
} from "lucide-react";
import { t } from "../lib/i18n.ts";
import { botExposuresUrl, botFeedbackUrl, botFeedUrl, botPreferencesUrl, botWsUrl, buildBotAccessPrompt } from "../lib/botAccess.ts";
import {
  WEBHOOK_CHANNEL_TYPES,
  isWebhookChannelType,
  type WebhookChannelType,
} from "../../../shared/webhook-templates.ts";
import { PageHeading } from "./PageHeading.tsx";

type BotTokenView = {
  id: number;
  name: string;
  tokenMask: string;
  userId?: number | null;
  createdAt: string;
  revokedAt: string | null;
  revoked: boolean;
  lastUsedAt: string | null;
};

function Toast2({ msg }: { msg: string | null }) {
  if (!msg) return null;
  return (
    <div role="status" aria-live="polite" className="toast-enter fixed bottom-6 left-1/2 z-[60] -translate-x-1/2 rounded-lg border border-ink-700 bg-solid px-3.5 py-2 text-[12px] font-medium text-on-solid">
      {msg}
    </div>
  );
}

function AddressRow({ label, value, onCopy }: { label: string; value: string; onCopy: () => void }) {
  return (
    <div className="flex flex-wrap items-center gap-2 rounded-lg bg-canvas px-3 py-2">
      <span className="w-[92px] shrink-0 text-[12px] font-medium text-ink-700">{label}</span>
      <code className="min-w-0 flex-1 break-all font-mono text-[12px] text-ink-900">{value}</code>
      <button type="button" onClick={onCopy} className="inline-flex shrink-0 items-center gap-1 rounded border border-ink-200 bg-surface px-2 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100">
        <Copy size={12} /> {t("复制")}
      </button>
    </div>
  );
}

/** 极简 Bot 接入配置页：生成/复制 token、绑定用户、选渠道、复制提示词、显示端点地址。 */
export function BotAccessPanel({ isPublicSite = false }: { isPublicSite?: boolean }) {
  const [tokens, setTokens] = useState<BotTokenView[]>([]);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [name, setName] = useState(t("我的个人 Bot"));
  const [userIdInput, setUserIdInput] = useState("");
  const [channel, setChannel] = useState<WebhookChannelType>("generic");
  const [fresh, setFresh] = useState<{ token: string; action: "create" | "rotate" } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const alive = useRef(true);

  const origin = typeof window === "undefined" ? "https://example.com" : window.location.origin;
  const feed = useMemo(() => botFeedUrl(origin), [origin]);
  const exposures = useMemo(() => botExposuresUrl(origin), [origin]);
  const preferences = useMemo(() => botPreferencesUrl(origin), [origin]);
  const feedback = useMemo(() => botFeedbackUrl(origin), [origin]);
  const ws = useMemo(() => botWsUrl(origin), [origin]);
  const prompt = useMemo(() => buildBotAccessPrompt(origin, channel), [origin, channel]);

  const notify = useCallback((msg: string) => {
    if (!alive.current) return;
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast(msg);
    toastTimer.current = setTimeout(() => setToast(null), 3500);
  }, []);

  const load = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/bot-tokens");
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
        setError(typeof body?.error === "string" ? body.error : t("无法读取 Bot 凭证，请确认已登录管理区"));
        return;
      }
      const data = (await res.json()) as { tokens?: BotTokenView[] };
      if (alive.current) {
        setTokens(data.tokens ?? []);
        setError(null);
      }
    } catch {
      if (alive.current) setError(t("无法连接服务端"));
    } finally {
      if (alive.current) setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void load();
    return () => { alive.current = false; if (toastTimer.current) clearTimeout(toastTimer.current); };
  }, [load]);

  const copy = useCallback(async (text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      notify(t("已复制"));
    } catch {
      notify(t("复制失败，请手动选中复制"));
    }
  }, [notify]);

  const create = useCallback(async () => {
    const trimmedUid = userIdInput.trim();
    let parsedUserId: number | null = null;
    if (trimmedUid) {
      const n = /^\d+$/.test(trimmedUid) ? Number(trimmedUid) : NaN;
      if (!Number.isSafeInteger(n) || n <= 0) {
        notify(t("用户 ID 必须是正整数（自建单人留空即可）"));
        return;
      }
      parsedUserId = n;
    }
    setBusy("create");
    try {
      const res = await fetch("/api/admin/bot-tokens", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: name.trim() || t("我的个人 Bot"),
          ...(parsedUserId !== null ? { userId: parsedUserId } : {}),
        }),
      });
      const data = (await res.json().catch(() => null)) as { token?: string; error?: string } | null;
      if (!res.ok || typeof data?.token !== "string") {
        notify(data?.error ?? t("生成失败"));
        return;
      }
      setFresh({ token: data.token, action: "create" });
      notify(t("Bot token 已生成，请立刻复制并保存；明文只显示这一次"));
      void load();
    } catch {
      notify(t("网络异常，生成失败，请重试"));
    } finally {
      setBusy(null);
    }
  }, [load, name, notify, userIdInput]);

  const rotate = useCallback(async (id: number) => {
    setBusy(`rotate-${id}`);
    try {
      const res = await fetch(`/api/admin/bot-tokens/${id}/rotate`, { method: "POST" });
      const data = (await res.json().catch(() => null)) as { token?: string; error?: string } | null;
      if (!res.ok || typeof data?.token !== "string") {
        notify(data?.error ?? t("轮换失败"));
        return;
      }
      setFresh({ token: data.token, action: "rotate" });
      notify(t("Bot token 已轮换，请立刻复制并保存；旧 token 立即失效"));
      void load();
    } catch {
      notify(t("网络异常，轮换失败，请重试"));
    } finally {
      setBusy(null);
    }
  }, [load, notify]);

  const rebindUser = useCallback(async (item: BotTokenView) => {
    const initial = item.userId != null ? String(item.userId) : "";
    const raw = window.prompt(
      isPublicSite
        ? t("输入要绑定的用户 ID（留空解绑，解绑后无法启用个性化与曝光回传）")
        : t("输入要绑定的用户 ID（留空解绑，自建单人站留空自动走站长画像）"),
      initial,
    );
    if (raw === null) return;
    const trimmed = raw.trim();
    let userId: number | null = null;
    if (trimmed) {
      const n = /^\d+$/.test(trimmed) ? Number(trimmed) : NaN;
      if (!Number.isSafeInteger(n) || n <= 0) {
        notify(t("用户 ID 必须是正整数（自建单人留空即可）"));
        return;
      }
      userId = n;
    }
    setBusy(`bind-${item.id}`);
    try {
      const res = await fetch(`/api/admin/bot-tokens/${item.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ userId }),
      });
      const data = (await res.json().catch(() => null)) as { error?: string } | null;
      if (!res.ok) {
        notify(data?.error ?? t("改绑失败"));
        return;
      }
      notify(userId !== null ? t("已绑定到用户 #{id}", { id: userId }) : t("已解除用户绑定"));
      void load();
    } catch {
      notify(t("网络异常，改绑失败，请重试"));
    } finally {
      setBusy(null);
    }
  }, [isPublicSite, load, notify]);

  const revoke = useCallback(async (id: number) => {
    if (!window.confirm(t("撤销后旧 token 立即失效，继续吗？"))) return;
    setBusy(`revoke-${id}`);
    try {
      const res = await fetch(`/api/admin/bot-tokens/${id}/revoke`, { method: "POST" });
      if (!res.ok) {
        const data = (await res.json().catch(() => null)) as { error?: string } | null;
        notify(data?.error ?? t("撤销失败"));
        return;
      }
      notify(t("已撤销"));
      setFresh(null);
      void load();
    } catch {
      notify(t("网络异常，撤销失败，请重试"));
    } finally {
      setBusy(null);
    }
  }, [load, notify]);

  return (
    <fieldset disabled={busy !== null} className="min-w-0 space-y-4">
      <Toast2 msg={toast} />
      <PageHeading
        eyebrow={t("个人 Bot 接入")}
        title={t("接入配置")}
        description={t("生成 bot token、选好渠道、复制接入提示词，把资源雷达接进你的 Bot。管理操作沿用管理区凭据。")}
      />

      <section className="panel space-y-4 p-5">
        <div className="settings-section-title">
          <KeyRound size={14} className="text-accent" /> {t("Bot Token")}
        </div>
        <p className="text-[12px] leading-relaxed text-ink-500">
          {t("token 明文只在生成或轮换时显示一次；数据库只存 sha256 摘要。")}
        </p>
        <div className="flex flex-wrap gap-2">
          <input
            value={name}
            onChange={(e) => setName(e.target.value)}
            placeholder={t("我的个人 Bot")}
            className="min-w-[180px] flex-1 rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[12px] text-ink-950 outline-none focus:border-accent"
          />
          <input
            value={userIdInput}
            onChange={(e) => setUserIdInput(e.target.value)}
            placeholder={t("绑定用户 ID（自建留空）")}
            inputMode="numeric"
            className="w-[175px] rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[12px] text-ink-950 outline-none focus:border-accent"
            title={t("公开站需要填对应登录用户 ID 以启用个性化与曝光回传；自建单人站留空自动走站长画像")}
          />
          <button
            type="button"
            onClick={() => void create()}
            className="inline-flex items-center gap-1.5 rounded-lg bg-solid px-3 py-1.5 text-[12px] font-medium text-on-solid hover:bg-solid-hover disabled:opacity-60"
          >
            {busy === "create" ? <Loader2 size={12} className="animate-spin" /> : <KeyRound size={12} />} {t("生成 Token")}
          </button>
        </div>

        {fresh && (
          <div className="rounded-lg border border-deal-border bg-deal-subtle p-3 text-[12px]">
            <div className="mb-1.5 font-medium text-ink-900">
              {fresh.action === "create" ? t("新的 token（只显示一次）") : t("新 token（只显示一次）")}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <code className="min-w-0 flex-1 break-all font-mono text-[12px] text-ink-950">{fresh.token}</code>
              <button type="button" onClick={() => void copy(fresh.token)} className="inline-flex shrink-0 items-center gap-1 rounded border border-ink-200 bg-surface px-2 py-1 font-medium text-ink-700 hover:bg-ink-100">
                <Copy size={12} /> {t("复制")}
              </button>
            </div>
          </div>
        )}

        {error && <div role="alert" className="rounded-lg border border-alert-border bg-alert-subtle p-3 text-[12px] text-alert">{error}</div>}

        {loading ? (
          <div className="text-[12px] text-ink-500">{t("加载中…")}</div>
        ) : (
          <div className="divide-y divide-ink-100">
            {tokens.map((item) => (
              <div key={item.id} className="flex flex-wrap items-center gap-2 py-2.5">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2 text-[12px] font-medium text-ink-900">
                    <span>{item.name || t("未命名")}</span>
                    <code className="font-mono text-ink-500">{item.tokenMask}</code>
                    {item.userId != null ? (
                      <span className="rounded bg-brand-subtle px-1.5 py-0.5 font-mono text-[11px] text-accent">
                        {t("用户 #{id}", { id: item.userId })}
                      </span>
                    ) : (
                      <span className="rounded bg-canvas px-1.5 py-0.5 text-[11px] text-ink-500">
                        {isPublicSite ? t("未绑定（不可个性化）") : t("站长默认画像")}
                      </span>
                    )}
                    {item.revoked && <span className="rounded bg-ink-100 px-1.5 py-0.5 text-[11px] text-ink-500">{t("已撤销")}</span>}
                  </div>
                  <div className="mt-0.5 text-[11px] text-ink-500">{item.createdAt.replace("T", " ").slice(0, 19)}</div>
                </div>
                <div className="flex gap-2">
                  <button
                    type="button"
                    onClick={() => void rebindUser(item)}
                    disabled={item.revoked}
                    className="inline-flex items-center gap-1 rounded border border-ink-200 bg-surface px-2 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100 disabled:opacity-40"
                  >
                    {busy === `bind-${item.id}` ? <Loader2 size={12} className="animate-spin" /> : null}
                    {item.userId != null ? t("改绑/解绑") : t("绑定用户")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void rotate(item.id)}
                    disabled={item.revoked}
                    className="inline-flex items-center gap-1 rounded border border-ink-200 bg-surface px-2 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100 disabled:opacity-40"
                  >
                    {busy === `rotate-${item.id}` ? <Loader2 size={12} className="animate-spin" /> : <RotateCw size={12} />} {t("轮换")}
                  </button>
                  <button
                    type="button"
                    onClick={() => void revoke(item.id)}
                    disabled={item.revoked}
                    className="inline-flex items-center gap-1 rounded border border-ink-200 px-2 py-1 text-[12px] font-medium text-alert hover:bg-ink-100 disabled:opacity-40"
                  >
                    {busy === `revoke-${item.id}` ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />} {t("撤销")}
                  </button>
                </div>
              </div>
            ))}
            {tokens.length === 0 && <div className="py-4 text-center text-[12px] text-ink-500">{t("还没有 Bot token，先生成一个。")}</div>}
          </div>
        )}
      </section>

      <section className="panel space-y-3 p-5">
        <div className="settings-section-title">
          <Bot size={14} className="text-accent" /> {t("渠道类型")}
        </div>
        <select
          value={channel}
          onChange={(e) => setChannel(isWebhookChannelType(e.target.value) ? e.target.value : "generic")}
          className="w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 text-[12px] text-ink-950 outline-none focus:border-accent"
        >
          {WEBHOOK_CHANNEL_TYPES.map((preset) => (
            <option key={preset.key} value={preset.key}>{t(preset.label)} · {t(preset.hint)}</option>
          ))}
        </select>
        <p className="text-[12px] leading-relaxed text-ink-500">{t("选择后，接入提示词第 4 步会带上该渠道的预置模板。")}</p>
      </section>

      <section className="panel space-y-3 p-5">
        <div className="settings-section-title">
          <Wand2 size={14} className="text-accent" /> {t("接入提示词")}
        </div>
        <textarea
          readOnly
          rows={14}
          value={prompt}
          aria-label={t("接入提示词")}
          className="w-full rounded-lg border border-ink-200 bg-canvas px-2.5 py-2 font-mono text-[11px] leading-relaxed text-ink-700 outline-none"
        />
        <button type="button" onClick={() => void copy(prompt)} className="inline-flex items-center gap-1.5 rounded-lg bg-solid px-3 py-1.5 text-[12px] font-medium text-on-solid hover:bg-solid-hover">
          <Copy size={12} /> {t("复制接入提示词")}
        </button>
      </section>

      <section className="panel space-y-3 p-5">
        <div className="settings-section-title">
          <Link2 size={14} className="text-accent" /> {t("端点地址")}
        </div>
        <AddressRow label={t("Feed 地址")} value={feed} onCopy={() => void copy(feed)} />
        <AddressRow label={t("曝光上报")} value={exposures} onCopy={() => void copy(exposures)} />
        <AddressRow label={t("偏好查询")} value={preferences} onCopy={() => void copy(preferences)} />
        <AddressRow label={t("反馈同步")} value={feedback} onCopy={() => void copy(feedback)} />
        <AddressRow label={t("WebSocket 地址")} value={ws} onCopy={() => void copy(ws)} />
        <p className="text-[12px] leading-relaxed text-ink-500">{t("/api/push/ws 只认登录会话 Cookie，不能用 bot token 连。")}</p>
        <div className="flex items-center gap-1.5 border-t border-ink-100 pt-3 text-[11px] text-ink-500">
          <Check size={12} className="text-deal" /> {t("拉取接口支持 ?sort=score&personal=1 输出雷达加权分；发送后调曝光接口回传，网页/日报/Bot 共用同一份画像。")}
        </div>
      </section>

      <p className="flex items-center gap-1.5 text-[11px] text-ink-500">
        <Code size={12} /> {t("详情见站点文档《Webhook 渠道模板与个人 Bot 接入》。")}
      </p>
    </fieldset>
  );
}
