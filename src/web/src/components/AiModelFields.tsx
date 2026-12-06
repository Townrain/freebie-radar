import { useState } from "react";
import { ChevronDown, Download, Loader2, X } from "lucide-react";
import {
  DEFAULT_REASONING_LEVELS,
  REASONING_LEVELS,
  formatCapacity,
  parseCapacity,
  type AiModelProfile,
  type AiReasoningEffort,
} from "../../../shared/ai-model.ts";
import { t } from "../lib/i18n.ts";

/** 探测回来的一条模型，与服务端 `DiscoveredModel` 同形。 */
export type DiscoveredModel = {
  id: string;
  name: string;
  profile: AiModelProfile;
};

/** 「获取可用模型」的下拉：探测结果列表 + 选中回调，不自己发请求。 */
export function ModelPicker({ models, busy, error, onPick, onClose }: {
  models: DiscoveredModel[];
  busy: boolean;
  error?: string;
  onPick: (model: DiscoveredModel) => void;
  onClose: () => void;
}) {
  return (
    <div className="mt-2 rounded-lg border border-ink-200 bg-surface">
      <div className="flex items-center justify-between gap-2 border-b border-ink-200 px-3 py-1.5">
        <span className="text-[11px] font-medium text-ink-700">
          {busy ? t("正在向端点索取模型列表…") : error ? t("获取失败") : t("共 {n} 个模型，点选即填入", { n: models.length })}
        </span>
        <button type="button" onClick={onClose} className="text-ink-500 hover:text-ink-900" aria-label={t("关闭")}>
          <X size={13} />
        </button>
      </div>
      {error ? (
        <p className="px-3 py-2 text-[11px] leading-snug break-words text-danger">{error}</p>
      ) : busy ? (
        <p className="flex items-center gap-1.5 px-3 py-2 text-[11px] text-ink-500">
          <Loader2 size={12} className="animate-spin" /> {t("请求中…")}
        </p>
      ) : models.length === 0 ? (
        <p className="px-3 py-2 text-[11px] text-ink-500">{t("端点没有返回任何模型，请手动填写模型名")}</p>
      ) : (
        <ul className="max-h-64 overflow-y-auto py-1">
          {models.map((m) => (
            <li key={m.id}>
              <button
                type="button"
                onClick={() => onPick(m)}
                className="flex w-full items-baseline justify-between gap-3 px-3 py-1.5 text-left hover:bg-surface-hover"
              >
                <span className="min-w-0">
                  <span className="block truncate font-mono text-[12px] text-ink-900">{m.id}</span>
                  {m.name && m.name !== m.id && (
                    <span className="block truncate text-[11px] text-ink-500">{m.name}</span>
                  )}
                </span>
                <span className="shrink-0 font-mono text-[11px] text-ink-500">
                  {[
                    m.profile.contextWindow ? `${formatCapacity(m.profile.contextWindow)} ${t("上下文")}` : "",
                    m.profile.maxOutputTokens ? `${formatCapacity(m.profile.maxOutputTokens)} ${t("输出")}` : "",
                    m.profile.vision ? t("视觉") : "",
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** 一行思考档位：左选档位，右填该档位在 API 上的写法，可删除。 */
function EffortRow({ row, onChange, onRemove, canRemove }: {
  row: AiReasoningEffort;
  onChange: (next: AiReasoningEffort) => void;
  onRemove: () => void;
  canRemove: boolean;
}) {
  return (
    <div className="flex items-center gap-2">
      <select
        value={row.level}
        onChange={(e) => {
          const level = e.target.value;
          // 换档位时若右侧还是上一档位的默认写法，跟着改成新档位名，免得留个对不上的值。
          onChange({ level, value: row.value === row.level || row.value === "" ? (level === "off" ? "" : level) : row.value });
        }}
        className="w-28 rounded-lg border border-ink-200 bg-surface px-2 py-1 text-[12px] text-ink-900 outline-none focus:border-brand"
      >
        {REASONING_LEVELS.map((level) => (
          <option key={level} value={level}>{level}</option>
        ))}
      </select>
      <input
        value={row.value}
        disabled={row.level === "off"}
        onChange={(e) => onChange({ ...row, value: e.target.value })}
        placeholder={row.level === "off" ? t("关闭思考") : row.level}
        className="min-w-0 flex-1 rounded-lg border border-ink-200 bg-surface px-2 py-1 font-mono text-[12px] text-ink-900 outline-none focus:border-brand disabled:opacity-60"
      />
      <button
        type="button"
        onClick={onRemove}
        disabled={!canRemove}
        aria-label={t("删除档位")}
        className="text-ink-500 hover:text-danger disabled:opacity-40"
      >
        <X size={13} />
      </button>
    </div>
  );
}

/**
 * 模型档案：上下文窗口、最大输出、视觉输入与思考档位。
 *
 * 探测回来后这些字段自动填好，也可以手改——不是每个端点都在列表里报容量。
 */
export function ModelProfileFields({ profile, reasoningLevel, onReasoningLevel, onChange }: {
  profile: AiModelProfile;
  /** 当前选中的思考档位；空串表示按端点默认。 */
  reasoningLevel: string;
  onReasoningLevel: (level: string) => void;
  onChange: (next: AiModelProfile) => void;
}) {
  const [open, setOpen] = useState(false);
  // 输入框保留用户正在敲的原文（例如 "1." 这种中间态），失焦时才写回数值。
  const [contextText, setContextText] = useState(() => formatCapacity(profile.contextWindow));
  const [outputText, setOutputText] = useState(() => formatCapacity(profile.maxOutputTokens));
  const efforts = profile.reasoningEfforts ?? [];

  const patch = (next: Partial<AiModelProfile>) => onChange({ ...profile, ...next });

  const setEfforts = (rows: AiReasoningEffort[]) =>
    patch({ reasoningEfforts: rows });

  return (
    <div className="rounded-lg border border-ink-200 bg-surface-hover p-3">
      <div className="grid gap-3 sm:grid-cols-2">
        <label className="block">
          <span className="mb-1 block text-[12px] font-medium text-ink-700">{t("上下文窗口")}</span>
          <input
            value={contextText}
            onChange={(e) => {
              setContextText(e.target.value);
              const parsed = parseCapacity(e.target.value);
              if (parsed !== undefined && !Number.isNaN(parsed)) patch({ contextWindow: parsed });
            }}
            onBlur={() => {
              const parsed = parseCapacity(contextText);
              setContextText(formatCapacity(parsed !== undefined && !Number.isNaN(parsed) ? parsed : profile.contextWindow));
            }}
            placeholder="1M"
            className="w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 font-mono text-[12px] text-ink-900 outline-none focus:border-brand"
          />
        </label>
        <label className="block">
          <span className="mb-1 block text-[12px] font-medium text-ink-700">{t("最大输出 token 数")}</span>
          <input
            value={outputText}
            onChange={(e) => {
              setOutputText(e.target.value);
              const parsed = parseCapacity(e.target.value);
              if (parsed !== undefined && !Number.isNaN(parsed)) patch({ maxOutputTokens: parsed });
            }}
            onBlur={() => {
              const parsed = parseCapacity(outputText);
              setOutputText(formatCapacity(parsed !== undefined && !Number.isNaN(parsed) ? parsed : profile.maxOutputTokens));
            }}
            placeholder="128K"
            className="w-full rounded-lg border border-ink-200 bg-surface px-2.5 py-1.5 font-mono text-[12px] text-ink-900 outline-none focus:border-brand"
          />
        </label>
      </div>

      <div className="mt-3 flex flex-wrap items-center gap-4">
        <span className="text-[12px] font-medium text-ink-700">{t("输入类型")}</span>
        {([["text", t("文本")], ["image", t("图片")]] as const).map(([key, label]) => (
          <label key={key} className="flex items-center gap-1.5 text-[12px] text-ink-800">
            <input
              type="checkbox"
              checked={key === "text" ? true : Boolean(profile.vision)}
              disabled={key === "text"}
              onChange={(e) => patch({ vision: e.target.checked })}
              className="size-3.5 accent-brand"
            />
            {label}
          </label>
        ))}
        <span className="text-[11px] text-ink-500">{t("审核只发文本，视觉能力用于标注模型能力")}</span>
      </div>

      <div className="mt-3">
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="flex items-center gap-1 text-[12px] font-medium text-ink-700"
        >
          <ChevronDown size={13} className={open ? "rotate-180 transition-transform" : "transition-transform"} />
          {t("思考强度")}
          <span className="font-normal text-ink-500">
            {efforts.length === 0 ? t("（未声明，按端点默认）") : `（${efforts.map((e) => e.level).join(" / ")}）`}
          </span>
        </button>
        {open && (
          <div className="mt-2 space-y-1.5">
            {efforts.length > 0 && (
              <label className="flex items-center gap-2 pb-1">
                <span className="w-28 shrink-0 text-[11px] text-ink-600">{t("当前使用的档位")}</span>
                <select
                  value={reasoningLevel}
                  onChange={(e) => onReasoningLevel(e.target.value)}
                  className="min-w-0 flex-1 rounded-lg border border-ink-200 bg-surface px-2 py-1 text-[12px] text-ink-900 outline-none focus:border-brand"
                >
                  <option value="">{t("按端点默认（不发参数）")}</option>
                  {efforts.map((row) => (
                    <option key={row.level} value={row.level}>{row.level}</option>
                  ))}
                </select>
              </label>
            )}
            {efforts.length === 0 && (
              <p className="text-[11px] leading-snug text-ink-500">
                {t("没有声明档位时请求不带任何思考参数，模型是否思考由端点决定。")}
              </p>
            )}
            {efforts.map((row, i) => (
              <EffortRow
                key={`${row.level}-${i}`}
                row={row}
                canRemove={efforts.length > 1}
                onChange={(next) => setEfforts(efforts.map((r, at) => (at === i ? next : r)))}
                onRemove={() => setEfforts(efforts.filter((_, at) => at !== i))}
              />
            ))}
            <div className="flex flex-wrap gap-2 pt-1">
              <button
                type="button"
                onClick={() => {
                  const used = new Set(efforts.map((r) => r.level));
                  const level = DEFAULT_REASONING_LEVELS.find((l) => !used.has(l)) ?? REASONING_LEVELS[0];
                  setEfforts([...efforts, { level, value: level === "off" ? "" : level }]);
                }}
                className="rounded-lg border border-ink-200 px-2 py-1 text-[11px] text-ink-700 hover:border-ink-300"
              >
                + {t("添加档位")}
              </button>
              {efforts.length === 0 && (
                <button
                  type="button"
                  onClick={() => setEfforts(DEFAULT_REASONING_LEVELS.map((l) => ({ level: l, value: l === "off" ? "" : l })))}
                  className="rounded-lg border border-ink-200 px-2 py-1 text-[11px] text-ink-700 hover:border-ink-300"
                >
                  {t("填入常用档位")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

/** 「获取可用模型」按钮；探测与展示由父组件持有，这里只管按钮态。 */
export function FetchModelsButton({ busy, onClick }: { busy: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={busy}
      className="inline-flex h-6 shrink-0 items-center gap-1 rounded-md border border-ink-200 px-2 text-[11px] text-ink-700 hover:border-ink-300 disabled:opacity-60"
    >
      {busy ? <Loader2 size={11} className="animate-spin" /> : <Download size={11} />}
      {t("获取可用模型")}
    </button>
  );
}
