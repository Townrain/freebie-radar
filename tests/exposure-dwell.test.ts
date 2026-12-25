import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createDwellExposureTracker,
  EXPOSURE_DWELL_MS,
  EXPOSURE_VISIBLE_THRESHOLD,
} from "../src/web/src/lib/exposureObserver.ts";

function makeFakeClock() {
  type FakeTimer = { id: number; at: number; fn: () => void; cleared: boolean };
  let now = 0;
  let nextTimerId = 1;
  const timers: FakeTimer[] = [];
  return {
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
}

test("createDwellExposureTracker：未停满 700ms 滑出取消，取消后重新进入需重新计时满 700ms 才上报", () => {
  const clock = makeFakeClock();
  const exposed: number[] = [];
  const unobserved: string[] = [];
  const handled = new Set<number>();
  const tracker = createDwellExposureTracker<string>({
    dwellMs: EXPOSURE_DWELL_MS,
    minRatio: EXPOSURE_VISIBLE_THRESHOLD,
    isAlreadyHandled: (id) => handled.has(id),
    onExpose: (id) => {
      handled.add(id);
      exposed.push(id);
    },
    onStopObserving: (target) => unobserved.push(target),
    timers: clock,
  });

  // 快速滑过：进入视口 400ms 后滑出 → cancelTarget 取消，不应上报
  tracker.handleEntries([{ target: "node-1", id: 101, isIntersecting: true, intersectionRatio: 0.6 }]);
  assert.equal(tracker.pendingCount(), 1);
  clock.advance(400);
  tracker.handleEntries([{ target: "node-1", id: 101, isIntersecting: false, intersectionRatio: 0 }]);
  assert.equal(tracker.pendingCount(), 0);
  clock.advance(500);
  assert.deepEqual(exposed, []);

  // 取消后重新进入视口：必须重新完整计时 700ms，不能沿用之前的 400ms
  tracker.handleEntries([{ target: "node-1", id: 101, isIntersecting: true, intersectionRatio: 0.5 }]);
  clock.advance(699);
  assert.deepEqual(exposed, []);
  clock.advance(1);
  assert.deepEqual(exposed, [101]);
  assert.deepEqual(unobserved, ["node-1"]);
});

test("createDwellExposureTracker：isIntersecting=true 但 intersectionRatio < minRatio 不得计入并取消已有计时", () => {
  const clock = makeFakeClock();
  const exposed: number[] = [];
  const tracker = createDwellExposureTracker<string>({
    dwellMs: EXPOSURE_DWELL_MS,
    minRatio: EXPOSURE_VISIBLE_THRESHOLD,
    isAlreadyHandled: () => false,
    onExpose: (id) => exposed.push(id),
    timers: clock,
  });

  // 仅露出 20%（< 35%）即使停满 2s 也不得上报
  tracker.handleEntries([{ target: "node-low", id: 201, isIntersecting: true, intersectionRatio: 0.2 }]);
  assert.equal(tracker.pendingCount(), 0);
  clock.advance(2000);
  assert.deepEqual(exposed, []);

  // 先露出 60% 开始计时，400ms 后缩回 20% → 取消计时器，不得上报
  tracker.handleEntries([{ target: "node-shrink", id: 202, isIntersecting: true, intersectionRatio: 0.6 }]);
  assert.equal(tracker.pendingCount(), 1);
  clock.advance(400);
  tracker.handleEntries([{ target: "node-shrink", id: 202, isIntersecting: true, intersectionRatio: 0.2 }]);
  assert.equal(tracker.pendingCount(), 0);
  clock.advance(1000);
  assert.deepEqual(exposed, []);
});

test("createDwellExposureTracker：cancelAll / dispose 清理挂起计时器，且 dispose 后不再接受新事件", () => {
  const clock = makeFakeClock();
  const exposed: number[] = [];
  const unobserved: string[] = [];
  const handled = new Set<number>([305]);
  const tracker = createDwellExposureTracker<string>({
    dwellMs: EXPOSURE_DWELL_MS,
    isAlreadyHandled: (id) => handled.has(id),
    onExpose: (id) => exposed.push(id),
    onStopObserving: (target) => unobserved.push(target),
    timers: clock,
  });

  // 已处理 / 非法 ID 直接跳过并停止观察
  tracker.handleEntries([
    { target: "node-handled", id: 305, isIntersecting: true, intersectionRatio: 0.8 },
    { target: "node-invalid", id: Number.NaN, isIntersecting: true, intersectionRatio: 0.8 },
  ]);
  assert.deepEqual(unobserved, ["node-handled", "node-invalid"]);
  assert.equal(tracker.pendingCount(), 0);

  // cancelAll 取消挂起计时器，之后仍可重新进入并完成上报
  tracker.handleEntries([{ target: "node-cancel", id: 301, isIntersecting: true, intersectionRatio: 0.8 }]);
  clock.advance(300);
  tracker.cancelAll();
  assert.equal(tracker.pendingCount(), 0);
  clock.advance(1000);
  assert.deepEqual(exposed, []);

  tracker.handleEntries([{ target: "node-cancel", id: 301, isIntersecting: true, intersectionRatio: 0.8 }]);
  clock.advance(700);
  assert.deepEqual(exposed, [301]);

  // dispose 后待触发定时器不触发，且后续 handleEntries 静默忽略
  tracker.handleEntries([{ target: "node-dispose", id: 302, isIntersecting: true, intersectionRatio: 0.8 }]);
  clock.advance(400);
  tracker.dispose();
  assert.equal(tracker.pendingCount(), 0);
  clock.advance(1000);
  tracker.handleEntries([{ target: "node-after-dispose", id: 303, isIntersecting: true, intersectionRatio: 0.8 }]);
  clock.advance(1000);
  assert.deepEqual(exposed, [301]);
});
