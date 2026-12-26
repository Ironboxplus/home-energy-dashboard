import { expect, test, type Page } from "@playwright/test";
import { expandShownDay, freezeClockAt, openCameraDetail, shownDay } from "../support/camera-timeline-fixtures";
import { expectCleanLayout } from "../support/layout-audit";
import {
  allocateTestDay,
  DAY_MS,
  HOUR_MS,
  leaveCameraPage,
  loadRealE2eRuntime,
  resetRealCameraTables,
  seedApprovedDay,
  seedLiveStatus,
  seedNarrativeEvents,
  shanghaiDateKey,
  SHANGHAI_TIMEZONE,
  sleep,
  startHeartbeat,
  visitStartsOn,
  type LiveStatusSeed,
  type RealE2eRuntime,
  type Span,
  type TestDay,
} from "../support/real-e2e-env";

/**
 * PLAN_LIVE_NARRATION.md §3.7: today's timeline reacting to the live
 * narrator's own heartbeat -- "正在描述" appearing over a pending visit,
 * turning into a real sentence without losing focus, falling back to the
 * ordinary pending copy when the heartbeat goes stale, and a visit the
 * recording list does not know about yet still showing up.
 *
 * Against the real stack: the visits are real Agent DVR recordings on a past
 * day this test owns (browser clock pinned to 10:00 that day, Asia/Shanghai);
 * the narrator's heartbeat and its sentences are written exactly the way
 * `.11`'s narrator writes them -- real POSTs to the real ingest routes with
 * the real ingest token -- and reach the open page through its own real
 * §3.3 poll (an immediate read when the dialog opens, then every 10 s of
 * real wall-clock time: page.clock.setFixedTime pins `Date` only, never
 * `setInterval`). A change made after the page is open is therefore waited
 * for on the next real poll, never forced; staleness is the server's own
 * verdict on a heartbeat really older than 45 s by its own clock.
 */
test.use({ serviceWorkers: "block", timezoneId: SHANGHAI_TIMEZONE });

/** use-camera-timeline.ts LIVE_POLL_MS: a change made after the dialog opened shows up within one real poll. */
const LIVE_POLL_MS = 10_000;
/** One real poll interval plus the request and render after it. */
const NEXT_POLL_TIMEOUT_MS = LIVE_POLL_MS + 15_000;
/** The live-status route's ONLINE_MAX_AGE_MS, plus a margin. */
const STALE_AFTER_MS = 45_000 + 3_000;
/** See camera-timeline-day.spec.ts: a buffer day no allocateTestDay window covers. */
const PICKED_DAYS_EARLIER = 19;

let runtime: RealE2eRuntime;
let heartbeats: Array<{ stop(): void }> = [];

test.beforeAll(() => {
  runtime = loadRealE2eRuntime();
});

test.beforeEach(async () => {
  await resetRealCameraTables(runtime);
  heartbeats = [];
});

test.afterEach(async ({ page }) => {
  for (const heartbeat of heartbeats) heartbeat.stop();
  await leaveCameraPage(page, runtime);
  await resetRealCameraTables(runtime);
});

/**
 * The live narrator, really heartbeating: one real POST now, then one every
 * 5 s (the real narrator beats every ~10 s; the server's `online` window is
 * 45 s) for as long as the test runs. `seed` is read on every beat, so a test
 * changes what the narrator says by changing what `seed` returns.
 */
async function narratorBeating(seed: () => LiveStatusSeed): Promise<void> {
  const beat = () => seedLiveStatus(runtime, { server: "ready", paused: null, queued: [], backlog: 0, ...seed() });
  await beat();
  heartbeats.push(startHeartbeat(beat, 5_000));
}

/** The narrator is describing `visit` right now. */
function describing(visit: Span): LiveStatusSeed {
  return { current: { start: visit.start, end: visit.end, startedAtMs: Date.now() } };
}

/** Mirrors camera-timeline.tsx's own formatClock in a Shanghai browser -- the focus card's `camera-visit-clock` label. */
function formatClock(ms: number): string {
  return new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false, timeZone: SHANGHAI_TIMEZONE });
}

/** One real recording at 01:00 on a day of this test's own, viewed at 10:00. */
async function oneVisitToday(page: Page, extraStarts: (day: TestDay) => number[] = () => []): Promise<{ day: TestDay; nowMs: number; visit: Span }> {
  const day = await allocateTestDay(runtime);
  const nowMs = await freezeClockAt(page, day, 10, 0);
  const [visit] = await seedApprovedDay(runtime, page.context(), day, [...visitStartsOn(day, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 }), ...extraStarts(day)]);
  return { day, nowMs, visit: visit! };
}

/** Real requests the page sends to `pathname`, observed on the wire (nothing intercepted). */
function recordRequests(page: Page, pathname: string): URL[] {
  const seen: URL[] = [];
  page.on("request", (request) => {
    const url = new URL(request.url());
    if (url.pathname === pathname) seen.push(url);
  });
  return seen;
}

/** The poll's own reads are scoped to today's midnight onwards (the first window read starts days earlier). */
function scopedToToday(urls: readonly URL[], day: TestDay): URL[] {
  return urls.filter((url) => new Date(url.searchParams.get("start") ?? "").getTime() === day.midnightMs);
}

/** zh-CN date as the calendar's `data-day` attribute renders it in a Shanghai browser. */
function calendarDayAttribute(ms: number): string {
  return new Date(ms).toLocaleDateString("zh-CN", { timeZone: SHANGHAI_TIMEZONE });
}

test.describe("camera timeline: live narration", () => {
  test("a pending visit the narrator is describing right now shows 'describing', never the 'not generated yet' text", async ({ page }) => {
    const { visit } = await oneVisitToday(page);
    await narratorBeating(() => describing(visit));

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

  test("the sentence the narrator really writes replaces the skeleton on the next poll, and focus stays on the same visit", async ({ page }) => {
    const { visit } = await oneVisitToday(page);
    let described = false;
    await narratorBeating(() => (described ? { current: null } : describing(visit)));

    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const focus = day.getByTestId("camera-visit-focus");
    await expect(focus).toHaveAttribute("data-index", "0");
    await expect(day.getByTestId("camera-visit-text")).toHaveAttribute("data-state", "describing");

    // The narrator finishes: its sentence goes in through the real ingest route, and its next heartbeat says it is idle.
    await seedNarrativeEvents(runtime, [{ start: visit.start, end: visit.end, summary: "有人经过并停留了一会儿。", confidence: null }]);
    described = true;
    await seedLiveStatus(runtime, { server: "ready", paused: null, current: null, queued: [], backlog: 0 });

    await expect(day.getByTestId("camera-visit-text")).toHaveAttribute("data-state", "described", { timeout: NEXT_POLL_TIMEOUT_MS });
    await expect(day.getByTestId("camera-visit-text")).toContainText("有人经过并停留了一会儿。");
    // Still the same visit, not bumped to a different index by the update.
    await expect(focus).toHaveAttribute("data-index", "0");
  });

  test("a heartbeat really gone stale (online: false by the server's own clock) falls back to the ordinary 'not generated yet' copy", async ({ page }) => {
    test.setTimeout(240_000);
    const { visit } = await oneVisitToday(page);
    // One heartbeat saying it is describing this visit -- then the narrator goes silent.
    await seedLiveStatus(runtime, { server: "ready", paused: null, ...describing(visit), queued: [], backlog: 0 });
    // The route decides staleness from the time it RECEIVED the heartbeat; wait it out for real.
    await sleep(STALE_AFTER_MS);

    await openCameraDetail(page);
    const day = await expandShownDay(page);
    const text = day.getByTestId("camera-visit-text");
    await expect(text).toHaveAttribute("data-state", "pending");
    await expect(text).toContainText("这段录像的描述还没有生成。");
  });

  test("a visit the recording list does not know about yet still renders, from live-status alone", async ({ page }) => {
    const day = await allocateTestDay(runtime);
    const nowMs = await freezeClockAt(page, day, 10, 0);
    // A real credential and the real index, but no recording on this day at all.
    await seedApprovedDay(runtime, page.context(), day, []);
    const notYetIndexed = { start: nowMs - 30 * 60_000, end: nowMs - 30 * 60_000 + 20_000 };
    await narratorBeating(() => describing(notYetIndexed));

    await openCameraDetail(page);
    const shown = shownDay(page);
    await expect(shown.getByTestId("camera-day-coverage")).toHaveText("已录制 0.0%");
    const expanded = await expandShownDay(page);
    await expect(expanded.getByTestId("camera-visit-text")).toHaveAttribute("data-state", "describing");
  });

  // §3.3 polls "while today is the newest LOADED day": paging back to 昨天/前天
  // inside the loaded window keeps today loaded and the poll running, by
  // design. What stops it is a window that no longer reaches today -- a week
  // picked from the calendar. The status pill's own Qwen/YOLO heartbeat read
  // (use-camera-pipeline-status.ts) is not the timeline's and goes on whatever
  // day is shown, so live-status reads are not counted here; today's events
  // and marks reads are the timeline poll's alone.
  test("an earlier week picked from the calendar stops today's live poll, over a whole real poll interval", async ({ page }) => {
    let pickedMs = 0;
    const { day } = await oneVisitToday(page, (testDay) => {
      pickedMs = testDay.midnightMs - PICKED_DAYS_EARLIER * DAY_MS + 9 * HOUR_MS;
      return [pickedMs];
    });
    await narratorBeating(() => ({ current: null }));
    const events = recordRequests(page, "/api/v1/camera/narrative/events");
    const marks = recordRequests(page, "/api/v1/camera/detections");

    await openCameraDetail(page);
    // The poll is really running on today: its immediate read, then at least one real interval tick.
    await expect.poll(() => scopedToToday(events, day).length, { timeout: NEXT_POLL_TIMEOUT_MS }).toBeGreaterThanOrEqual(2);
    await expect.poll(() => scopedToToday(marks, day).length).toBeGreaterThanOrEqual(2);

    await page.getByTestId("camera-day-pager").getByTestId("camera-day-calendar").click();
    const sheet = page.getByTestId("camera-day-calendar-sheet");
    await expect(sheet).toBeVisible();
    if (shanghaiDateKey(pickedMs).slice(0, 7) !== day.dateKey.slice(0, 7)) await sheet.locator(".rdp-button_previous").click();
    const pickedDay = sheet.locator(`[data-day="${calendarDayAttribute(pickedMs)}"]`);
    await expect(pickedDay).toBeEnabled({ timeout: 20_000 });
    await pickedDay.click();
    await expect(sheet).toHaveCount(0);
    await expect(shownDay(page)).toHaveCount(1);
    await expect(shownDay(page).getByTestId("camera-day-label")).not.toHaveText(/今天|昨天|前天/);

    const eventsAfterNavigating = scopedToToday(events, day).length;
    const marksAfterNavigating = scopedToToday(marks, day).length;
    await page.waitForTimeout(LIVE_POLL_MS + 2_000);
    expect(scopedToToday(events, day).length, "today's narrative/events poll kept running on an earlier week").toBe(eventsAfterNavigating);
    expect(scopedToToday(marks, day).length, "today's marks poll kept running on an earlier week").toBe(marksAfterNavigating);
  });

  test("focus follows a newly arrived visit when it was already on the newest one (defect #8)", async ({ page }) => {
    const day = await allocateTestDay(runtime);
    await freezeClockAt(page, day, 10, 0);
    const starts = visitStartsOn(day, { count: 2, spacingMinutes: 30, firstOffsetMinutes: 60 });
    const [, newest] = await seedApprovedDay(runtime, page.context(), day, starts);
    let arriving: Span | null = null;
    await narratorBeating(() => (arriving ? describing(arriving) : { current: null }));

    await openCameraDetail(page);
    const shown = await expandShownDay(page);
    const focus = shown.getByTestId("camera-visit-focus");
    // Mounts on the newest visit by default (index 1 of 2).
    await expect(focus).toHaveAttribute("data-index", "1");
    await expect(shown.getByTestId("camera-visit-clock")).toHaveText(formatClock(newest!.start));

    // A new recording really lands: Agent DVR reports it and the server's index lists it; the narrator's
    // next heartbeat names it, which is what makes the page's own poll re-read the recordings.
    const brandNewStart = visitStartsOn(day, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 150 })[0]!;
    const all = await seedApprovedDay(runtime, page.context(), day, [...starts, brandNewStart]);
    const brandNew = all[2]!;
    arriving = brandNew;
    await seedLiveStatus(runtime, { server: "ready", paused: null, ...describing(brandNew), queued: [], backlog: 0 });

    await expect(focus).toHaveAttribute("data-index", "2", { timeout: NEXT_POLL_TIMEOUT_MS });
    // The visit-focus slide transition briefly mounts both the outgoing and
    // incoming card (AnimatePresence mode="popLayout"): wait for only one
    // clock label to remain before reading its text.
    const clock = shown.getByTestId("camera-visit-clock");
    await expect(clock).toHaveCount(1);
    await expect(clock).toHaveText(formatClock(brandNew.start));
    await expect(focus.getByTestId("camera-visit-position")).toHaveText("第 3 段 / 共 3 段");
  });

  test("focus stays on an older visit when a new one arrives (defect #8)", async ({ page }) => {
    const day = await allocateTestDay(runtime);
    await freezeClockAt(page, day, 10, 0);
    const starts = visitStartsOn(day, { count: 2, spacingMinutes: 30, firstOffsetMinutes: 60 });
    const [older] = await seedApprovedDay(runtime, page.context(), day, starts);
    let arriving: Span | null = null;
    await narratorBeating(() => (arriving ? describing(arriving) : { current: null }));

    await openCameraDetail(page);
    const shown = await expandShownDay(page);
    const focus = shown.getByTestId("camera-visit-focus");
    await expect(focus).toHaveAttribute("data-index", "1");

    // Step back to the older visit.
    const clock = shown.getByTestId("camera-visit-clock");
    await shown.getByTestId("camera-visit-previous").click();
    await expect(focus).toHaveAttribute("data-index", "0");
    await expect(clock).toHaveCount(1);
    await expect(clock).toHaveText(formatClock(older!.start));

    const brandNewStart = visitStartsOn(day, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 150 })[0]!;
    const all = await seedApprovedDay(runtime, page.context(), day, [...starts, brandNewStart]);
    const brandNew = all[2]!;
    arriving = brandNew;
    await seedLiveStatus(runtime, { server: "ready", paused: null, ...describing(brandNew), queued: [], backlog: 0 });

    // The new visit really reaches the page on the next poll: the day now counts three...
    await expect(focus.getByTestId("camera-visit-position")).toHaveText("第 1 段 / 共 3 段", { timeout: NEXT_POLL_TIMEOUT_MS });
    // ...and focus is still the same visit (the older one), not bumped forward
    // or back to the newest -- neither its index nor its displayed clock changed.
    await expect(focus).toHaveAttribute("data-index", "0");
    await expect(clock).toHaveCount(1);
    await expect(clock).toHaveText(formatClock(older!.start));
  });

  test("360px: the describing skeleton and its icon do not overlap anything else in the focus card", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    const { visit } = await oneVisitToday(page);
    await narratorBeating(() => describing(visit));

    await openCameraDetail(page);
    const day = await expandShownDay(page);
    await expect(day.getByTestId("camera-visit-text")).toHaveAttribute("data-state", "describing");
    await expectCleanLayout(page.getByTestId("camera-timeline"), "describing, 360px");
  });
});
