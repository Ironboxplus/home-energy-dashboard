import { expect, test, type Page } from "@playwright/test";
import { freezeClockAt, openCameraDetail, shownDay } from "../support/camera-timeline-fixtures";
import {
  allocateTestDay,
  configureAgentDvr,
  DAY_MS,
  HOUR_MS,
  leaveCameraPage,
  loadRealE2eRuntime,
  resetRealCameraTables,
  seedApprovedDay,
  seedDailyNarrative,
  seedLiveStatus,
  shanghaiDateKey,
  SHANGHAI_TIMEZONE,
  startHeartbeat,
  visitStartsOn,
  type RealE2eRuntime,
  type Span,
  type TestDay,
} from "../support/real-e2e-env";

// The day header (date pager, coverage, drag strip) and what sits beside it,
// against the real stack: the visits are real Agent DVR recordings on a past
// day this test owns (browser clock pinned to 10:00 that day, Asia/Shanghai),
// narrative and the live narrator's heartbeat go through the real ingest
// routes, and a failed read is a real one (the browser really offline).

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
  await page.context().setOffline(false);
  await leaveCameraPage(page, runtime);
  await resetRealCameraTables(runtime);
});

/** Three real recordings at 01:00, 04:00 and 07:00 on a day of this test's own, viewed at 10:00. */
async function threeVisitsDay(page: Page): Promise<{ day: TestDay; nowMs: number; visits: Span[] }> {
  const day = await allocateTestDay(runtime);
  const nowMs = await freezeClockAt(page, day, 10, 0);
  const visits = await seedApprovedDay(runtime, page.context(), day, visitStartsOn(day, { count: 3, spacingMinutes: 180, firstOffsetMinutes: 60 }));
  return { day, nowMs, visits };
}

/** The header's own formula (camera-timeline.tsx): recorded time over the day's elapsed time, one decimal. */
function coverageText(day: TestDay, nowMs: number, visits: readonly Span[]): string {
  const recorded = visits.reduce((sum, visit) => sum + (visit.end - visit.start), 0);
  return `已录制 ${((recorded / (nowMs - day.midnightMs)) * 100).toFixed(1)}%`;
}

/** zh-CN date as the calendar's `data-day` attribute renders it in a Shanghai browser. */
function calendarDayAttribute(ms: number): string {
  return new Date(ms).toLocaleDateString("zh-CN", { timeZone: SHANGHAI_TIMEZONE });
}

for (const width of [320, 360, 412]) {
  test(`date navigation and drag anchor stay aligned at ${width}px without modern inline positioning`, async ({ page }) => {
    await page.setViewportSize({ width, height: 840 });
    await page.emulateMedia({ reducedMotion: "reduce" });
    const { day, nowMs, visits } = await threeVisitsDay(page);
    await openCameraDetail(page);
    const shown = shownDay(page);
    await expect(shown.getByTestId("camera-day-count")).toHaveCount(0);
    await expect(shown.getByTestId("camera-day-coverage")).toHaveText(coverageText(day, nowMs, visits));
    const titleRow = shown.getByTestId("camera-day-title-row");
    await expect(titleRow.getByTestId("camera-day-coverage")).toHaveCount(1);
    // Qwen and YOLO live behind the camera status pill now, not in the day's header.
    await expect(shown.getByTestId("camera-qwen-progress")).toHaveCount(0);
    await expect(shown.getByTestId("camera-qwen-toggle")).toHaveCount(0);
    await expect(shown.getByTestId("camera-yolo-badge")).toHaveCount(0);
    const date = await shown.getByTestId("camera-day-label").boundingBox();
    const pager = await shown.getByTestId("camera-day-pager").boundingBox();
    if (!date || !pager) throw new Error("missing date navigation");
    const coverage = await titleRow.getByTestId("camera-day-coverage").boundingBox();
    if (!coverage) throw new Error("missing header status");
    expect(coverage.y).toBeGreaterThanOrEqual(pager.y + pager.height);
    // The date is the pager's own middle button, between ‹ and ›.
    expect(date.x).toBeGreaterThanOrEqual(pager.x);
    expect(date.x + date.width).toBeLessThanOrEqual(pager.x + pager.width);
    expect(Math.abs(pager.y + pager.height / 2 - date.y - date.height / 2)).toBeLessThan(2);
    // Emulate the two declarations an older WebView ignores. The fallback
    // must still center the real thumb at the pointer, not below the track.
    await page.evaluate(() => {
      const discardUnsupported = () => {
        for (const node of document.querySelectorAll<HTMLElement>('[data-slot="slider-thumb"]')) {
          if (node.style.translate) node.style.removeProperty("translate");
          if (node.style.insetInlineStart) node.style.removeProperty("inset-inline-start");
        }
      };
      new MutationObserver(discardUnsupported).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["style"] });
      discardUnsupported();
    });
    const strip = shown.getByTestId("camera-timeline-density");
    await strip.scrollIntoViewIfNeeded();
    const control = strip.locator('[data-slot="slider-control"]');
    const box = await control.boundingBox();
    if (!box) throw new Error("missing slider");
    for (const fraction of [0.15, 0.5, 0.85]) {
      const x = box.x + box.width * fraction;
      await page.mouse.move(x, box.y + box.height / 2);
      await page.mouse.down();
      await expect(strip.getByTestId("camera-timeline-density-preview")).toBeVisible();
      const thumb = await strip.locator('[data-slot="slider-thumb"]').boundingBox();
      if (!thumb) throw new Error("missing thumb");
      expect(Math.abs(thumb.y + thumb.height / 2 - box.y - box.height / 2)).toBeLessThan(2);
      expect(Math.abs(thumb.x + thumb.width / 2 - x)).toBeLessThan(3);
      const preview = await strip.getByTestId("camera-timeline-density-preview").boundingBox();
      if (!preview) throw new Error("missing preview");
      const picture = await strip.getByTestId("camera-timeline-density-preview").getByTestId("camera-timeline-thumbnail").boundingBox();
      if (!picture) throw new Error("missing preview picture");
      expect(picture.width).toBeGreaterThan(preview.width * 0.9);
      expect(picture.height).toBeGreaterThan(120);
      expect(preview.x).toBeGreaterThanOrEqual(-1);
      expect(preview.x + preview.width).toBeLessThanOrEqual(width + 1);
      expect(preview.y).toBeGreaterThanOrEqual(0);
      expect(preview.y + preview.height).toBeLessThanOrEqual(841);
      await page.mouse.up();
      await shown.getByTestId("camera-playback-close").click();
    }
  });
}

test("the large preview flips below the strip instead of leaving the viewport", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 640 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await threeVisitsDay(page);
  await openCameraDetail(page);
  const strip = shownDay(page).getByTestId("camera-timeline-density");
  await strip.evaluate((element) => element.scrollIntoView({ block: "start" }));
  const box = await strip.locator('[data-slot="slider-control"]').boundingBox();
  if (!box) throw new Error("missing slider");
  await page.mouse.move(box.x + box.width * 0.4, box.y + box.height / 2);
  await page.mouse.down();
  const preview = strip.getByTestId("camera-timeline-density-preview");
  await expect(preview).toBeVisible();
  const card = await preview.boundingBox();
  if (!card) throw new Error("missing large preview");
  expect(card.y).toBeGreaterThan(box.y + box.height);
  expect(card.y + card.height).toBeLessThanOrEqual(640);
  await page.mouse.up();
});

for (const interaction of ["mouse", "touch"] as const) {
  test(`a ${interaction} tap at the existing timeline position opens playback again`, async ({ page, isMobile }) => {
    test.skip(interaction === "touch" && !isMobile, "Touch requires a touch-enabled browser context");
    await threeVisitsDay(page);
    await openCameraDetail(page);
    const shown = shownDay(page);
    const thumb = shown.getByTestId("camera-timeline-density").locator('[data-slot="slider-thumb"]');
    await thumb.scrollIntoViewIfNeeded();
    const tap = async () => {
      const box = await thumb.boundingBox();
      if (!box) throw new Error("missing timeline thumb");
      const x = box.x + box.width / 2;
      const y = box.y + box.height / 2;
      if (interaction === "touch") await page.touchscreen.tap(x, y);
      else await page.mouse.click(x, y);
    };
    await tap();
    await expect(shown.getByTestId("camera-playback")).toHaveCount(1);
    await shown.getByTestId("camera-playback-close").click();
    await tap();
    await expect(shown.getByTestId("camera-playback")).toHaveCount(1);
  });
}

test("today's timeline displays yesterday's really ingested summary with its actual date, on the card too", async ({ page }) => {
  const day = await allocateTestDay(runtime);
  await freezeClockAt(page, day, 10, 0);
  await seedApprovedDay(runtime, page.context(), day, visitStartsOn(day, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 }));
  const yesterday = shanghaiDateKey(day.midnightMs - DAY_MS + HOUR_MS);
  await seedDailyNarrative(runtime, { date: yesterday, status: "reported", summary: "昨天上午有人来过，下午安静。" });

  await openCameraDetail(page);
  const summary = shownDay(page).getByTestId("camera-day-summary");
  await expect(shownDay(page).getByTestId("camera-day-label")).toHaveText("今天");
  await expect(summary).toHaveAttribute("data-date", yesterday);
  await expect(summary).toContainText("昨天汇总");
  await expect(summary.getByTestId("camera-day-headline")).toHaveText("昨天上午有人来过，下午安静。");
  await expect(page.getByTestId("domain-card-camera").getByTestId("camera-daily-headline")).toHaveText("昨天上午有人来过，下午安静。");
});

test("the Qwen dot and its sheet line follow the real narrator: generation, resource pause, then a heartbeat that goes stale", async ({ page }) => {
  test.setTimeout(240_000);
  const { nowMs, visits } = await threeVisitsDay(page);
  await configureAgentDvr(runtime, { online: true, recording: false });
  let phase: "working" | "paused" = "working";
  const beat = () =>
    seedLiveStatus(runtime, {
      updatedAtMs: nowMs,
      server: "ready",
      paused: phase === "paused" ? "encoding" : null,
      current: phase === "working" ? { start: visits[0]!.start, end: visits[0]!.end, startedAtMs: nowMs } : null,
      queued: [],
      backlog: phase === "working" ? 42 : 41,
    });
  await beat();
  const heartbeat = startHeartbeat(beat, 5_000);
  heartbeats.push(heartbeat);

  await openCameraDetail(page);
  const dot = page.getByTestId("camera-qwen-dot");
  await expect(dot).toHaveAttribute("data-state", "working", { timeout: 25_000 });
  await page.getByTestId("camera-observability-badge").click();
  const line = page.getByTestId("camera-qwen-progress");
  await expect(line).toHaveAttribute("data-state", "working");
  await expect(line).toContainText("Qwen · 生成中 · 待 42");

  phase = "paused";
  await beat();
  await expect(line).toHaveAttribute("data-state", "paused", { timeout: 25_000 });
  await expect(line).toContainText("Qwen · 视频占用 · 待 41");
  await expect(dot).toHaveAttribute("data-state", "paused");

  // The narrator goes silent. The server's own verdict -- its last heartbeat
  // older than 45 s by the server's clock -- is what turns it offline.
  heartbeat.stop();
  await expect(line).toHaveText("Qwen · 未连接", { timeout: 90_000 });
  await expect(dot).toHaveAttribute("data-state", "offline");
});

test("the calendar disables dates without recordings and does not treat a real read failure as an empty month", async ({ page }) => {
  const day = await allocateTestDay(runtime);
  await freezeClockAt(page, day, 10, 0);
  await seedApprovedDay(runtime, page.context(), day, visitStartsOn(day, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 }));
  await openCameraDetail(page);

  // The days read really fails: the browser is offline when the sheet asks.
  await page.context().setOffline(true);
  await page.getByTestId("camera-day-calendar").click();
  const sheet = page.getByTestId("camera-day-calendar-sheet");
  await expect(sheet).toContainText("暂时读不到录像日期。", { timeout: 20_000 });
  await expect(sheet).not.toContainText("这个月没有录像。");

  await page.context().setOffline(false);
  await sheet.getByRole("button", { name: "重试", exact: true }).click();
  const todayCell = sheet.locator(`[data-day="${calendarDayAttribute(day.midnightMs + HOUR_MS)}"]`);
  await expect(todayCell).toBeEnabled({ timeout: 20_000 });
  // An earlier visible day has no recording (allocateTestDay keeps the days around this one empty) and stays unselectable.
  const dayOfMonth = Number(day.dateKey.slice(8, 10));
  const emptyMs = dayOfMonth === 1 ? day.midnightMs + DAY_MS + HOUR_MS : day.midnightMs - DAY_MS + HOUR_MS;
  await expect(sheet.locator(`[data-day="${calendarDayAttribute(emptyMs)}"]`)).toBeDisabled();
});

test("the inverter shows daily energy before the power curve and extrema", async ({ page }) => {
  await page.goto("/?detail=solar-inverter");
  const daily = page.locator("#solar-daily-title");
  const curve = page.getByRole("heading", { name: /近24小时的功率|功率变化/, exact: true });
  await expect(daily).toBeVisible();
  await expect(curve).toHaveCount(1);
  const headings = await daily.evaluate((element) => Array.from(element.closest('[role="dialog"]')?.querySelectorAll("h3") ?? []).map((heading) => heading.textContent ?? ""));
  expect(headings.indexOf("每日用电")).toBeLessThan(headings.findIndex((heading) => /近24小时的功率|功率变化/.test(heading)));
});
