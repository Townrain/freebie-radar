/**
 * 视口曝光停留防抖器：
 * 条目必须在视口内露出达到阈值并连续停留满 EXPOSURE_DWELL_MS（默认 700ms）
 * 才计入有效曝光；快速滚屏一闪而过或停留期间切后台时立即撤销计时器。
 */

export const EXPOSURE_DWELL_MS = 700;
export const EXPOSURE_VISIBLE_THRESHOLD = 0.35;

export type DwellTimerApi = {
  setTimeout: (fn: () => void, ms: number) => unknown;
  clearTimeout: (handle: unknown) => void;
};

export type DwellExposureEntry<TTarget> = {
  target: TTarget;
  id: number;
  isIntersecting: boolean;
  intersectionRatio?: number;
};

export function createDwellExposureTracker<TTarget>(options: {
  dwellMs?: number;
  minRatio?: number;
  isAlreadyHandled: (id: number) => boolean;
  onExpose: (id: number, target: TTarget) => void;
  onStopObserving?: (target: TTarget) => void;
  timers?: DwellTimerApi;
}) {
  const dwellMs = options.dwellMs ?? EXPOSURE_DWELL_MS;
  const minRatio = options.minRatio ?? EXPOSURE_VISIBLE_THRESHOLD;
  const timers: DwellTimerApi = options.timers ?? {
    setTimeout: (fn, ms) => window.setTimeout(fn, ms),
    clearTimeout: (handle) => window.clearTimeout(handle as number),
  };

  const pendingTimers = new Map<TTarget, { id: number; handle: unknown }>();
  let disposed = false;

  const cancelTarget = (target: TTarget) => {
    const entry = pendingTimers.get(target);
    if (!entry) return;
    timers.clearTimeout(entry.handle);
    pendingTimers.delete(target);
  };

  const cancelAll = () => {
    for (const entry of pendingTimers.values()) {
      timers.clearTimeout(entry.handle);
    }
    pendingTimers.clear();
  };

  const handleEntries = (entries: readonly DwellExposureEntry<TTarget>[]) => {
    if (disposed) return;
    for (const entry of entries) {
      const visible =
        entry.isIntersecting &&
        (entry.intersectionRatio === undefined || entry.intersectionRatio >= minRatio);
      if (!visible) {
        cancelTarget(entry.target);
        continue;
      }
      if (!Number.isSafeInteger(entry.id) || entry.id <= 0) {
        cancelTarget(entry.target);
        options.onStopObserving?.(entry.target);
        continue;
      }
      if (options.isAlreadyHandled(entry.id)) {
        cancelTarget(entry.target);
        options.onStopObserving?.(entry.target);
        continue;
      }
      if (pendingTimers.has(entry.target)) continue;
      const target = entry.target;
      const id = entry.id;
      const handle = timers.setTimeout(() => {
        pendingTimers.delete(target);
        if (disposed) return;
        if (!options.isAlreadyHandled(id)) {
          options.onExpose(id, target);
        }
        options.onStopObserving?.(target);
      }, dwellMs);
      pendingTimers.set(target, { id, handle });
    }
  };

  const dispose = () => {
    disposed = true;
    cancelAll();
  };

  return {
    handleEntries,
    cancelAll,
    dispose,
    pendingCount: () => pendingTimers.size,
  };
}
