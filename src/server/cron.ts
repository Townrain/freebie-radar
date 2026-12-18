import { config } from "./config.ts";
import { all } from "./db.ts";
import { hasCookieConfiguredForSource } from "./cookie-store.ts";
import { effectiveIntervalSec, parseUtcMs, runSource } from "./collectors/index.ts";

/** 极简 5 段 cron 匹配：分 时 日 月 周；支持 * , - /。 */
export function matchCron(expr: string, date: Date, utc = false): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  const get = utc
    ? [date.getUTCMinutes(), date.getUTCHours(), date.getUTCDate(), date.getUTCMonth() + 1, date.getUTCDay()]
    : [date.getMinutes(), date.getHours(), date.getDate(), date.getMonth() + 1, date.getDay()];
  const ranges: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];
  return parts.every((part, i) => matchField(part, get[i]!, ranges[i]![0], ranges[i]![1]));
}

type FieldChunk = { start: number; end: number; step: number };

/** 解析单个 cron 字段；任何语法/越界错误返回 null（校验与匹配共用同一份解析，避免口径漂移）。 */
function parseField(field: string, min: number, max: number): FieldChunk[] | null {
  if (!field.trim()) return null;
  const chunks = field.split(",");
  // 預檢所有片段：含空片段、多斜線或非法範圍一律視為無效表達式
  for (const chunk of chunks) {
    if (!chunk.trim()) return null;
    const slashParts = chunk.split("/");
    if (slashParts.length > 2) return null;
  }
  const parsed: FieldChunk[] = [];
  for (const chunk of chunks) {
    const [rangePart, stepPart] = chunk.split("/");
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (stepPart !== undefined && !stepPart.trim()) return null;
    if (!Number.isInteger(step) || step <= 0) return null;
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      const dashParts = rangePart!.split("-");
      if (dashParts.length > 2 || dashParts.some((p) => !p.trim())) return null;
      const [a, b] = dashParts;
      start = Number(a);
      end = b === undefined ? (stepPart !== undefined ? max : start) : Number(b);
    }
    if (!Number.isInteger(start) || !Number.isInteger(end) || start > end || start < min || end > max) return null;
    parsed.push({ start, end, step });
  }
  return parsed;
}

export function matchField(field: string, value: number, min: number, max: number): boolean {
  const chunks = parseField(field, min, max);
  if (!chunks) return false;
  return chunks.some((c) => value >= c.start && value <= c.end && (value - c.start) % c.step === 0);
}

const CRON_RANGES: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 6]];

/** 整份 5 段表达式是否合法；启动时用来拦住永远不匹配的配置（如周日写 7 的越界字段）。 */
export function isValidCron(expr: string): boolean {
  const parts = expr.trim().split(/\s+/);
  if (parts.length !== 5) return false;
  return parts.every((part, i) => parseField(part, CRON_RANGES[i]![0], CRON_RANGES[i]![1]) !== null);
}


export function listDueSourceIds(nowMs = Date.now()): string[] {
  const rows = all<{
    id: string;
    kind: string;
    interval_sec: number;
    last_run_at: string | null;
    consecutive_fails: number;
  }>(
    `SELECT s.id, s.kind, s.interval_sec, s.last_run_at,
            COALESCE(h.consecutive_fails, 0) AS consecutive_fails
       FROM sources s
       LEFT JOIN source_health h ON h.source_id = s.id
      WHERE s.enabled = 1
      ORDER BY s.last_run_at IS NOT NULL, s.last_run_at ASC`,
  );
  const filter = config.enabledSources;
  return rows
    .filter((s) => {
      if (filter.length && !filter.includes(s.id)) return false;
      if (s.kind === "ingest" && !hasCookieConfiguredForSource(s.id)) return false;
      if (!s.last_run_at) return true;
      const lastMs = parseUtcMs(s.last_run_at);
      if (Number.isNaN(lastMs)) return true;
      const waitSec = effectiveIntervalSec(s.interval_sec, Number(s.consecutive_fails ?? 0));
      return lastMs + waitSec * 1000 <= nowMs;
    })
    .map((s) => s.id);
}

/**
 * 按每个源自己的 interval_sec 轮询：到点就跑，串行执行避免打爆上游。
 * 送码类源设 60-120 秒，日报/清单/Cookie 托管源设半小时至数小时。
 */
export function startIntervalScheduler(task: {
  log?: (m: string) => void;
  tickMs?: number;
} = {}): void {
  if (intervalTimer) return;
  const log = task.log ?? ((m: string) => console.log(m));
  const tickMs = task.tickMs ?? 30_000;
  let busy = false;

  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      for (const id of listDueSourceIds()) {
        try {
          await runSource(id);
        } catch (err) {
          log(`[cron] ${id} 失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
      // Epic 自动领取：内部自带「间隔到了才跑」的闸门与并发锁，不阻塞采集主循环
    } catch (err) {
      log(`[cron] 调度异常: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      busy = false;
    }
  };

  void tick();
  const timer = setInterval(() => void tick(), tickMs);
  timer.unref?.();
  intervalTimer = timer;
  log(`[cron] interval scheduler started (tick=${tickMs}ms)`);
}

let intervalTimer: NodeJS.Timeout | null = null;

export function stopIntervalScheduler(): void {
  if (intervalTimer) clearInterval(intervalTimer);
  intervalTimer = null;
}
let timer: NodeJS.Timeout | null = null;
let lastKey = "";

const DEFAULT_COLLECT_CRON = "0 */2 * * *";
const DEFAULT_DAILY_CRON = "30 8 * * *";

export function startScheduler(task: { collect: () => Promise<unknown>; daily: () => Promise<unknown>; log?: (m: string) => void }): void {
  if (timer) return;
  const log = task.log ?? ((m: string) => console.log(m));
  let collectCron = config.collectCron;
  if (!isValidCron(collectCron)) {
    log(`[cron] COLLECT_CRON="${collectCron}" 非法（5 段标准语法，周日 0-6），退回默认 "${DEFAULT_COLLECT_CRON}"`);
    collectCron = DEFAULT_COLLECT_CRON;
  }
  let dailyCron = config.dailyCron;
  if (!isValidCron(dailyCron)) {
    log(`[cron] DAILY_CRON="${dailyCron}" 非法（5 段标准语法，周日 0-6），退回默认 "${DEFAULT_DAILY_CRON}"`);
    dailyCron = DEFAULT_DAILY_CRON;
  }
  timer = setInterval(() => {
    const now = new Date();
    const key = now.toISOString().slice(0, 16);
    if (key === lastKey) return;
    lastKey = key;
    if (config.enableScheduler && matchCron(collectCron, now)) {
      log("[cron] 触发采集");
      task.collect().catch((e) => log(`[cron] 采集失败: ${String(e)}`));
    }
    if (config.enableScheduler && matchCron(dailyCron, now)) {
      log("[cron] 触发日报");
      task.daily().catch((e) => log(`[cron] 日报失败: ${String(e)}`));
    }
  }, 30_000);
  log(`[cron] scheduler started collect="${collectCron}" daily="${dailyCron}"`);
}

export function stopScheduler(): void {
  if (timer) clearInterval(timer);
  timer = null;
}
