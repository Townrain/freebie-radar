/**
 * 主题与风格：两套正交维度，统一落到 <html> 属性上，组件代码零分支。
 *
 * 1. 明暗（data-theme="light" | "dark"，偏好 radar_theme="system" | "light" | "dark"）
 *    沿用既定契约，避免安卓 Chrome 自动深色反相把整站糊成黑底灰框。
 * 2. 风格（data-palette="classic" | "liquid-glass"，偏好 radar_palette）：
 *    - classic：冷灰日光台 + 靛青焦点（默认，与既有 DESIGN.md / Android tokens.dart 同源）
 *    - liquid-glass：透亮磨砂液态玻璃 + 追光微动 + 虹彩分割线（CY Liquid Glass 风格，深色为中性曜石烟熏玻璃）
 */

export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
export type Palette = "classic" | "liquid-glass";

const STORAGE_KEY = "radar_theme";
const PALETTE_STORAGE_KEY = "radar_palette";
const MEDIA = "(prefers-color-scheme: dark)";

export function getThemeMode(): ThemeMode {
  try {
    const saved = localStorage.getItem(STORAGE_KEY);
    if (saved === "light" || saved === "dark" || saved === "system") return saved;
  } catch {
    // 隐私模式下 localStorage 可能抛错，按跟随系统处理
  }
  return "system";
}

export function getPalette(): Palette {
  try {
    const saved = localStorage.getItem(PALETTE_STORAGE_KEY);
    if (saved === "classic" || saved === "liquid-glass") return saved;
  } catch {
    // 隐私模式下回落默认风格
  }
  return "classic";
}

function systemTheme(): ResolvedTheme {
  try {
    return window.matchMedia(MEDIA).matches ? "dark" : "light";
  } catch {
    return "light";
  }
}

export function resolveTheme(mode: ThemeMode = getThemeMode()): ResolvedTheme {
  return mode === "system" ? systemTheme() : mode;
}

/** 把主题写到 `<html data-theme>`，并同步 `<meta name="color-scheme">`。 */
export function applyTheme(mode: ThemeMode = getThemeMode()): ResolvedTheme {
  const resolved = resolveTheme(mode);
  const root = document.documentElement;
  root.dataset.theme = resolved;
  root.style.colorScheme = resolved === "dark" ? "only dark" : "only light";
  const meta = document.querySelector('meta[name="color-scheme"]');
  if (meta) meta.setAttribute("content", resolved === "dark" ? "only dark" : "only light");
  return resolved;
}

/** 把风格写到 `<html data-palette>`。 */
export function applyPalette(palette: Palette = getPalette()): Palette {
  document.documentElement.dataset.palette = palette;
  return palette;
}

export function setThemeMode(mode: ThemeMode): ResolvedTheme {
  try {
    localStorage.setItem(STORAGE_KEY, mode);
  } catch {
    // 存不下就只在本次会话生效
  }
  currentMode = mode;
  current = applyTheme(mode);
  notify();
  return current;
}

export function setPalette(palette: Palette): Palette {
  try {
    localStorage.setItem(PALETTE_STORAGE_KEY, palette);
  } catch {
    // 存不下就只在本次会话生效
  }
  currentPalette = applyPalette(palette);
  notifyPalette();
  return currentPalette;
}

/**
 * 模块级主题 / 风格 store：同一页面里侧栏和移动端顶栏各有一个入口，
 * 用外部 store + useSyncExternalStore 让它们始终同步。
 */
const listeners = new Set<() => void>();
const paletteListeners = new Set<() => void>();
let current: ResolvedTheme = "light";
let currentMode: ThemeMode = "system";
let currentPalette: Palette = "classic";

function notify() {
  for (const listener of listeners) listener();
}

function notifyPalette() {
  for (const listener of paletteListeners) listener();
}

export function getCurrentTheme(): ResolvedTheme {
  return current;
}

export function getCurrentThemeMode(): ThemeMode {
  return currentMode;
}

export function subscribeTheme(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getCurrentPalette(): Palette {
  return currentPalette;
}

export function subscribePalette(listener: () => void): () => void {
  paletteListeners.add(listener);
  return () => paletteListeners.delete(listener);
}

let mediaListenerBound = false;

/** 页面加载即调用：先按当前设定刷一次，避免深色或风格用户首帧闪烁。 */
export function initTheme(): void {
  currentMode = getThemeMode();
  current = applyTheme(currentMode);
  currentPalette = applyPalette(getPalette());
  if (mediaListenerBound) return;
  try {
    window.matchMedia(MEDIA).addEventListener("change", () => {
      if (getThemeMode() === "system") {
        current = applyTheme("system");
        notify();
      }
    });
    mediaListenerBound = true;
  } catch {
    // 老浏览器没有 addEventListener，忽略
  }
}
