import { useState } from "react";
import { Bell, Eye, Plus, ShieldBan, Sparkles, Trash2 } from "lucide-react";
import type { BlockPreset, BlockRule, Item, Source, Subscription } from "../types.ts";
import { PageHeading } from "./PageHeading.tsx";
import { t } from "../lib/i18n.ts";

export function RulesPanel({
  subscriptions,
  rules,
  presets,
  totalBlocked,
  sources,
  blockedPreview,
  onAddSub,
  onRemoveSub,
  onJumpToSubscribed,
  onAddRule,
  onImportPresets,
  onToggleRule,
  onDeleteRule,
  onLoadBlockedPreview,
  sourceName,
  allowRegex = true,
}: {
  subscriptions: Subscription[];
  rules: BlockRule[];
  presets: BlockPreset[];
  totalBlocked: number;
  sources: Source[];
  blockedPreview: Item[] | null;
  onAddSub: (kw: string) => Promise<void>;
  onRemoveSub: (id: number) => Promise<void>;
  onJumpToSubscribed: (kw: string) => void;
  onAddRule: (pattern: string, mode: "keyword" | "regex", scope: string) => Promise<void>;
  onImportPresets: () => Promise<void>;
  onToggleRule: (id: number, enabled: boolean) => Promise<void>;
  onDeleteRule: (id: number) => Promise<void>;
  onLoadBlockedPreview: () => void;
  sourceName: (id: string) => string;
  allowRegex?: boolean;
}) {
  const [kw, setKw] = useState("");
  const [pattern, setPattern] = useState("");
  const [mode, setMode] = useState<"keyword" | "regex">("keyword");
  const [scope, setScope] = useState("all");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const [selectedIds, setSelectedIds] = useState<number[]>([]);
  const [confirmBatchDelete, setConfirmBatchDelete] = useState(false);
  const regexError = (() => {
    if (!allowRegex || mode !== "regex" || !pattern.trim()) return "";
    try {
      new RegExp(pattern.trim());
      return "";
    } catch (e) {
      return e instanceof Error ? e.message : t("正则表达式语法错误");
    }
  })();
  const validSelected = selectedIds.filter((id) => rules.some((r) => r.id === id));
  const toggleSelect = (id: number) => {
    setConfirmBatchDelete(false);
    setSelectedIds((cur) => (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]));
  };
  const runSingle = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await fn();
    } catch (e) {
      setError(e instanceof Error ? e.message : t("批量操作失败，请重试"));
    } finally {
      setBusy(false);
    }
  };
  const runBatch = async (fn: (id: number) => Promise<void>) => {
    if (busy || !validSelected.length) return;
    setBusy(true);
    setError("");
    setConfirmBatchDelete(false);
    const remaining = [...validSelected];
    try {
      for (const id of validSelected) {
        await fn(id);
        const idx = remaining.indexOf(id);
        if (idx >= 0) remaining.splice(idx, 1);
      }
      setSelectedIds([]);
    } catch (e) {
      setSelectedIds(remaining);
      setError(e instanceof Error ? e.message : t("批量操作失败，请重试"));
    } finally {
      setBusy(false);
    }
  };
  const addKeyword = async () => {
    if (busy || !kw.trim()) return;
    setBusy(true); setError("");
    try { await onAddSub(kw.trim()); setKw(""); }
    catch (e) { setError(e instanceof Error ? e.message : t("添加失败，请重试")); }
    finally { setBusy(false); }
  };

  return (
    <div>
      <PageHeading title={t("关注与屏蔽")} description={t("关注词标出想看的内容，屏蔽词过滤不想看的内容。两者分别设置，不会相互覆盖。")} />
    <div className="settings-layout grid items-start gap-5 lg:grid-cols-12">
      {/* 左栏：关键词订阅 */}
      <section className="panel space-y-4 p-5 lg:col-span-5">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
            <Bell size={16} className="text-accent" /> {allowRegex ? t("全站关注关键词") : t("我的关注关键词")}
          </div>
          <span className="rounded-md bg-ink-100 px-2 py-0.5 font-mono text-[11px] font-medium text-ink-700">
            {t("{n} 个", { n: subscriptions.length })}
          </span>
        </div>

        <p className="text-[13px] leading-relaxed text-ink-500">
          {t("标题或摘要命中关注词时，列表自动亮起提醒，且可在推送页开启「订阅命中优先直推」。")}
        </p>

        <div className="flex gap-2">
          <input
            value={kw}
            onChange={(e) => setKw(e.target.value)}
            onKeyDown={(e) => { if (e.key === "Enter" && !e.nativeEvent.isComposing && e.keyCode !== 229) void addKeyword(); }}
            placeholder={t("例如：epic / Claude / 域名…")}
            className="min-w-0 flex-1 rounded-lg border border-ink-200 bg-surface px-3 py-2 text-[13px] text-ink-950 outline-none focus:border-brand"
          />
          <button
            type="button"
            disabled={busy || !kw.trim()}
            onClick={() => void addKeyword()}
            className="inline-flex items-center gap-1 rounded-lg bg-solid px-3.5 py-2 text-[13px] font-medium text-on-solid transition-colors hover:bg-solid-hover disabled:bg-ink-200 disabled:text-ink-500 disabled:hover:bg-ink-200"
          >
            <Plus size={14} /> {t("添加")}
          </button>
        </div>

        <div className="divide-y divide-ink-100 rounded-lg border border-ink-200 bg-surface">
          {subscriptions.map((s) => (
            <div key={s.id} className="flex items-center justify-between px-3.5 py-2.5 text-[13px]">
              <button
                type="button"
                onClick={() => onJumpToSubscribed(s.keyword)}
                className="font-medium text-ink-900 hover:text-accent"
                title={t("点击去资源流搜索")}
              >
                {s.keyword}
              </button>
              <button
                type="button"
                onClick={() => onRemoveSub(s.id)}
                className="rounded-lg p-1 text-ink-400 hover:bg-alert-subtle hover:text-alert"
                title={t("删除关注词")}
              >
                <Trash2 size={14} />
              </button>
            </div>
          ))}
          {!subscriptions.length && (
            <div className="p-6 text-center text-[12px] text-ink-500">
              {t("还没有关注词，加个「epic」或「会员」试试")}
            </div>
          )}
        </div>
      </section>

      {/* 右栏：屏蔽词防火墙 */}
      <section className="panel space-y-4 p-5 lg:col-span-7">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2 text-[14px] font-semibold text-ink-950">
            <ShieldBan size={16} className="text-alert" /> {t("屏蔽词防火墙")}
          </div>
          <div className="flex items-center gap-2">
            <span className={"rounded-md px-2.5 py-1 font-mono text-[12px] font-medium " + (totalBlocked > 0 ? "bg-alert-subtle text-alert" : "bg-ink-100 text-ink-500")}>
              {t("当前拦截 {n} 条", { n: totalBlocked })}
            </span>
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setBusy(true);
                try {
                  await onImportPresets();
                } finally {
                  setBusy(false);
                }
              }}
              className="inline-flex items-center gap-1 rounded-lg border border-brand-border bg-brand-subtle px-3 py-1.5 text-[12px] font-medium text-accent hover:bg-ink-200/70 disabled:opacity-50"
              title={t("包含：{v}", { v: presets.map((p) => p.pattern).join("、") })}
            >
              <Sparkles size={12} /> {t("导入常见噪音屏蔽词（{n} 条）", { n: presets.length })}
            </button>
          </div>
        </div>

        <p className="text-[13px] leading-relaxed text-ink-500">
          {t("命中的条目在资源流隐藏，且")}<strong className="font-medium text-ink-800">{t("不进每日精选和 Telegram 推送")}</strong>{t("；原数据留在库里，删掉规则后立刻恢复。")}
        </p>

        <div className="grid gap-2 sm:grid-cols-12">
          <input
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            placeholder={mode === "regex" ? t("正则表达式，如 ^(请问|求推荐)") : t("屏蔽词，如 汽车 / 测评 / 避坑")}
            className="rounded-lg border border-ink-200 bg-surface px-3 py-2 text-[13px] text-ink-950 outline-none focus:border-brand sm:col-span-5"
          />
          <select
            value={mode}
            onChange={(e) => setMode(e.target.value as "keyword" | "regex")}
            className="rounded-lg border border-ink-200 bg-surface px-2.5 py-2 text-[12px] text-ink-800 outline-none focus:border-brand sm:col-span-2"
          >
            <option value="keyword">{t("关键词")}</option>
            {allowRegex && <option value="regex">{t("安全正则")}</option>}
          </select>
          <select
            value={scope}
            onChange={(e) => setScope(e.target.value)}
            className="rounded-lg border border-ink-200 bg-surface px-2.5 py-2 text-[12px] text-ink-800 outline-none focus:border-brand sm:col-span-3"
          >
            <option value="all">{t("全部来源")}</option>
            {sources.map((s) => (
              <option key={s.id} value={s.id}>
                {t("仅 {name}", { name: s.name })}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={!pattern.trim() || Boolean(regexError) || busy}
            onClick={async () => {
              if (!pattern.trim() || regexError) return;
              setBusy(true);
              setError("");
              try {
                await onAddRule(pattern.trim(), allowRegex ? mode : "keyword", scope);
                setPattern("");
              } catch (e) {
                setError(e instanceof Error ? e.message : t("添加失败，请重试"));
              } finally {
                setBusy(false);
              }
            }}
            className="rounded-lg bg-solid px-3 py-2 text-[12px] font-medium text-on-solid transition-colors hover:bg-solid-hover disabled:bg-ink-200 disabled:text-ink-500 disabled:hover:bg-ink-200 sm:col-span-2"
          >
            {t("添加屏蔽")}
          </button>
        </div>
        {regexError && <p role="alert" className="text-[12px] font-mono text-alert">{t("正则预检失败：")}{regexError}</p>}
        {!allowRegex && <p className="text-[12px] text-ink-500">{t("个人规则仅支持关键词，最多 100 条；只影响你自己的内容与推送。")}</p>}
        {error && <p role="alert" className="text-[12px] text-alert">{error}</p>}

        {validSelected.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-brand-border bg-brand-subtle px-3 py-2 text-[12px]">
            <span className="font-medium text-accent">{t("已选 {n} 条规则", { n: validSelected.length })}</span>
            <div className="flex flex-wrap items-center gap-1.5">
              <button type="button" disabled={busy} onClick={() => void runBatch((id) => onToggleRule(id, true))} className="rounded-md border border-deal-border bg-deal-subtle px-2.5 py-1 text-[11px] font-medium text-deal-strong disabled:opacity-50">{t("批量启用")}</button>
              <button type="button" disabled={busy} onClick={() => void runBatch((id) => onToggleRule(id, false))} className="rounded-md border border-ink-200 bg-surface px-2.5 py-1 text-[11px] font-medium text-ink-700 disabled:opacity-50">{t("批量停用")}</button>
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  if (!confirmBatchDelete) {
                    setConfirmBatchDelete(true);
                    return;
                  }
                  void runBatch((id) => onDeleteRule(id));
                }}
                className={
                  "rounded-md border px-2.5 py-1 text-[11px] font-medium disabled:opacity-50 " +
                  (confirmBatchDelete
                    ? "border-alert-solid bg-alert-solid text-on-solid"
                    : "border-alert-border bg-alert-subtle text-alert-strong")
                }
              >
                {confirmBatchDelete ? t("确认删除 {n} 条？", { n: validSelected.length }) : t("批量删除")}
              </button>
              <button type="button" disabled={busy} onClick={() => { setConfirmBatchDelete(false); setSelectedIds([]); }} className="rounded-md px-2 py-1 text-[11px] text-ink-500 hover:text-ink-900">{t("取消")}</button>
            </div>
          </div>
        )}

        <div className="max-h-[420px] divide-y divide-ink-100 overflow-auto rounded-lg border border-ink-200 bg-surface">
          {rules.map((r) => (
            <div
              key={r.id}
              className={
                "flex items-center justify-between gap-2 px-3.5 py-2.5 text-[12px] " +
                (validSelected.includes(r.id) ? "bg-brand-subtle/40 " : "") +
                (r.enabled ? "" : "bg-surface-hover opacity-60")
              }
            >
              <div className="flex min-w-0 flex-1 items-center gap-2">
                <input
                  type="checkbox"
                  checked={validSelected.includes(r.id)}
                  onChange={() => toggleSelect(r.id)}
                  aria-label={t("选择规则：{name}", { name: r.pattern })}
                  className="size-3.5 shrink-0 accent-[var(--color-accent)]"
                />
                <span className="truncate font-mono font-medium text-ink-950">{r.pattern}</span>
                <span className="shrink-0 rounded bg-ink-100 px-1.5 py-0.5 text-[11px] text-ink-600">
                  {r.mode === "regex" ? t("正则") : t("词")}
                </span>
                <span className="shrink-0 truncate rounded bg-ink-100 px-1.5 py-0.5 text-[11px] text-ink-600">
                  {r.scope === "all" ? t("全部来源") : sourceName(r.scope)}
                </span>
              </div>

              <div className="flex shrink-0 items-center gap-2">
                <span className="font-mono text-[11px] tabular-nums text-ink-500">{t("拦截 {n}", { n: r.hits })}</span>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runSingle(() => onToggleRule(r.id, !r.enabled))}
                  className={
                    "rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors disabled:opacity-50 " +
                    (r.enabled ? "bg-deal-subtle text-deal" : "bg-ink-100 text-ink-500")
                  }
                >
                  {r.enabled ? t("启用中") : t("已停用")}
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void runSingle(() => onDeleteRule(r.id))}
                  className="rounded-lg p-1 text-ink-400 hover:bg-alert-subtle hover:text-alert disabled:opacity-50"
                  title={t("删除规则")}
                >
                  <Trash2 size={14} />
                </button>
              </div>
            </div>
          ))}
          {!rules.length && (
            <div className="p-6 text-center text-[12px] text-ink-500">
              {t("还没有屏蔽词，可手动添加或点右上角导入常见噪音屏蔽词")}
            </div>
          )}
        </div>

        <div className="border-t border-ink-100 pt-3">
          <div className="flex items-center justify-between">
            <span className="text-[12px] text-ink-500">{t("担心误伤好资源？随时核对最近被拦截的内容：")}</span>
            <button
              type="button"
              onClick={onLoadBlockedPreview}
              className="inline-flex items-center gap-1 rounded-lg border border-ink-200 bg-surface px-2.5 py-1 text-[12px] font-medium text-ink-700 hover:bg-ink-100"
            >
              <Eye size={12} /> {t("抽查被屏蔽的条目")}
            </button>
          </div>
          {blockedPreview && (
            <div className="mt-2.5 max-h-[220px] space-y-1.5 overflow-auto rounded-lg border border-ink-200 bg-surface-hover p-3">
              {blockedPreview.filter((it) => it.blockedBy).length === 0 ? (
                <div className="py-2 text-center text-[12px] text-ink-500">{t("前 80 条里没有命中屏蔽规则的条目")}</div>
              ) : (
                blockedPreview
                  .filter((it) => it.blockedBy)
                  .slice(0, 20)
                  .map((it) => (
                    <div key={it.id} className="flex items-center justify-between gap-2 text-[12px]">
                      <a href={it.url} target="_blank" rel="noreferrer noopener" className="truncate text-ink-700 hover:text-accent">
                        {it.title}
                      </a>
                      <span className="shrink-0 rounded bg-alert-subtle px-1.5 py-0.5 font-mono text-[11px] text-alert">
                        {it.blockedBy}
                      </span>
                    </div>
                  ))
              )}
            </div>
          )}
        </div>
      </section>
    </div>
    </div>
  );
}
