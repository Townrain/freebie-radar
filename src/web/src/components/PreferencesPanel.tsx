import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Loader2, RotateCcw, Save, SlidersHorizontal, Sparkles, X } from "lucide-react";
import { CATEGORY_KEYS, CATEGORY_LABEL } from "../../../shared/taxonomy.ts";
import type { PreferenceSnapshot } from "../types.ts";
import { t } from "../lib/i18n.ts";

/**
 * 个性化偏好画像与可选手动分类微调面板：
 * - 展示当前贝叶斯自动画像的激活状态、冷启动进度（近 60 天曝光 / 有效互动）、自动倍率与来源门控；
 * - 提供按分类的可选手动倍率微调（0.70–1.30，默认 1.00 = 纯自动不干预），落库后网页 / 日报 / 个人 Bot 共用。
 */
export function PreferencesPanel({
  endpoint,
  onSaved,
  onClose,
  compact = false,
}: {
  endpoint: string;
  onSaved?: () => void;
  onClose?: () => void;
  compact?: boolean;
}) {
  const [data, setData] = useState<PreferenceSnapshot | null>(null);
  const [draft, setDraft] = useState<Record<string, number>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [confirmResetAuto, setConfirmResetAuto] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [onlyEdited, setOnlyEdited] = useState(false);
  /** 记录本次面板会话中用户拖动过的分类，避免「仅看有波动 / 已微调」模式下拖过 1.00 时行瞬间消失 */
  const [touched, setTouched] = useState<Set<string>>(() => new Set());
  /** 请求序号守卫：防止并发/乱序响应把最新保存结果覆盖回旧值 */
  const reqSeqRef = useRef(0);

  const load = useCallback(async () => {
    const seq = ++reqSeqRef.current;
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(endpoint);
      if (seq !== reqSeqRef.current) return;
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: unknown } | null;
        if (seq !== reqSeqRef.current) return;
        setError(typeof body?.error === "string" ? body.error : t("无法读取偏好画像"));
        return;
      }
      const next = (await res.json()) as PreferenceSnapshot;
      if (seq !== reqSeqRef.current) return;
      setData(next);
      setDraft({ ...next.manualOverrides });
      setTouched(new Set());
    } catch {
      if (seq === reqSeqRef.current) setError(t("无法连接服务端"));
    } finally {
      if (seq === reqSeqRef.current) setLoading(false);
    }
  }, [endpoint]);

  useEffect(() => {
    void load();
  }, [load]);

  const autoMap = useMemo(() => {
    const map = new Map<string, number>();
    for (const item of data?.categories ?? []) {
      map.set(item.category, item.auto);
    }
    return map;
  }, [data]);

  const dirty = useMemo(() => {
    const saved = data?.manualOverrides ?? {};
    const keys = new Set([...Object.keys(saved), ...Object.keys(draft)]);
    for (const key of keys) {
      const a = saved[key] ?? 1;
      const b = draft[key] ?? 1;
      if (Math.abs(a - b) > 1e-4) return true;
    }
    return false;
  }, [data, draft]);

  const manualCount = useMemo(
    () => Object.values(draft).filter((v) => Math.abs(v - 1) > 1e-4).length,
    [draft],
  );

  const setCategoryValue = (cat: string, val: number) => {
    const rounded = Math.round(val * 100) / 100;
    setDraft((prev) => {
      const next = { ...prev };
      if (Math.abs(rounded - 1) <= 1e-4) delete next[cat];
      else next[cat] = rounded;
      return next;
    });
    setTouched((prev) => (prev.has(cat) ? prev : new Set(prev).add(cat)));
    setNotice(null);
  };

  const save = async () => {
    const seq = ++reqSeqRef.current;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(endpoint, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ overrides: draft, replaceAll: true }),
      });
      const body = (await res.json().catch(() => null)) as (PreferenceSnapshot & { error?: string }) | null;
      if (seq !== reqSeqRef.current) return;
      if (!res.ok || !body || typeof body.active !== "boolean") {
        setError(body?.error ?? t("保存失败"));
        return;
      }
      setData(body);
      setDraft({ ...body.manualOverrides });
      setTouched(new Set());
      setNotice(t("偏好微调已保存，列表、日报与个人 Bot 已同步生效"));
      onSaved?.();
    } catch {
      if (seq === reqSeqRef.current) setError(t("网络异常，请重试"));
    } finally {
      if (seq === reqSeqRef.current) setSaving(false);
    }
  };

  const resetAll = async () => {
    const seq = ++reqSeqRef.current;
    setSaving(true);
    setConfirmResetAuto(false);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(endpoint, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resetManual: true }),
      });
      const body = (await res.json().catch(() => null)) as (PreferenceSnapshot & { error?: string }) | null;
      if (seq !== reqSeqRef.current) return;
      if (!res.ok || !body || typeof body.active !== "boolean") {
        setError(body?.error ?? t("重置失败"));
        return;
      }
      setData(body);
      setDraft({});
      setTouched(new Set());
      setNotice(t("已清空手动微调，恢复纯贝叶斯自动计算"));
      onSaved?.();
    } catch {
      if (seq === reqSeqRef.current) setError(t("网络异常，请重试"));
    } finally {
      if (seq === reqSeqRef.current) setSaving(false);
    }
  };

  const resetAuto = async () => {
    if (!confirmResetAuto) {
      setConfirmResetAuto(true);
      setNotice(null);
      return;
    }
    const seq = ++reqSeqRef.current;
    setSaving(true);
    setConfirmResetAuto(false);
    setError(null);
    setNotice(null);
    try {
      const res = await fetch(endpoint, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ resetAuto: true }),
      });
      const body = (await res.json().catch(() => null)) as (PreferenceSnapshot & { error?: string }) | null;
      if (seq !== reqSeqRef.current) return;
      if (!res.ok || !body || typeof body.active !== "boolean") {
        setError(body?.error ?? t("重置失败"));
        return;
      }
      setData(body);
      setNotice(t("已重置自动学习记录，手动微调已保留"));
      window.dispatchEvent(new CustomEvent("radar:exposures-reset"));
      onSaved?.();
    } catch {
      if (seq === reqSeqRef.current) setError(t("网络异常，请重试"));
    } finally {
      if (seq === reqSeqRef.current) setSaving(false);
    }
  };

  // 排序严格锚定「服务端已保存快照」而非拖动中的 draft，避免拖滑块时整行实时跳位
  const orderedCategories = useMemo(() => {
    const saved = data?.manualOverrides ?? {};
    const list = [...CATEGORY_KEYS];
    list.sort((a, b) => {
      const aManual = saved[a] !== undefined ? 1 : 0;
      const bManual = saved[b] !== undefined ? 1 : 0;
      if (aManual !== bManual) return bManual - aManual;
      const aEff = (autoMap.get(a) ?? 1) * (saved[a] ?? 1);
      const bEff = (autoMap.get(b) ?? 1) * (saved[b] ?? 1);
      const aDiff = Math.abs(aEff - 1);
      const bDiff = Math.abs(bEff - 1);
      if (Math.abs(aDiff - bDiff) > 1e-4) return bDiff - aDiff;
      return a.localeCompare(b);
    });
    return onlyEdited
      ? list.filter((cat) => saved[cat] !== undefined || touched.has(cat) || Math.abs((autoMap.get(cat) ?? 1) - 1) >= 0.005)
      : list;
  }, [autoMap, data?.manualOverrides, onlyEdited, touched]);

  const statusBadge = !data
    ? null
    : data.active
      ? data.bayesianActive && Object.keys(data.manualOverrides).length > 0
        ? { text: t("已生效（自动 + 手动微调）"), tone: "bg-deal-subtle text-deal border-deal-border" }
        : !data.bayesianActive && Object.keys(data.manualOverrides).length > 0
          ? { text: t("已生效（仅手动微调）"), tone: "bg-brand-subtle text-accent border-brand-border" }
          : { text: t("已生效（贝叶斯自动）"), tone: "bg-deal-subtle text-deal border-deal-border" }
      : data.reason === "no_spread"
        ? { text: t("暂无明显偏好差异"), tone: "bg-canvas text-ink-600 border-ink-200" }
        : data.reason === "no_activity"
          ? { text: t("等待互动信号"), tone: "bg-canvas text-ink-600 border-ink-200" }
          : { text: t("冷启动中（未激活）"), tone: "bg-canvas text-ink-600 border-ink-200" };

  return (
    <section className={compact ? "space-y-4 p-4 sm:p-5" : "panel space-y-4 p-4 sm:p-5"}>
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="flex flex-wrap items-center gap-2 text-[14px] font-semibold text-ink-950">
            <SlidersHorizontal size={15} className="text-accent" />
            <span>{t("个性化偏好与权重微调")}</span>
            {statusBadge && (
              <span className={"rounded-md border px-2 py-0.5 text-[11px] font-medium " + statusBadge.tone}>
                {statusBadge.text}
              </span>
            )}
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-ink-500">
            {t("原始分保持全局不变；开启「高分 + 个性化排序」后，列表、日报与个人 Bot 统一按「贝叶斯自动 × 手动微调」计算加权分。")}
          </p>
        </div>
        {onClose && (
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-ink-500 hover:bg-ink-100 hover:text-ink-900"
            title={t("关闭")}
            aria-label={t("关闭")}
          >
            <X size={16} />
          </button>
        )}
      </div>

      {error && (
        <div role="alert" className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-alert-border bg-alert-subtle px-3 py-2 text-[12px] text-alert">
          <span>{error}</span>
          {!data && (
            <button
              type="button"
              onClick={() => void load()}
              className="rounded border border-alert-border bg-surface px-2 py-0.5 font-medium text-alert hover:bg-alert-subtle"
            >
              {t("重试")}
            </button>
          )}
        </div>
      )}
      {notice && (
        <div role="status" className="rounded-lg border border-deal-border bg-deal-subtle px-3 py-2 text-[12px] text-deal">
          {notice}
        </div>
      )}

      {loading ? (
        <div className="flex items-center gap-2 py-6 text-[12px] text-ink-500">
          <Loader2 size={14} className="animate-spin" /> {t("正在读取偏好画像…")}
        </div>
      ) : data ? (
        <>
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
            <div className="rounded-lg border border-ink-200 bg-canvas p-2.5">
              <div className="text-[11px] text-ink-500">{t("近 60 天去重曝光")}</div>
              <div className="mt-0.5 font-mono text-[15px] font-semibold tabular-nums text-ink-950">
                {data.exposureCount} <span className="text-[12px] font-normal text-ink-400">/ {data.minExposures}</span>
              </div>
            </div>
            <div className="rounded-lg border border-ink-200 bg-canvas p-2.5">
              <div className="text-[11px] text-ink-500">{t("有效互动权重")}</div>
              <div className="mt-0.5 font-mono text-[15px] font-semibold tabular-nums text-ink-950">
                {data.totalActivity.toFixed(2)} <span className="text-[12px] font-normal text-ink-400">/ {data.minActivity}</span>
              </div>
            </div>
            <div className="col-span-2 rounded-lg border border-ink-200 bg-canvas p-2.5 sm:col-span-1">
              <div className="text-[11px] text-ink-500">{t("手动微调分类")}</div>
              <div className="mt-0.5 font-mono text-[15px] font-semibold tabular-nums text-ink-950">
                {t("{n} 项", { n: Object.keys(data.manualOverrides).length })}
              </div>
            </div>
          </div>

          {!data.bayesianActive && (
            <p className="rounded-lg border border-ink-200 bg-canvas px-3 py-2 text-[12px] leading-relaxed text-ink-600">
              {data.reason === "no_spread" ||
              (data.exposureCount >= data.minExposures && data.totalActivity >= data.minActivity)
                ? t("当前各分类互动分布较均匀，自动倍率保持 1.00；后续有明显偏好差异时会自动拉升/降权，也可在下方手动定调。")
                : t("自动画像会在近 60 天去重曝光满 {exp} 条且有效互动（收藏/点赞/点开/不想看）达到 {act} 后自动生效；现在也可以先在下方手动定调分类权重。", {
                    exp: data.minExposures,
                    act: data.minActivity,
                  })}
            </p>
          )}

          {data.categories.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center gap-1.5 text-[12px] font-medium text-ink-700">
                <Sparkles size={13} className="text-accent" /> {t("当前生效分类倍率")}
              </div>
              <div className="flex flex-wrap gap-1.5">
                {data.categories.map((c) => {
                  const label = t(CATEGORY_LABEL[c.category as keyof typeof CATEGORY_LABEL] ?? c.category);
                  const up = c.effective > 1.005;
                  const down = c.effective < 0.995;
                  return (
                    <span
                      key={c.category}
                      className={
                        "inline-flex items-center gap-1 rounded-md border px-2 py-0.5 font-mono text-[11px] tabular-nums " +
                        (up
                          ? "border-deal-border bg-deal-subtle text-deal"
                          : down
                            ? "border-ink-200 bg-canvas text-ink-600"
                            : "border-ink-200 bg-surface text-ink-700")
                      }
                      title={t("自动 ×{auto} · 手动 {manual} → 合计 ×{eff}", {
                        auto: c.auto.toFixed(2),
                        manual: c.manual === null ? t("未设") : `×${c.manual.toFixed(2)}`,
                        eff: c.effective.toFixed(2),
                      })}
                    >
                      <span className="font-sans font-medium">{label}</span>
                      <span>×{c.effective.toFixed(2)}</span>
                    </span>
                  );
                })}
              </div>
            </div>
          )}

          {data.sourceClusterGates.length > 0 && (
            <div className="space-y-1.5">
              <div className="text-[12px] font-medium text-ink-700">{t("来源降权门控（自动 · 命中对应来源时额外叠乘）")}</div>
              <div className="flex flex-wrap gap-1.5">
                {data.sourceClusterGates.slice(0, 8).map((g) => (
                  <span
                    key={`${g.sourceId}:${g.cluster}`}
                    className="rounded-md border border-ink-200 bg-canvas px-2 py-0.5 font-mono text-[11px] text-ink-600 tabular-nums"
                  >
                    {g.sourceId} / {g.cluster} ×{g.gate.toFixed(2)}
                  </span>
                ))}
              </div>
            </div>
          )}

          <div className="space-y-2 border-t border-ink-100 pt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-[12px] font-medium text-ink-800">
                {t("分类手动微调（{min}–{max}，1.00 = 纯自动）", {
                  min: data.bounds.manualMin.toFixed(2),
                  max: data.bounds.manualMax.toFixed(2),
                })}
              </div>
              <button
                type="button"
                aria-pressed={onlyEdited}
                onClick={() => setOnlyEdited((v) => !v)}
                className={
                  "rounded-md border px-2 py-0.5 text-[11px] font-medium transition-colors " +
                  (onlyEdited
                    ? "border-brand-border bg-brand-subtle text-accent"
                    : "border-ink-200 bg-surface text-ink-600 hover:bg-ink-100")
                }
              >
                {onlyEdited ? t("显示全部分类") : t("仅看有波动 / 已微调")}
              </button>
            </div>

            <div className={(compact ? "" : "max-h-[300px] overflow-y-auto ") + "divide-y divide-ink-100 rounded-lg border border-ink-200 bg-surface"}>
              {orderedCategories.length === 0 ? (
                <div className="px-3 py-6 text-center text-[12px] text-ink-500">
                  {t("当前没有已微调或自动波动的分类，可切到「显示全部分类」调整。")}
                </div>
              ) : (
                orderedCategories.map((cat) => {
                  const auto = autoMap.get(cat) ?? 1;
                  const manual = draft[cat] ?? 1;
                  const edited = Math.abs(manual - 1) > 1e-4;
                  const combined = edited
                    ? Math.min(data.bounds.combinedMax, Math.max(data.bounds.combinedMin, auto * manual))
                    : auto;
                  const label = t(CATEGORY_LABEL[cat] ?? cat);
                  return (
                    <div key={cat} className="flex flex-wrap items-center gap-x-3 gap-y-1.5 px-3 py-2 text-[12px]">
                      <div className="w-[108px] shrink-0">
                        <div className="truncate font-medium text-ink-900">{label}</div>
                        <div className="font-mono text-[10px] text-ink-400 tabular-nums">
                          {t("自动 ×{auto}", { auto: auto.toFixed(2) })}
                        </div>
                      </div>
                      <input
                        type="range"
                        aria-label={t("{name} 手动倍率", { name: label })}
                        min={data.bounds.manualMin}
                        max={data.bounds.manualMax}
                        step={0.05}
                        value={manual}
                        disabled={saving}
                        onChange={(e) => setCategoryValue(cat, Number(e.target.value))}
                        className="min-w-[120px] flex-1 accent-[var(--accent)] disabled:opacity-50"
                      />
                      <div className="flex w-[124px] shrink-0 items-center justify-end gap-1.5 font-mono text-[11px] tabular-nums">
                        <span className={edited ? "font-semibold text-accent" : "text-ink-500"}>
                          ×{manual.toFixed(2)}
                        </span>
                        <span className="text-ink-300">→</span>
                        <span className={combined > 1.005 ? "font-semibold text-deal" : combined < 0.995 ? "text-ink-600" : "text-ink-400"}>
                          ×{combined.toFixed(2)}
                        </span>
                        {edited && (
                          <button
                            type="button"
                            disabled={saving}
                            onClick={() => setCategoryValue(cat, 1)}
                            className="rounded p-0.5 text-ink-400 hover:bg-ink-100 hover:text-ink-800 disabled:opacity-45"
                            title={t("恢复为纯自动 (1.00)")}
                            aria-label={t("恢复为纯自动 (1.00)")}
                          >
                            <RotateCcw size={11} />
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          <div className={"prefs-actions flex flex-wrap items-center justify-between gap-2 " + (compact ? "" : "mt-2 pt-1")}>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={saving || (manualCount === 0 && Object.keys(data.manualOverrides).length === 0)}
                  onClick={() => void resetAll()}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-ink-200 bg-surface px-3 py-1.5 text-[12px] font-medium text-ink-700 hover:bg-ink-100 disabled:opacity-45"
                >
                  <RotateCcw size={12} /> {t("全部重置为自动")}
                </button>
                <button
                  type="button"
                  disabled={saving || (data.exposureCount === 0 && !data.bayesianActive)}
                  onClick={() => void resetAuto()}
                  onBlur={() => setConfirmResetAuto(false)}
                  title={t("清空近 60 天自动学习曝光记录，重新开始学习（保留手动微调与收藏）")}
                  className={
                    "inline-flex items-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium disabled:opacity-45 " +
                    (confirmResetAuto
                      ? "border-alert-border bg-alert-subtle text-alert hover:bg-alert-subtle/80"
                      : "border-ink-200 bg-surface text-ink-700 hover:bg-ink-100")
                  }
                >
                  <RotateCcw size={12} /> {confirmResetAuto ? t("再次点击确认重置") : t("重置自动学习")}
                </button>
              </div>
              <button
                type="button"
                disabled={saving || !dirty}
                onClick={() => void save()}
                className="inline-flex items-center gap-1.5 rounded-lg bg-solid px-3.5 py-1.5 text-[12px] font-medium text-on-solid hover:bg-solid-hover disabled:opacity-45"
              >
                {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />} {t("保存微调")}
              </button>
            </div>
        </>
      ) : null}
    </section>
  );
}
