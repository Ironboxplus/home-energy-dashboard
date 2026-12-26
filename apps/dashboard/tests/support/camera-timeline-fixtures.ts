import { expect, type Locator, type Page } from "@playwright/test";

/**
 * Route stubs and navigation shared by the camera timeline specs. Every spec
 * using these must also `test.use({ serviceWorkers: "block" })`: sw.js
 * re-issues /api/ requests from the worker, where page.route() cannot see
 * them.
 */

export type Span = { readonly start: number; readonly end: number };

export async function stubAllowedAccess(page: Page) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/access",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
  );
}

export async function stubDailyNarrative(page: Page, narrative: { status: string; summary: string } | null = null) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/daily",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ narrative }) }),
  );
}

export async function stubNoEvents(page: Page) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/events",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ events: [] }) }),
  );
}

/** One described narrative row per visit, so each visit reads "described". */
export async function stubDescribedEvents(page: Page, visits: readonly Span[], summary: (index: number) => string = (index) => `第 ${index + 1} 次来访经过。`) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/events",
    (route) =>
      route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          events: visits.map((visit, index) => ({
            object_id: 2,
            event_start: new Date(visit.start).toISOString(),
            event_end: new Date(visit.end).toISOString(),
            summary: summary(index),
            confidence: 0.8,
            thumbnail_filename: null,
            model_version: "test-v1",
            generated_at: new Date(visit.end).toISOString(),
          })),
        }),
      }),
  );
}

/** The exact complement of `segments` inside the range, as the server sends it. */
function computeGaps(rangeStartMs: number, rangeEndMs: number, segments: readonly Span[]): Span[] {
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const gaps: Span[] = [];
  let cursor = rangeStartMs;
  for (const segment of sorted) {
    if (segment.start > cursor) gaps.push({ start: cursor, end: segment.start });
    cursor = Math.max(cursor, segment.end);
  }
  if (cursor < rangeEndMs) gaps.push({ start: cursor, end: rangeEndMs });
  return gaps;
}

/**
 * Answers every recordings read with `segments`, tiled with gaps over a wide
 * window so each day reads only recorded/quiet, never unknown.
 */
export async function stubRecordings(page: Page, nowMs: number, segments: readonly Span[]) {
  const rangeStart = nowMs - 10 * 24 * 3600_000;
  const gaps = computeGaps(rangeStart, nowMs, segments);
  await page.route(
    (url) => url.pathname === "/api/v1/camera/recordings",
    (route) => {
      const url = new URL(route.request().url());
      if (url.searchParams.get("view") === "days") {
        const start = Date.parse(url.searchParams.get("start")!);
        const end = Date.parse(url.searchParams.get("end")!);
        const dates = [...new Set(segments.filter(segment => segment.start >= start && segment.start < end && segment.end > segment.start).map(segment => new Date(segment.start + 8 * 3600_000).toISOString().slice(0, 10)))];
        return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ object_id: 2, dates }) });
      }
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          object_id: 2,
          range: { start: new Date(rangeStart).toISOString(), end: new Date(nowMs).toISOString() },
          segments: segments.map((segment) => ({ start: new Date(segment.start).toISOString(), end: new Date(segment.end).toISOString(), contains_alert: false, contains_ai_alert: false })),
          gaps: gaps.map((gap) => ({ start: new Date(gap.start).toISOString(), end: new Date(gap.end).toISOString() })),
          indexed_from: new Date(nowMs - 30 * 24 * 3600_000).toISOString(),
        }),
      });
    },
  );
}

export async function stubRecordingsUnavailable(page: Page) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/recordings",
    (route) => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "internal_error", message: "暂时无法读取摄像头录像索引。" } }) }),
  );
}

/**
 * The day's data connection refused at signalling. No harness here runs a
 * go2rtc, so every ordinary spec pins this
 * down explicitly rather than depending on an unreachable upstream timing out.
 */
/**
 * Like `stubDescribedEvents`/`stubNoEvents`, but the response is computed
 * fresh on every request by calling `provideEvents()` -- what the live
 * narrator specs need, since PLAN_LIVE_NARRATION.md §3.3's 10s poll is
 * exactly what lets a visit change from pending to described while the page
 * stays open, and a static `route.fulfill` cannot express that.
 */
/**
 * Like `stubRecordings`, but re-computed fresh on every request from
 * `provideSegments()` -- what a "focus follows a newly arrived visit" spec
 * needs: the recordings read is on the same LIVE_POLL_MS poll as
 * narrative/events and live-status (use-camera-timeline.ts), so a new visit
 * can appear here too, not only through live-status's own `current`/`queued`.
 */
export async function stubLiveRecordings(page: Page, nowMs: number, provideSegments: () => readonly Span[]): Promise<{ count: () => number }> {
  let count = 0;
  const rangeStart = nowMs - 10 * 24 * 3600_000;
  await page.route(
    (url) => url.pathname === "/api/v1/camera/recordings",
    (route) => {
      count += 1;
      const segments = provideSegments();
      const gaps = computeGaps(rangeStart, nowMs, segments);
      return route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          object_id: 2,
          range: { start: new Date(rangeStart).toISOString(), end: new Date(nowMs).toISOString() },
          segments: segments.map((segment) => ({ start: new Date(segment.start).toISOString(), end: new Date(segment.end).toISOString(), contains_alert: false, contains_ai_alert: false })),
          gaps: gaps.map((gap) => ({ start: new Date(gap.start).toISOString(), end: new Date(gap.end).toISOString() })),
          indexed_from: new Date(nowMs - 30 * 24 * 3600_000).toISOString(),
        }),
      });
    },
  );
  return { count: () => count };
}

export async function stubLiveEvents(page: Page, provideEvents: () => readonly Record<string, unknown>[]): Promise<{ count: () => number }> {
  let count = 0;
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/events",
    (route) => {
      count += 1;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ events: provideEvents() }) });
    },
  );
  return { count: () => count };
}

/**
 * PLAN_LIVE_NARRATION.md §3.2/§3.3: the live narrator's own heartbeat.
 * `provideStatus` is called fresh per request for the same reason
 * `stubLiveEvents` is -- a spec drives the narrator through several states
 * (describing -> described, online -> stale) across the 10s poll.
 */
export async function stubLiveStatus(page: Page, provideStatus: () => { status: unknown; online: boolean }): Promise<{ count: () => number }> {
  let count = 0;
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/live-status",
    (route) => {
      count += 1;
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(provideStatus()) });
    },
  );
  return { count: () => count };
}

export async function stubDataSignalUnavailable(page: Page): Promise<{ count: () => number }> {
  let count = 0;
  await page.route(
    (url) => url.pathname === "/api/v1/camera/data/signal",
    (route) => {
      count += 1;
      return route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。" } }) });
    },
  );
  return { count: () => count };
}

/** `count` short visits today, `spacingMinutes` apart from `firstOffsetMinutes` after midnight. */
export function visitsToday(nowMs: number, options: { count: number; spacingMinutes: number; firstOffsetMinutes: number }): Span[] {
  const midnight = new Date(nowMs);
  midnight.setHours(0, 0, 0, 0);
  return Array.from({ length: options.count }, (_, index) => {
    const start = midnight.getTime() + (options.firstOffsetMinutes + index * options.spacingMinutes) * 60_000;
    return { start, end: start + 20_000 };
  });
}

/**
 * Pins "now" to a local time today before navigation. setFixedTime, not
 * install: install also fakes timers and requestAnimationFrame, which leaves
 * every motion exit animation (day and visit switches) frozen half-way and
 * the outgoing card in the DOM forever.
 */
export async function freezeClockAt(page: Page, hours: number, minutes: number): Promise<number> {
  const now = new Date();
  now.setHours(hours, minutes, 0, 0);
  await page.clock.setFixedTime(now);
  return now.getTime();
}

export async function openCameraDetail(page: Page): Promise<void> {
  await page.goto("/");
  // SSR controls can appear before their client handlers during a cold build.
  await page.waitForFunction(() => {
    const button = document.querySelector('button[aria-label="打开家里摄像头详情"]');
    return button && Object.keys(button).some((key) => key.startsWith("__reactProps$"));
  });
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
}

/** The one day card on screen. */
export function shownDay(page: Page): Locator {
  return page.getByTestId("camera-timeline").locator('section[data-testid^="camera-day-2"]');
}

/** The day is always open now (camera-timeline-days.ts); this only waits for it. */
export async function expandShownDay(page: Page): Promise<Locator> {
  const day = shownDay(page);
  await expect(day).toHaveCount(1);
  return day;
}

/** Everything the camera timeline needs for an ordinary approved day with `visits`. */
export async function stubApprovedDay(page: Page, nowMs: number, visits: readonly Span[], options: { described?: boolean } = {}) {
  await stubAllowedAccess(page);
  await stubDailyNarrative(page);
  if (options.described) await stubDescribedEvents(page, visits);
  else await stubNoEvents(page);
  await stubRecordings(page, nowMs, visits);
  await stubDataSignalUnavailable(page);
}

/** A mark as the browser reads it (no file name). 10 s long, its best frame in the middle. */
export type StubMark = { start: string; end: string; instant: string; patterns: string[]; reason: string; confidence: number };

/** A mark inside `visit`: 2 s after its start, 10 s long; a tap on it starts the player 3 s before its instant. */
export function markIn(visit: Span, reason = "有人出现"): StubMark {
  const start = visit.start + 2_000;
  return { start: new Date(start).toISOString(), end: new Date(start + 10_000).toISOString(), instant: new Date(start + 5_000).toISOString(), patterns: ["person"], reason, confidence: 0.9 };
}

export async function stubDetections(page: Page, marks: readonly StubMark[]) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/detections",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ marks }) }),
  );
}

/** The YOLO marker's heartbeat; `provide` is called per request so a spec can change it. */
export async function stubDetectionStatus(page: Page, provide: () => { status: unknown; online: boolean }) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/detections/status",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(provide()) }),
  );
}

export function runningDetectionStatus(nowMs: number) {
  return { status: { object_id: 2, updated_at: new Date(nowMs).toISOString(), state: "running", paused_reason: null, mode: "head", backlog: { oldest_instant: null, remaining: 0 }, fps: 2, realtime_x: 3.1 }, online: true };
}

/** The new-mark feed: one snapshot with `marks`. The browser reconnects when the body ends and the page de-duplicates, which is also what a real reconnect does. */
export async function stubDetectionStream(page: Page, marks: readonly StubMark[]) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/detections/stream",
    (route) => route.fulfill({ status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store" }, body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify({ marks })}\n\n` }),
  );
}

/** Qwen's request feed, counting how often it is opened: nothing should open it while the status sheet is closed. */
export async function stubNarrativeStream(page: Page): Promise<{ count: () => number }> {
  let count = 0;
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/live-stream",
    (route) => {
      count += 1;
      return route.fulfill({ status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-store" }, body: `retry: 60000\nevent: snapshot\ndata: ${JSON.stringify({ run_id: "e2e", received_at: null, requests: [] })}\n\n` });
    },
  );
  return { count: () => count };
}

/** The recorder's own state, which the status pill reads first; every Qwen/YOLO read waits for it to say this device may see the camera. */
export async function stubCameraStatus(page: Page, nowMs: number) {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/status",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ checkedAt: new Date(nowMs).toISOString(), device: { connected: true, online: true, recording: false, detected: false, width: 2560, height: 1440 } }) }),
  );
}
