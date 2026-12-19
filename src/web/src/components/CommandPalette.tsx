import { useEffect, useMemo, useRef, useState } from "react";
import { CornerDownLeft, Keyboard, Search } from "lucide-react";
import { Dialog } from "./Dialog.tsx";
import { t } from "../lib/i18n.ts";

export type CommandItem = {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords?: string;
  run: () => void;
};

/**
 * 轻量 ⌘K / Ctrl+K 命令面板（零外部依赖，复用原生 <dialog>）。
 * 支持按关键词模糊过滤并快速跳转频道、数据源、页面视图与切换主题/风格。
 */
export function CommandPalette({
  commands,
  onClose,
}: {
  commands: CommandItem[];
  onClose: () => void;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    inputRef.current?.focus();
  }, []);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return commands.slice(0, 60);
    const terms = q.split(/\s+/).filter(Boolean);
    return commands.filter((cmd) => {
      const hay = `${cmd.group} ${cmd.label} ${cmd.hint ?? ""} ${cmd.keywords ?? ""}`.toLowerCase();
      return terms.every((term) => hay.includes(term));
    }).slice(0, 60);
  }, [commands, query]);

  const safeIndex = filtered.length > 0 ? Math.min(activeIndex, filtered.length - 1) : 0;
  const activeOptionId = filtered[safeIndex] ? `cmd-opt-${safeIndex}` : undefined;

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    const node = listRef.current?.querySelector<HTMLElement>(`[data-cmd-idx="${safeIndex}"]`);
    node?.scrollIntoView({ block: "nearest" });
  }, [safeIndex]);

  const execute = (cmd: CommandItem | undefined) => {
    if (!cmd) return;
    onClose();
    cmd.run();
  };

  const groups = useMemo(() => {
    const map = new Map<string, { cmd: CommandItem; idx: number }[]>();
    filtered.forEach((cmd, idx) => {
      const arr = map.get(cmd.group);
      if (arr) arr.push({ cmd, idx });
      else map.set(cmd.group, [{ cmd, idx }]);
    });
    return [...map.entries()];
  }, [filtered]);

  return (
    <Dialog label={t("命令面板")} onClose={onClose} className="command-dialog">
      <div className="pop-enter panel flex max-h-[72vh] w-full flex-col overflow-hidden">
        <div className="flex items-center gap-2 border-b border-ink-200 px-3.5 py-2.5">
          <Search size={15} className="shrink-0 text-ink-400" aria-hidden="true" />
          <input
            ref={inputRef}
            role="combobox"
            aria-expanded="true"
            aria-controls="command-palette-list"
            aria-activedescendant={activeOptionId}
            aria-autocomplete="list"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIndex((i) => Math.min(i + 1, Math.max(0, filtered.length - 1)));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIndex((i) => Math.max(i - 1, 0));
              } else if (e.key === "Enter") {
                e.preventDefault();
                execute(filtered[safeIndex]);
              }
            }}
            placeholder={t("输入命令、频道、数据源或主题…")}
            className="min-w-0 flex-1 bg-transparent text-[13px] text-ink-950 outline-none placeholder:text-ink-400"
          />
          <kbd className="rounded border border-ink-200 bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-ink-400">
            Esc
          </kbd>
        </div>

        <div id="command-palette-list" ref={listRef} role="listbox" className="flex-1 overflow-y-auto py-1.5">
          {filtered.length === 0 ? (
            <div className="px-4 py-8 text-center text-[12px] text-ink-500">{t("没有匹配的命令")}</div>
          ) : (
            groups.map(([group, entries]) => (
              <div key={group} className="pb-1">
                <div className="px-3.5 pt-2 pb-1 text-[11px] font-medium text-ink-400">{group}</div>
                {entries.map(({ cmd, idx }) => {
                  const active = idx === safeIndex;
                  return (
                    <button
                      key={cmd.id}
                      id={`cmd-opt-${idx}`}
                      type="button"
                      role="option"
                      aria-selected={active}
                      data-cmd-idx={idx}
                      onMouseEnter={() => setActiveIndex(idx)}
                      onClick={() => execute(cmd)}
                      className={
                        "flex w-full items-center justify-between gap-3 px-3.5 py-2 text-left text-[13px] transition-colors " +
                        (active ? "bg-brand-subtle text-accent" : "text-ink-900 hover:bg-surface-hover")
                      }
                    >
                      <span className="min-w-0 truncate font-medium">{cmd.label}</span>
                      <span className="flex shrink-0 items-center gap-2 text-[11px]">
                        {cmd.hint && <span className={active ? "text-accent" : "text-ink-400"}>{cmd.hint}</span>}
                        {active && <CornerDownLeft size={12} aria-hidden="true" />}
                      </span>
                    </button>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <div className="flex items-center justify-between border-t border-ink-100 bg-canvas px-3.5 py-2 text-[11px] text-ink-500">
          <span>{t("↑↓ 选择 · Enter 执行 · Esc 关闭")}</span>
          <span className="font-mono tabular-nums">{filtered.length}</span>
        </div>
      </div>
    </Dialog>
  );
}

const SHORTCUTS: { keys: string; desc: string }[] = [
  { keys: "⌘K / Ctrl+K", desc: "打开命令面板" },
  { keys: "/", desc: "聚焦搜索框" },
  { keys: "j / k", desc: "上下移动聚焦条目" },
  { keys: "Enter", desc: "打开聚焦条目详情" },
  { keys: "o", desc: "新标签打开原帖并标已读" },
  { keys: "s", desc: "收藏 / 取消收藏" },
  { keys: "m", desc: "切换已读 / 未读" },
  { keys: "c", desc: "复制首个兑换码" },
  { keys: "b", desc: "快捷屏蔽聚焦条目" },
  { keys: "e", desc: "关闭（不想看）聚焦条目" },
  { keys: "?", desc: "显示此快捷键速查表" },
];

/** 快捷键速查表（复用原生 <dialog>）。 */
export function ShortcutsDialog({ onClose }: { onClose: () => void }) {
  return (
    <Dialog label={t("键盘快捷键")} onClose={onClose} className="command-dialog">
      <div className="pop-enter panel overflow-hidden">
        <div className="flex items-center justify-between border-b border-ink-200 px-4 py-3">
          <span className="inline-flex items-center gap-2 text-[14px] font-semibold text-ink-950">
            <Keyboard size={15} className="text-accent" aria-hidden="true" />
            {t("键盘快捷键")}
          </span>
          <kbd className="rounded border border-ink-200 bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-ink-400">
            Esc
          </kbd>
        </div>
        <div className="divide-y divide-ink-100 px-4 py-1">
          {SHORTCUTS.map((s) => (
            <div key={s.keys} className="flex items-center justify-between gap-4 py-2 text-[12px]">
              <span className="text-ink-700">{t(s.desc)}</span>
              <kbd className="shrink-0 rounded border border-ink-200 bg-canvas px-1.5 py-0.5 font-mono text-[11px] text-ink-900">
                {s.keys}
              </kbd>
            </div>
          ))}
        </div>
      </div>
    </Dialog>
  );
}
