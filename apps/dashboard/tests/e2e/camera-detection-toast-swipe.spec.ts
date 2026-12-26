import { expect, test, type Page } from "@playwright/test";
import { groupSegmentsIntoVisits } from "../../src/domain/camera/visit-grouping";
import { openCameraDetail, shownDay } from "../support/camera-timeline-fixtures";
import {
  DAY_MS,
  fetchRecordedSegments,
  leaveCameraPage,
  loadRealE2eRuntime,
  markIn,
  resetRealCameraTables,
  seedApprovedDay,
  seedDetections,
  shanghaiMidnight,
  SHANGHAI_TIMEZONE,
  sleep,
  testDay,
  type DetectionMarkSeed,
  type RealE2eRuntime,
  type Span,
} from "../support/real-e2e-env";

// "有人出现" toasts (user, 2026-10-31: "应该是可以左滑删除的"): a swipe to the left dismisses one, a tap still jumps to the
// moment. A touch-capable page.
//
// Against the real stack, end to end: the page opens its real EventSource to /api/v1/camera/detections/stream, and only
// THEN the YOLO marker's real write -- PUT /api/v1/camera/detections with the real ingest token -- lands two new marks.
// The server's own hub pushes them down that open stream as `mark` events and the toasts rise from those. Nothing in the
// page or in Node is intercepted.
//
// The server pushes a mark only if it started within ITS OWN last ten minutes (CAMERA_DETECTION_FRESH_WINDOW_SECONDS,
// default 600, which the real stack leaves alone), so these visits are real recordings from the last few real minutes of
// today and the browser's clock is not pinned: a past test day could never raise a toast.
test.use({ serviceWorkers: "block", hasTouch: true, viewport: { width: 360, height: 780 }, timezoneId: SHANGHAI_TIMEZONE });

const DETECTION_STREAM_PATH = "/api/v1/camera/detections/stream";
const MINUTE_MS = 60_000;
/**
 * Two visits, starting this long before the current whole minute. Six minutes
 * apart, so with 20 s recordings the quiet gap between them (5:40) is wider
 * than visit-grouping.ts's VISIT_GROUPING_TOLERANCE_MS (5 min) and the real
 * grouping keeps them two separate visits -- one and two minutes apart they
 * were merged into one visit and the second toast's tap jumped to the first's
 * start (CI trace). The older one is at most ~8 minutes old when its mark is
 * written, still inside the server's 10-minute push window.
 */
const VISIT_STARTS_BEFORE_MINUTE_MS = [7 * MINUTE_MS, 1 * MINUTE_MS] as const;
/** Visits and marks must all be on today: no toast run straddles Shanghai midnight. */
const SAFE_AFTER_MIDNIGHT_MS = 10 * MINUTE_MS;

let runtime: RealE2eRuntime;

test.beforeAll(() => {
  runtime = loadRealE2eRuntime();
});

test.beforeEach(async () => {
  await resetRealCameraTables(runtime);
});

test.afterEach(async ({ page }) => {
  await leaveCameraPage(page, runtime);
  await resetRealCameraTables(runtime);
});

/**
 * The start of the visit the real page shows `instant` in: the server's own segments over the timeline's first window
 * (today and the two days before, as use-camera-timeline.ts reads it), grouped by the real visit-grouping.ts rule. The
 * server's recordings index only ever adds rows, so an earlier test in this file that ran a minute earlier left its own
 * recordings beside this test's -- the visit a tap opens is whatever the real rule makes of all of them, never assumed.
 */
async function serverVisitStartContaining(instant: number): Promise<number> {
  const midnight = shanghaiMidnight(instant);
  const segments = await fetchRecordedSegments(runtime, midnight - 2 * DAY_MS, Date.now());
  const visit = groupSegmentsIntoVisits(segments).find((candidate) => candidate.start <= instant && instant <= candidate.end);
  if (!visit) throw new Error(`no server-listed visit contains ${new Date(instant).toISOString()}`);
  return visit.start;
}

/**
 * Two real recordings from the last few real minutes (whole-minute starts, so a later test that lands on the same
 * minute simply names the same recording the server already lists), the browser holding a real credential, and the page
 * open with its real toast stream connected -- with no mark written yet. Then the marker's real write, and the two
 * toasts its push raises.
 */
async function openWithToasts(page: Page): Promise<{ visits: Span[]; marks: DetectionMarkSeed[] }> {
  const sinceMidnight = Date.now() - shanghaiMidnight(Date.now());
  if (sinceMidnight < SAFE_AFTER_MIDNIGHT_MS) {
    test.setTimeout(test.info().timeout + SAFE_AFTER_MIDNIGHT_MS);
    await sleep(SAFE_AFTER_MIDNIGHT_MS - sinceMidnight);
  }
  const minute = Math.floor(Date.now() / MINUTE_MS) * MINUTE_MS;
  const visits = await seedApprovedDay(runtime, page.context(), testDay(0), VISIT_STARTS_BEFORE_MINUTE_MS.map((before) => minute - before));
  const marks = [markIn(visits[0]!, "有人出现"), markIn(visits[1]!, "夜间有人")];

  // The response event fires on the stream's headers; by then the server has already subscribed this page to its hub.
  const streamOpen = page.waitForResponse((response) => new URL(response.url()).pathname === DETECTION_STREAM_PATH && response.status() === 200);
  await openCameraDetail(page);
  await streamOpen;
  // The opening snapshot is empty (no mark exists yet): no toast before the write.
  await expect(page.getByTestId("camera-detection-toast")).toHaveCount(0);

  // The YOLO marker writes today's marks; both are new and fresh, so the server pushes each down the open stream.
  await seedDetections(runtime, shanghaiMidnight(marks[0]!.start), marks);
  await expect(page.getByTestId("camera-detection-toast")).toHaveCount(2);
  return { visits, marks };
}

/** A real finger: touchStart, a few touchMoves, touchEnd, through the browser's own input pipeline. */
async function swipe(page: Page, from: { x: number; y: number }, dx: number) {
  const client = await page.context().newCDPSession(page);
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
  for (let step = 1; step <= 6; step += 1) {
    await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + (dx * step) / 6, y: from.y }] });
  }
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await client.detach();
}

const center = async (page: Page, index: number) => {
  const box = await page.getByTestId("camera-detection-toast").nth(index).boundingBox();
  if (!box) throw new Error("no toast box");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test("a swipe to the left dismisses that toast and leaves the other", async ({ page }) => {
  await openWithToasts(page);
  const toasts = page.getByTestId("camera-detection-toast");
  const survivor = await toasts.nth(1).innerText();
  await swipe(page, await center(page, 0), -200);
  await expect(toasts).toHaveCount(1);
  expect(await toasts.first().innerText()).toBe(survivor);
  expect(await page.getByTestId("camera-playback").count(), "a swipe is not a tap").toBe(0);
});

test("a swipe to the right does not dismiss, and a short drag springs back", async ({ page }) => {
  await openWithToasts(page);
  const toasts = page.getByTestId("camera-detection-toast");
  await swipe(page, await center(page, 0), 200);
  await swipe(page, await center(page, 0), -20);
  await page.waitForTimeout(400);
  await expect(toasts).toHaveCount(2);
  expect(await page.getByTestId("camera-playback").count()).toBe(0);
});

test("a tap on the toast still jumps to that moment and closes it", async ({ page }) => {
  const { marks } = await openWithToasts(page);
  const toasts = page.getByTestId("camera-detection-toast");
  const target = toasts.filter({ hasText: "夜间有人" });
  const box = (await target.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await expect(toasts).toHaveCount(1);
  const player = page.getByTestId("camera-playback");
  // The real visit the server lists for that moment, playing from three seconds before the mark's instant.
  await expect(player).toHaveAttribute("data-visit-start", new Date(await serverVisitStartContaining(marks[1]!.instant)).toISOString());
  await expect(player).toHaveAttribute("data-start-at", new Date(marks[1]!.instant - 3_000).toISOString());
  await expect(shownDay(page)).toBeVisible();
});

test("the keyboard can open and close a toast: Enter jumps, Escape closes", async ({ page }) => {
  const { marks } = await openWithToasts(page);
  const toasts = page.getByTestId("camera-detection-toast");
  await toasts.nth(0).focus();
  await page.keyboard.press("Escape");
  await expect(toasts).toHaveCount(1);
  // Whichever toast is left after Escape is the one Enter opens; its text names its mark.
  const remaining = await toasts.first().innerText();
  const remainingMark = remaining.includes("夜间有人") ? marks[1]! : marks[0]!;
  await toasts.first().focus();
  await page.keyboard.press("Enter");
  await expect(toasts).toHaveCount(0);
  await expect(page.getByTestId("camera-playback")).toHaveAttribute("data-visit-start", new Date(await serverVisitStartContaining(remainingMark.instant)).toISOString());
});

test("a focused toast offers an explicit close for a screen reader, which closes without opening", async ({ page }) => {
  await openWithToasts(page);
  const toasts = page.getByTestId("camera-detection-toast");
  // Urgent toasts are announced through the viewport's live region and stay out of the accessibility tree until F6 puts a reader in the viewport.
  await page.keyboard.press("F6");
  const close = toasts.nth(0).getByRole("button", { name: "关闭这条提醒" });
  await close.focus();
  await page.keyboard.press("Enter");
  await expect(toasts).toHaveCount(1);
  expect(await page.getByTestId("camera-playback").count(), "closing is not opening").toBe(0);
});
