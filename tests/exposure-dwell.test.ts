import assert from "node:assert/strict";
import { test } from "node:test";
import { createDwellExposureTracker, EXPOSURE_DWELL_MS } from "../src/web/src/lib/exposureObserver.ts";

test("createDwellExposureTracker：未停满 700ms 滑出不上报，停满后仅报一次并停止观察", () => {
  type FakeTimer = { id: number; at: number; fn: () => void; cleared: boolean };
  let now = 0;
  let nextTimerId = 1;
  const timers: FakeTimer[] = [];
  const fakeClock = {
    setTimeout(fn: () => void, ms: number) {
      const t: FakeTimer = { id: nextTimerId++, at: now + ms, fn, cleared: false };
      timers.push(t);
      return t.id;
    },
    clearTimeout(handle: unknown) {
      const found = timers.find((t) => t.id === handle);
      if (found) found.cleared = true;
    },
    advance(ms: number) {
      now += ms;
      while (true) {
        const ready = timers
          .filter((t) => !t.cleared && t.at <= now)
          .sort((a, b) => a.at - b.at)[0];
        if (!ready) break;
        ready.cleared = true;
        ready.fn();
      }
    },
  };

  const exposed: number[] = [];
  const unobserved: string[] = [];
  const handled = new Set<number>();
  const tracker = createDwellExposureTracker<string>({
    dwellMs: EXPOSURE_DWELL_MS,
    isAlreadyHandled: (id) => handled.has(id),
    onExpose: (id) => {
      handled.add(id);
      exposed.push(id);
    },
    onStopObserving: (target) => unobserved.push(target),
    timers: fakeClock,
  });

  // 快速滑过：进入视口 400ms 后滑出 → 不应上报
  tracker.handleEntries([{ target: "node-1", id: 101, isIntersecting: true, intersectionRatio: 0.6 }]);
  fakeClock.advance(400);
  tracker.handleEntries([{ target: "node-1", id: 101, isIntersecting: false, intersectionRatio: 0 }]);
  fakeClock.advance(500);
  assert.deepEqual(exposed, []);

  // 稳定停留满 700ms → 触发上报且 unobserve
  tracker.handleEntries([{ target: "node-2", id: 102, isIntersecting: true, intersectionRatio: 0.5 }]);
  fakeClock.advance(699);
  assert.deepEqual(exposed, []);
  fakeClock.advance(1);
  assert.deepEqual(exposed, [102]);
  assert.deepEqual(unobserved, ["node-2"]);

  // 停留途中切后台 cancelAll → 取消挂起计时器，不误报
  tracker.handleEntries([{ target: "node-3", id: 103, isIntersecting: true, intersectionRatio: 0.8 }]);
  fakeClock.advance(300);
  tracker.cancelAll();
  fakeClock.advance(1000);
  assert.deepEqual(exposed, [102]);
  assert.equal(tracker.pendingCount(), 0);
});
