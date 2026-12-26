import { expect, test } from "@playwright/test";
import {
  freezeClockAt, markIn, openCameraDetail, runningDetectionStatus, shownDay, stubApprovedDay, stubDetections, stubDetectionStatus,
  stubCameraStatus, stubDetectionStream, stubLiveStatus, stubNarrativeStream, visitsToday,
} from "../support/camera-timeline-fixtures";

// The camera status pill carries Qwen's and YOLO's state (a dot each) and its sheet has a block for each; the day's
// header (date, coverage, strip) no longer sticks to the top. Data comes from route stubs at the browser boundary,
// like the other camera timeline specs; nothing here plays a recording.
test.use({ serviceWorkers: "block" });

/** Scrolls the detail dialog's own scroller all the way down. */
async function scrollToBottom(page: import("@playwright/test").Page) {
  await shownDay(page).evaluate((node) => {
    let scroller: HTMLElement | null = node.parentElement;
    while (scroller && !["auto", "scroll"].includes(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    if (!scroller) throw new Error("no scroller");
    scroller.scrollTop = scroller.scrollHeight;
  });
}

async function openWithPipeline(page: import("@playwright/test").Page, marksCount = 2) {
  const nowMs = await freezeClockAt(page, 10, 0);
  const visits = visitsToday(nowMs, { count: 3, spacingMinutes: 180, firstOffsetMinutes: 60 });
  await stubApprovedDay(page, nowMs, visits);
  await stubCameraStatus(page, nowMs);
  const marks = visits.slice(0, marksCount).map((visit, index) => markIn(visit, index === 0 ? "有人出现" : "夜间有人"));
  await stubDetections(page, marks);
  await stubDetectionStream(page, []);
  await stubDetectionStatus(page, () => runningDetectionStatus(nowMs));
  await stubLiveStatus(page, () => ({ online: true, status: { object_id: 2, updated_at: new Date(nowMs).toISOString(), server: "ready", paused: null, current: null, queued: [], backlog: 0 } }));
  const stream = await stubNarrativeStream(page);
  return { nowMs, visits, marks, stream };
}

for (const width of [320, 360, 412]) {
  test(`the status pill stays on one line with both dots at ${width}px, and the day header has no Qwen or YOLO`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await openWithPipeline(page);
    await openCameraDetail(page);
    const pill = page.getByTestId("camera-observability-badge");
    await expect(page.getByTestId("camera-qwen-dot")).toHaveAttribute("data-state", "waiting");
    await expect(page.getByTestId("camera-yolo-dot")).toHaveAttribute("data-state", "running");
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

test("the sheet has a Qwen block and a YOLO block; Qwen's stream only runs while it is open; a mark jumps and closes it", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const { visits, marks, stream } = await openWithPipeline(page);
  await openCameraDetail(page);
  await expect(page.getByTestId("camera-qwen-dot")).toBeVisible();
  expect(stream.count(), "no Qwen stream before the sheet is opened").toBe(0);

  await page.getByTestId("camera-observability-badge").click();
  const sheet = page.getByTestId("camera-observability-panel");
  await expect(sheet).toBeVisible();
  const qwen = sheet.getByTestId("camera-qwen-section");
  const yolo = sheet.getByTestId("camera-yolo-section");
  await expect(qwen).toContainText("Qwen · 已跟上");
  await expect(yolo.getByTestId("camera-yolo-label")).toHaveText("YOLO · 运行中");
  await expect(yolo.getByTestId("camera-yolo-count")).toHaveText("今天 2 个标记");
  await expect(yolo.getByTestId("camera-yolo-mark")).toHaveCount(2);
  await expect.poll(() => stream.count()).toBeGreaterThan(0);
  const qwenBox = await qwen.boundingBox();
  const yoloBox = await yolo.boundingBox();
  if (!qwenBox || !yoloBox) throw new Error("missing blocks");
  expect(qwenBox.y + qwenBox.height).toBeLessThanOrEqual(yoloBox.y);

  // The first (oldest) mark is the second in the list (newest first). Tapping it closes the sheet and starts the player at the mark's visit.
  await yolo.getByTestId("camera-yolo-mark").nth(1).click();
  await expect(sheet).toHaveCount(0);
  const player = page.getByTestId("camera-playback");
  await expect(player).toHaveAttribute("data-visit-start", new Date(visits[0]!.start).toISOString());
  await expect(player).toHaveAttribute("data-start-at", new Date(Date.parse(marks[0]!.instant) - 3000).toISOString());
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
  await expect.poll(async () => (await strip.boundingBox())?.y ?? -1, { message: `the strip for ${marks[0]!.start} is below the title row` }).toBeGreaterThanOrEqual(titleBottom - 1);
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
  // A pinned header would keep the date and the strip right under the title row; scrolled, the date has gone behind it.
  const label = (await day.getByTestId("camera-day-label").boundingBox())!;
  expect(label.y + label.height).toBeLessThanOrEqual(titleBottom);
  // The dialog's own title row is what stays.
  await expect(page.getByTestId("detail-title-row")).toBeInViewport();
});

test("before this device is approved the pill shows no worker dots, the sheet no Qwen or YOLO block, and nothing about them is asked of the server", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  const nowMs = await freezeClockAt(page, 10, 0);
  const visits = visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 });
  await stubApprovedDay(page, nowMs, visits);
  await page.route((url) => url.pathname === "/api/v1/camera/status", (route) => route.fulfill({ status: 401, contentType: "application/json", body: "{}" }));
  const asked: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (["/api/v1/camera/detections/status", "/api/v1/camera/narrative/live-stream"].includes(path)) asked.push(path);
  });
  await openCameraDetail(page);
  const pill = page.getByTestId("camera-observability-badge");
  await expect(pill).toHaveAttribute("data-state", "unauthorized");
  await expect(page.getByTestId("camera-qwen-dot")).toHaveCount(0);
  await expect(page.getByTestId("camera-yolo-dot")).toHaveCount(0);
  expect((await pill.boundingBox())!.height).toBeLessThan(33);
  await pill.click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();
  await expect(page.getByTestId("camera-qwen-section")).toHaveCount(0);
  await expect(page.getByTestId("camera-yolo-section")).toHaveCount(0);
  expect(asked).toEqual([]);
});
