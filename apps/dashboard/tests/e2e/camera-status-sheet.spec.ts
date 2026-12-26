import { expect, test, type Page } from "@playwright/test";
import { freezeClockAt, openCameraDetail, shownDay } from "../support/camera-timeline-fixtures";
import {
  allocateTestDay,
  configureAgentDvr,
  leaveCameraPage,
  loadRealE2eRuntime,
  markIn,
  resetRealCameraTables,
  seedApprovedDay,
  seedDetections,
  seedDetectionStatus,
  seedLiveStatus,
  SHANGHAI_TIMEZONE,
  startHeartbeat,
  visitStartsOn,
  type DetectionMarkSeed,
  type RealE2eRuntime,
  type Span,
} from "../support/real-e2e-env";

// The camera status pill carries Qwen's and YOLO's state (a dot each) and its
// sheet has a block for each; the day's header (date, coverage, strip) no
// longer sticks to the top.
//
// All of it real: the recorder's state from the stack's Agent DVR, the live
// narrator's and the YOLO marker's heartbeats through the real ingest routes
// (kept beating every 10 s, as the real workers do, so the server's own 45 s
// "online" verdict holds), YOLO's marks through the real PUT
// /api/v1/camera/detections, the visits as real recordings on a day this test
// owns, and the Qwen feed as the server's real event stream -- counted by
// watching the browser's own requests.

test.use({ serviceWorkers: "block", timezoneId: SHANGHAI_TIMEZONE });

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

/** Scrolls the detail dialog's own scroller all the way down. */
async function scrollToBottom(page: Page) {
  await shownDay(page).evaluate((node) => {
    let scroller: HTMLElement | null = node.parentElement;
    while (scroller && !["auto", "scroll"].includes(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller) throw new Error("no scroller");
    scroller.scrollTop = scroller.scrollHeight;
  });
}

/** Counts the browser's real requests for Qwen's request feed (an EventSource): nothing should open it while the sheet is closed. */
function countNarrativeStreamOpens(page: Page): () => number {
  let count = 0;
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/camera/narrative/live-stream") count += 1;
  });
  return () => count;
}

async function openWithPipeline(page: Page, marksCount = 2): Promise<{ nowMs: number; visits: Span[]; marks: DetectionMarkSeed[] }> {
  const day = await allocateTestDay(runtime);
  const nowMs = await freezeClockAt(page, day, 10, 0);
  const visits = await seedApprovedDay(runtime, page.context(), day, visitStartsOn(day, { count: 3, spacingMinutes: 180, firstOffsetMinutes: 60 }));
  // The recorder itself: online, idle (Agent DVR's real /q/getObjects).
  await configureAgentDvr(runtime, { online: true, recording: false });
  const marks = visits.slice(0, marksCount).map((visit, index) => markIn(visit, index === 0 ? "有人出现" : "夜间有人"));
  await seedDetections(runtime, day.midnightMs, marks);
  const detectionBeat = () => seedDetectionStatus(runtime, { updatedAtMs: nowMs, state: "running", mode: "head", fps: 2, realtimeX: 3.1 });
  const narratorBeat = () => seedLiveStatus(runtime, { updatedAtMs: nowMs, server: "ready", paused: null, current: null, queued: [], backlog: 0 });
  await detectionBeat();
  await narratorBeat();
  heartbeats.push(startHeartbeat(detectionBeat), startHeartbeat(narratorBeat));
  return { nowMs, visits, marks };
}

for (const width of [320, 360, 412]) {
  test(`the status pill stays on one line with both dots at ${width}px, and the day header has no Qwen or YOLO`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openWithPipeline(page);
    await openCameraDetail(page);
    const pill = page.getByTestId("camera-observability-badge");
    await expect(page.getByTestId("camera-qwen-dot")).toHaveAttribute("data-state", "waiting", { timeout: 20_000 });
    await expect(page.getByTestId("camera-yolo-dot")).toHaveAttribute("data-state", "running", { timeout: 20_000 });
    await expect(page.getByTestId("camera-qwen-dot")).toHaveAttribute("aria-label", /Qwen/);
    await expect(page.getByTestId("camera-yolo-dot")).toHaveAttribute("aria-label", /YOLO/);
    const box = await pill.boundingBox();
    if (!box) throw new Error("no pill");
    expect(box.height, "the pill wrapped").toBeLessThan(33);
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(width);
    const sheetless = shownDay(page);
    await expect(sheetless).toBeVisible();
    for (const id of ["camera-qwen-toggle", "camera-qwen-progress", "camera-yolo-badge", "camera-status-tabs"]) {
      await expect(page.getByTestId(id), id).toHaveCount(0);
    }
    await expect(sheetless.getByTestId("camera-day-coverage")).toBeVisible();
  });
}

test("the sheet has a Qwen block and a YOLO block; Qwen's stream only runs while it is open; a real mark jumps to its real recording and closes it", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const streamOpens = countNarrativeStreamOpens(page);
  const { visits, marks } = await openWithPipeline(page);
  await openCameraDetail(page);
  await expect(page.getByTestId("camera-qwen-dot")).toBeVisible();
  expect(streamOpens(), "no Qwen stream before the sheet is opened").toBe(0);

  await page.getByTestId("camera-observability-badge").click();
  const sheet = page.getByTestId("camera-observability-panel");
  await expect(sheet).toBeVisible();
  const qwen = sheet.getByTestId("camera-qwen-section");
  const yolo = sheet.getByTestId("camera-yolo-section");
  await expect(qwen).toContainText("Qwen · 已跟上");
  await expect(yolo.getByTestId("camera-yolo-label")).toHaveText("YOLO · 运行中");
  await expect(yolo.getByTestId("camera-yolo-count")).toHaveText("今天 2 个标记");
  await expect(yolo.getByTestId("camera-yolo-mark")).toHaveCount(2);
  await expect.poll(streamOpens).toBeGreaterThan(0);
  const qwenBox = await qwen.boundingBox();
  const yoloBox = await yolo.boundingBox();
  if (!qwenBox || !yoloBox) throw new Error("missing blocks");
  expect(qwenBox.y + qwenBox.height).toBeLessThanOrEqual(yoloBox.y);

  // The first (oldest) mark is second in the list (newest first). Tapping it
  // closes the sheet and starts the player at the mark's visit, 3 s before its instant.
  await yolo.getByTestId("camera-yolo-mark").nth(1).click();
  await expect(sheet).toHaveCount(0);
  const player = page.getByTestId("camera-playback");
  await expect(player).toHaveAttribute("data-visit-start", new Date(visits[0]!.start).toISOString());
  await expect(player).toHaveAttribute("data-start-at", new Date(marks[0]!.instant - 3_000).toISOString());
});

test("a jump from the sheet brings the strip and the player into view even when the page was scrolled away", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const { marks } = await openWithPipeline(page, 1);
  await openCameraDetail(page);
  await expect(shownDay(page)).toBeVisible();
  // Read the day's summary at the bottom of the page, far from the strip.
  await scrollToBottom(page);
  await expect(page.getByTestId("detail-title-row")).toBeInViewport();
  await page.getByTestId("camera-observability-badge").click();
  await page.getByTestId("camera-yolo-mark").first().click();
  await expect(page.getByTestId("camera-playback")).toHaveCount(1);
  const strip = shownDay(page).getByTestId("camera-timeline-density");
  const titleBottom = await page.getByTestId("detail-title-row").evaluate((node) => node.getBoundingClientRect().bottom);
  await expect.poll(async () => (await strip.boundingBox())?.y ?? -1, { message: `the strip for ${new Date(marks[0]!.start).toISOString()} is below the title row` }).toBeGreaterThanOrEqual(titleBottom - 1);
  const box = await strip.boundingBox();
  expect(box!.y + box!.height).toBeLessThanOrEqual(640);
});

test("the day's date, coverage and strip scroll away with the day instead of sticking to the top", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 480 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openWithPipeline(page);
  await openCameraDetail(page);
  const day = shownDay(page);
  const strip = day.getByTestId("camera-timeline-density");
  await expect(strip).toBeVisible();
  const before = (await strip.boundingBox())!.y;
  await scrollToBottom(page);
  const titleBottom = await page.getByTestId("detail-title-row").evaluate((node) => node.getBoundingClientRect().bottom);
  const after = (await strip.boundingBox())!;
  expect(after.y, "the strip moved up with the content").toBeLessThan(before - 100);
  // A pinned header would keep the date and the strip under the title row; scrolled, the date has gone behind it.
  const label = (await day.getByTestId("camera-day-label").boundingBox())!;
  expect(label.y + label.height).toBeLessThanOrEqual(titleBottom);
  await expect(page.getByTestId("detail-title-row")).toBeInViewport();
});

test("before this device is approved the pill shows no worker dots, the sheet no Qwen or YOLO block, and nothing about them is asked of the server", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  // Real heartbeats and real marks exist on the server; this browser simply
  // holds no credential (a fresh, unapproved device), so the real status
  // route answers 401 and nothing past it may be asked.
  await openWithPipeline(page);
  await page.context().clearCookies();
  const asked: string[] = [];
  const statusAnswers: number[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (["/api/v1/camera/detections/status", "/api/v1/camera/narrative/live-stream"].includes(path)) asked.push(path);
  });
  page.on("response", (response) => {
    if (new URL(response.url()).pathname === "/api/v1/camera/status") statusAnswers.push(response.status());
  });

  await openCameraDetail(page);
  const pill = page.getByTestId("camera-observability-badge");
  await expect(pill).toHaveAttribute("data-state", "unauthorized");
  expect(statusAnswers.length).toBeGreaterThan(0);
  expect(statusAnswers.every((status) => status === 401)).toBe(true);
  await expect(page.getByTestId("camera-qwen-dot")).toHaveCount(0);
  await expect(page.getByTestId("camera-yolo-dot")).toHaveCount(0);
  expect((await pill.boundingBox())!.height).toBeLessThan(33);
  await pill.click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();
  await expect(page.getByTestId("camera-qwen-section")).toHaveCount(0);
  await expect(page.getByTestId("camera-yolo-section")).toHaveCount(0);
  expect(asked).toEqual([]);
});
