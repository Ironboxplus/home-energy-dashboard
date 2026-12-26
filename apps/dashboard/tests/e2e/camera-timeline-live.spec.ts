import { expect, test, type Page } from "@playwright/test";
import {
  expandShownDay,
  freezeClockAt,
  openCameraDetail,
  shownDay,
  stubAllowedAccess,
  stubDailyNarrative,
  stubDataSignalUnavailable,
  stubLiveEvents,
  stubLiveRecordings,
  stubLiveStatus,
  stubRecordings,
  visitsToday,
} from "../support/camera-timeline-fixtures";
import { expectCleanLayout } from "../support/layout-audit";

/**
 * PLAN_LIVE_NARRATION.md §3.7: today's timeline reacting to the live
 * narrator's own heartbeat -- "正在描述" appearing over a pending visit,
 * turning into a real sentence without losing focus, falling back to the
 * ordinary pending copy when the heartbeat goes stale, and a visit the
 * recording list does not know about yet still showing up.
 *
 * §3.3's 10s poll runs on real wall-clock timers (page.clock.setFixedTime
 * only fakes `Date`/`new Date()`, never `setInterval` -- see
 * camera-timeline-fixtures.ts's own note on why `install()` is avoided
 * here), so tests that need a SECOND poll force it deterministically by
 * toggling `document.visibilityState` rather than waiting out the real
 * interval: the hook's own visibilitychange handler polls immediately on
 * regaining visibility (§3.3's own condition 1).
 */
test.use({ serviceWorkers: "block" });

async function forceImmediatePoll(page: Page) {
  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { value: "hidden", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
    Object.defineProperty(document, "visibilityState", { value: "visible", configurable: true });
    document.dispatchEvent(new Event("visibilitychange"));
  });
}

function isoRange(span: { readonly start: number; readonly end: number }) {
  return { visit_start: new Date(span.start).toISOString(), visit_end: new Date(span.end).toISOString() };
}

/** Mirrors camera-timeline.tsx's own formatClock -- the focus card's
 * `camera-visit-clock` label, which the two focus-tracking specs below use
 * to confirm WHICH visit is focused, not just which array index. */
function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

const ONLINE_HEARTBEAT = { object_id: 2, server: "ready" as const, paused: null, backlog: 0 };

test.describe("camera timeline: live narration", () => {
  test("a pending visit the narrator is describing right now shows 'describing', never the 'not generated yet' text", async ({ page }) => {
    const nowMs = await freezeClockAt(page, 10, 0);
    const [visit] = visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 });
    await stubAllowedAccess(page);
    await stubDailyNarrative(page);
    await stubRecordings(page, nowMs, [visit!]);
    await stubDataSignalUnavailable(page);
    await stubLiveEvents(page, () => []);
    await stubLiveStatus(page, () => ({
      status: { ...ONLINE_HEARTBEAT, updated_at: new Date().toISOString(), current: { ...isoRange(visit!), started_at: new Date().toISOString() }, queued: [] },
      online: true,
    }));

    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const text = day.getByTestId("camera-visit-text");
    await expect(text).toHaveAttribute("data-state", "describing");
    await expect(text).toHaveAttribute("aria-label", "正在生成描述");
    await expect(text).not.toContainText("这段录像的描述还没有生成");
    // §3.5's density-strip pulse: the block for this visit carries the
    // live-state marker the strip pulses on.
    await expect(day.getByTestId("camera-timeline-density").locator('[data-live-state="describing"]')).toHaveCount(1);
  });

  test("the next poll's described row replaces the skeleton, and focus stays on the same visit", async ({ page }) => {
    const nowMs = await freezeClockAt(page, 10, 0);
    const [visit] = visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 });
    await stubAllowedAccess(page);
    await stubDailyNarrative(page);
    await stubRecordings(page, nowMs, [visit!]);
    await stubDataSignalUnavailable(page);

    let described = false;
    await stubLiveEvents(page, () =>
      described
        ? [{
            object_id: 2,
            event_start: new Date(visit!.start).toISOString(),
            event_end: new Date(visit!.end).toISOString(),
            summary: "有人经过并停留了一会儿。",
            confidence: null,
            thumbnail_filename: null,
            model_version: "live-test",
            generated_at: new Date().toISOString(),
          }]
        : []);
    await stubLiveStatus(page, () => ({
      status: {
        ...ONLINE_HEARTBEAT,
        updated_at: new Date().toISOString(),
        current: described ? null : { ...isoRange(visit!), started_at: new Date().toISOString() },
        queued: [],
      },
      online: true,
    }));

    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const focus = day.getByTestId("camera-visit-focus");
    await expect(focus).toHaveAttribute("data-index", "0");
    await expect(day.getByTestId("camera-visit-text")).toHaveAttribute("data-state", "describing");

    described = true;
    await forceImmediatePoll(page);

    await expect(day.getByTestId("camera-visit-text")).toHaveAttribute("data-state", "described");
    await expect(day.getByTestId("camera-visit-text")).toContainText("有人经过并停留了一会儿。");
    // Still the same visit, not bumped to a different index by the update.
    await expect(focus).toHaveAttribute("data-index", "0");
  });

  test("a stale heartbeat (online: false) falls back to the ordinary 'not generated yet' copy", async ({ page }) => {
    const nowMs = await freezeClockAt(page, 10, 0);
    const [visit] = visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 });
    await stubAllowedAccess(page);
    await stubDailyNarrative(page);
    await stubRecordings(page, nowMs, [visit!]);
    await stubDataSignalUnavailable(page);
    await stubLiveEvents(page, () => []);
    await stubLiveStatus(page, () => ({
      status: { ...ONLINE_HEARTBEAT, updated_at: new Date(nowMs - 5 * 60_000).toISOString(), current: { ...isoRange(visit!), started_at: new Date(nowMs - 5 * 60_000).toISOString() }, queued: [] },
      // The route itself decides staleness from its own clock; this spec
      // stubs the client-facing shape directly, so `online: false` here IS
      // that decision already made -- exactly what a real stale heartbeat
      // looks like once it crosses the 45s threshold server-side.
      online: false,
    }));

    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const text = day.getByTestId("camera-visit-text");
    await expect(text).toHaveAttribute("data-state", "pending");
    await expect(text).toContainText("这段录像的描述还没有生成。");
  });

  test("a visit the recording list does not know about yet still renders, from live-status alone", async ({ page }) => {
    const nowMs = await freezeClockAt(page, 10, 0);
    const notYetIndexed = { start: nowMs - 30 * 60_000, end: nowMs - 30 * 60_000 + 20_000 };
    await stubAllowedAccess(page);
    await stubDailyNarrative(page);
    await stubRecordings(page, nowMs, []);
    await stubDataSignalUnavailable(page);
    await stubLiveEvents(page, () => []);
    await stubLiveStatus(page, () => ({
      status: { ...ONLINE_HEARTBEAT, updated_at: new Date().toISOString(), current: { ...isoRange(notYetIndexed), started_at: new Date().toISOString() }, queued: [] },
      online: true,
    }));

    await openCameraDetail(page);
    const day = shownDay(page);
    await expect(day.getByTestId("camera-day-coverage")).toHaveText("已录制 0.0%");
    const expanded = await expandShownDay(page);
    await expect(expanded.getByTestId("camera-visit-text")).toHaveAttribute("data-state", "describing");
  });

  test("viewing yesterday polls neither narrative/events nor live-status", async ({ page }) => {
    const nowMs = await freezeClockAt(page, 10, 0);
    const [visit] = visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 });
    await stubAllowedAccess(page);
    await stubDailyNarrative(page);
    await stubRecordings(page, nowMs, [visit!]);
    await stubDataSignalUnavailable(page);
    const events = await stubLiveEvents(page, () => []);
    const liveStatus = await stubLiveStatus(page, () => ({ status: null, online: false }));

    await openCameraDetail(page);
    await expect.poll(() => events.count()).toBeGreaterThan(0);
    await expect.poll(() => liveStatus.count()).toBeGreaterThan(0);

    await page.getByTestId("camera-day-pager").getByTestId("camera-day-older").click();
    // The day switch slides (~300ms): wait for the outgoing "today" card to
    // leave the DOM before asserting the label, same as
    // camera-timeline-day.spec.ts's own `settled` helper.
    await expect(shownDay(page)).toHaveCount(1);
    await expect(shownDay(page).getByTestId("camera-day-label")).toHaveText("昨天");
    const eventsAfterNavigating = events.count();
    const liveStatusAfterNavigating = liveStatus.count();
    await page.waitForTimeout(1_000);
    expect(events.count()).toBe(eventsAfterNavigating);
    expect(liveStatus.count()).toBe(liveStatusAfterNavigating);
  });

  test("focus follows a newly arrived visit when it was already on the newest one (defect #8)", async ({ page }) => {
    const nowMs = await freezeClockAt(page, 10, 0);
    const [older, newest] = visitsToday(nowMs, { count: 2, spacingMinutes: 30, firstOffsetMinutes: 60 });
    let segments = [older!, newest!];
    await stubAllowedAccess(page);
    await stubDailyNarrative(page);
    await stubLiveRecordings(page, nowMs, () => segments);
    await stubDataSignalUnavailable(page);
    await stubLiveEvents(page, () => []);
    await stubLiveStatus(page, () => ({ status: { ...ONLINE_HEARTBEAT, updated_at: new Date().toISOString(), current: null, queued: [] }, online: true }));

    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const focus = day.getByTestId("camera-visit-focus");
    // Mounts on the newest visit by default (index 1 of 2).
    await expect(focus).toHaveAttribute("data-index", "1");
    await expect(day.getByTestId("camera-visit-clock")).toHaveText(formatClock(newest!.start));

    const brandNew = visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 150 })[0]!;
    segments = [older!, newest!, brandNew];
    await forceImmediatePoll(page);

    await expect(focus).toHaveAttribute("data-index", "2");
    // The visit-focus slide transition briefly mounts both the outgoing and
    // incoming card (AnimatePresence mode="popLayout"): wait for only one
    // clock label to remain before reading its text.
    const clock = day.getByTestId("camera-visit-clock");
    await expect(clock).toHaveCount(1);
    await expect(clock).toHaveText(formatClock(brandNew.start));
  });

  test("focus stays on an older visit when a new one arrives (defect #8)", async ({ page }) => {
    const nowMs = await freezeClockAt(page, 10, 0);
    const [older, newest] = visitsToday(nowMs, { count: 2, spacingMinutes: 30, firstOffsetMinutes: 60 });
    let segments = [older!, newest!];
    await stubAllowedAccess(page);
    await stubDailyNarrative(page);
    await stubLiveRecordings(page, nowMs, () => segments);
    await stubDataSignalUnavailable(page);
    await stubLiveEvents(page, () => []);
    await stubLiveStatus(page, () => ({ status: { ...ONLINE_HEARTBEAT, updated_at: new Date().toISOString(), current: null, queued: [] }, online: true }));

    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const focus = day.getByTestId("camera-visit-focus");
    await expect(focus).toHaveAttribute("data-index", "1");

    // Step back to the older visit.
    const clock = day.getByTestId("camera-visit-clock");
    await day.getByTestId("camera-visit-previous").click();
    await expect(focus).toHaveAttribute("data-index", "0");
    await expect(clock).toHaveCount(1);
    await expect(clock).toHaveText(formatClock(older!.start));

    const brandNew = visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 150 })[0]!;
    segments = [older!, newest!, brandNew];
    await forceImmediatePoll(page);

    // Still the same visit (the older one), not bumped forward or back to
    // the newest -- neither its index nor its displayed clock changed.
    await expect(focus).toHaveAttribute("data-index", "0");
    await expect(clock).toHaveCount(1);
    await expect(clock).toHaveText(formatClock(older!.start));
  });

  test("360px: the describing skeleton and its icon do not overlap anything else in the focus card", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    const nowMs = await freezeClockAt(page, 10, 0);
    const [visit] = visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 });
    await stubAllowedAccess(page);
    await stubDailyNarrative(page);
    await stubRecordings(page, nowMs, [visit!]);
    await stubDataSignalUnavailable(page);
    await stubLiveEvents(page, () => []);
    await stubLiveStatus(page, () => ({
      status: { ...ONLINE_HEARTBEAT, updated_at: new Date().toISOString(), current: { ...isoRange(visit!), started_at: new Date().toISOString() }, queued: [] },
      online: true,
    }));

    await openCameraDetail(page);
    const day = await expandShownDay(page);
    await expect(day.getByTestId("camera-visit-text")).toHaveAttribute("data-state", "describing");
    await expectCleanLayout(page.getByTestId("camera-timeline"), "describing, 360px");
  });
});
