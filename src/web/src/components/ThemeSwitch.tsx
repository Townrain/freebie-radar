import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { Check, Monitor, Moon, Sun } from "lucide-react";
import {
  getCurrentPalette,
  getCurrentTheme,
  getCurrentThemeMode,
  setPalette,
  setThemeMode,
  subscribePalette,
  subscribeTheme,
  type Palette,
  type ThemeMode,
} from "../lib/theme.ts";
import { t } from "../lib/i18n.ts";

const THEME_OPTIONS: { mode: ThemeMode; label: string; icon: typeof Sun }[] = [
  { mode: "light", label: t("浅色"), icon: Sun },
  { mode: "dark", label: t("深色"), icon: Moon },
  { mode: "system", label: t("跟随系统"), icon: Monitor },
];

const PALETTE_OPTIONS: { key: Palette; label: string; desc: string; swatch: string }[] = [
  { key: "classic", label: t("经典冷灰"), desc: t("冷灰导轨 · 靛青焦点"), swatch: "#312e81" },
  { key: "liquid-glass", label: t("液态玻璃"), desc: t("透亮磨砂 · 追光微动"), swatch: "#2563eb" },
];

const POPOVER_WIDTH = 264;

/**
 * 外观切换：收拢在同一个轻量浮层里，不增加顶栏按钮数量。
 * 浮层通过 Portal 挂载到 document.body 并使用 fixed 视口坐标定位，
 * 彻底绕开桌面侧栏 overflow-y:auto 与内容区 sticky 层的层叠上下文遮挡。
 */
export function ThemeSwitch({ className }: { className?: string }) {
  const theme = useSyncExternalStore(subscribeTheme, getCurrentTheme, getCurrentTheme);
  const mode = useSyncExternalStore(subscribeTheme, getCurrentThemeMode, getCurrentThemeMode);
  const palette = useSyncExternalStore(subscribePalette, getCurrentPalette, getCurrentPalette);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const popoverRef = useRef<HTMLDivElement | null>(null);

  const toggle = () => {
    if (open) {
      setOpen(false);
      return;
    }
    const rect = triggerRef.current?.getBoundingClientRect();
    if (rect) {
      const left = Math.min(Math.max(8, rect.left), Math.max(8, window.innerWidth - POPOVER_WIDTH - 8));
      const estimatedHeight = 224;
      const belowTop = rect.bottom + 6;
      const top =
        belowTop + estimatedHeight <= window.innerHeight - 8
          ? belowTop
          : Math.max(8, Math.min(rect.top - estimatedHeight - 6, window.innerHeight - estimatedHeight - 8));
      setPos({ top, left });
    }
    setOpen(true);
  };

  useEffect(() => {
    if (!open) return;
    const closeOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (triggerRef.current?.contains(target) || popoverRef.current?.contains(target)) return;
      setOpen(false);
    };
    const closeEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        triggerRef.current?.focus();
      }
    };
    const closeOnViewport = () => setOpen(false);
    document.addEventListener("mousedown", closeOutside);
    document.addEventListener("keydown", closeEscape);
    window.addEventListener("resize", closeOnViewport);
    window.addEventListener("scroll", closeOnViewport, true);
    return () => {
      document.removeEventListener("mousedown", closeOutside);
      document.removeEventListener("keydown", closeEscape);
      window.removeEventListener("resize", closeOnViewport);
      window.removeEventListener("scroll", closeOnViewport, true);
    };
  }, [open]);

  const label = t("外观与主题");

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={toggle}
        aria-expanded={open}
        aria-haspopup="dialog"
        className={
          className ??
          "inline-flex h-7 items-center justify-center rounded-md border border-ink-200 bg-surface px-2 text-ink-700 transition-colors hover:bg-ink-100 hover:text-ink-950"
        }
        title={label}
        aria-label={label}
      >
        {theme === "dark" ? <Moon size={14} /> : <Sun size={14} />}
      </button>
      {open && pos && typeof document !== "undefined" && createPortal(
        <div
          ref={popoverRef}
          className="appearance-popover pop-enter"
          style={{ top: `${pos.top}px`, left: `${pos.left}px`, width: `${POPOVER_WIDTH}px` }}
          role="dialog"
          aria-label={label}
        >
          <div className="px-2 pb-1 text-[11px] font-medium text-ink-400">{t("明暗模式")}</div>
          <div className="grid grid-cols-3 gap-1 px-1 pb-2" role="radiogroup" aria-label={t("明暗模式")}>
            {THEME_OPTIONS.map((opt) => {
              const active = mode === opt.mode;
              return (
                <button
                  key={opt.mode}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setThemeMode(opt.mode)}
                  className={
                    "inline-flex items-center justify-center gap-1 rounded-md border px-1.5 py-1.5 text-[11px] font-medium whitespace-nowrap transition-[background-color,border-color,color] " +
                    (active
                      ? "border-brand-border bg-brand-subtle text-accent"
                      : "border-ink-200 bg-surface text-ink-600 hover:bg-surface-hover hover:text-ink-950")
                  }
                >
                  <opt.icon size={12} className="shrink-0" aria-hidden="true" />
                  <span>{opt.label}</span>
                </button>
              );
            })}
          </div>

          <div className="border-t border-ink-100 px-2 pt-2 pb-1 text-[11px] font-medium text-ink-400">{t("配色风格")}</div>
          <div className="space-y-1 px-1 pb-1" role="radiogroup" aria-label={t("配色风格")}>
            {PALETTE_OPTIONS.map((opt) => {
              const active = palette === opt.key;
              return (
                <button
                  key={opt.key}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => setPalette(opt.key)}
                  className={
                    "flex w-full items-center gap-2.5 rounded-md border px-2 py-1.5 text-left transition-[background-color,border-color] " +
                    (active
                      ? "border-brand-border bg-brand-subtle"
                      : "border-transparent hover:bg-surface-hover")
                  }
                >
                  <span
                    className="h-4 w-4 shrink-0 rounded-full border border-ink-300"
                    style={{ backgroundColor: opt.swatch }}
                    aria-hidden="true"
                  />
                  <span className="min-w-0 flex-1">
                    <span className={"block text-[12px] font-medium leading-tight " + (active ? "text-accent" : "text-ink-900")}>
                      {opt.label}
                    </span>
                    <span className="block text-[11px] leading-tight text-ink-500">{opt.desc}</span>
                  </span>
                  {active && <Check size={13} className="shrink-0 text-accent" aria-hidden="true" />}
                </button>
              );
            })}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
