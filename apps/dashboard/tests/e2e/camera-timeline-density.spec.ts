import { expect, test, type Page } from "@playwright/test";
import { newestTimelineDay } from "../support/camera-timeline-days";
import { freezeClockAt, openCameraDetail } from "../support/camera-timeline-fixtures";
import {
  allocateTestDay,
  leaveCameraPage,
  loadRealE2eRuntime,
  resetRealCameraTables,
  seedApprovedDay,
  SHANGHAI_TIMEZONE,
  type RealE2eRuntime,
  type Span,
  type TestDay,
} from "../support/real-e2e-env";

// PLAN_REF.MD §6.2: the strip's three-state rendering of which stretches have
// a recording, and its drag affordances. Since the one-day redesign
// (PLAN_GO2RTC_DATA.md §2.3) a release picks a visit for the focus card and
// starts playing it.
//
// Against the real stack: every recording on the strip is a real Agent DVR
// event (a real seeded .mkv) read through the server's real recordings index,
// on a past day this test owns, with the browser's clock pinned to 10:00 that
// day. The "index read fails outright" case is a real failure too: the
// browser really loses its network before the day's reads go out.

test.use({ serviceWorkers: "block", timezoneId: SHANGHAI_TIMEZONE });

let runtime: RealE2eRuntime;

test.beforeAll(() => {
  runtime = loadRealE2eRuntime();
});

test.beforeEach(async () => {
  await resetRealCameraTables(runtime);
});

test.afterEach(async ({ page }) => {
  await page.context().setOffline(false);
  await leaveCameraPage(page, runtime);
  await resetRealCameraTables(runtime);
});

function todaySection(page: Page) {
  return newestTimelineDay(page);
}

/** One real recording 10 minutes before the pinned "now" (10:00) on a day of this test's own. */
async function oneRecordingTenMinutesAgo(page: Page): Promise<{ day: TestDay; nowMs: number; visits: Span[] }> {
  const day = await allocateTestDay(runtime);
  const nowMs = await freezeClockAt(page, day, 10, 0);
  const visits = await seedApprovedDay(runtime, page.context(), day, [nowMs - 10 * 60_000]);
  return { day, nowMs, visits };
}

test.describe("camera timeline density strip", () => {
  test("renders both 'event' and 'quiet' blocks for a day with a real recording and a real gap", async ({ page }) => {
    await oneRecordingTenMinutesAgo(page);
    await openCameraDetail(page);

    const strip = todaySection(page).getByTestId("camera-timeline-density");
    await expect(strip).toBeVisible();
    const blocks = strip.getByTestId("camera-timeline-density-block");
    await expect(blocks.first()).toBeVisible();

    const states = await blocks.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-density-state")));
    expect(states).toContain("event");
    expect(states).toContain("quiet");
    // The index reaches back past this day (its oldest event is far older), so nothing reads unknown.
    expect(states).not.toContain("unknown");
  });

  test("every short visit stays visible on the strip, not painted over by the quiet stretch after it", async ({ page }) => {
    const day = await allocateTestDay(runtime);
    const nowMs = await freezeClockAt(page, day, 10, 0);
    // Six real recordings spread over the day so far, on whole minutes.
    const span = nowMs - day.midnightMs;
    const starts = Array.from({ length: 6 }, (_, index) => day.midnightMs + Math.round((((index + 0.5) / 6.5) * span) / 60_000) * 60_000);
    await seedApprovedDay(runtime, page.context(), day, starts);

    await openCameraDetail(page);
    const events = todaySection(page).locator('[data-testid="camera-timeline-density-block"][data-density-state="event"]');
    await expect(events).toHaveCount(6);
    // Hit-testing only sees what is inside the viewport.
    await todaySection(page).getByTestId("camera-timeline-density").scrollIntoViewIfNeeded();
    // What is actually painted at each visit's centre is the visit's own block.
    // (Blocks are pointer-events:none, which hit-testing skips; lift that for
    // the measurement only. The thumb is set aside too: it rests on the newest
    // visit on purpose and is not what this test is about.)
    const hits = await events.evaluateAll((nodes) => {
      const blocks = Array.from(document.querySelectorAll<HTMLElement>('[data-testid="camera-timeline-density-block"]'));
      const thumb = nodes[0]?.closest('[data-testid="camera-timeline-density"]')?.querySelector<HTMLElement>('[data-slot="slider-thumb"]') ?? null;
      for (const block of blocks) block.style.pointerEvents = "auto";
      if (thumb) thumb.style.visibility = "hidden";
      const result = nodes.map((node) => {
        const box = node.getBoundingClientRect();
        return document.elementsFromPoint(box.left + box.width / 2, box.top + box.height / 2).find((hit) => hit.getAttribute("data-testid") === "camera-timeline-density-block") === node;
      });
      for (const block of blocks) block.style.pointerEvents = "";
      if (thumb) thumb.style.visibility = "";
      return result;
    });
    expect(hits).toEqual([true, true, true, true, true, true]);
  });

  // User, 2026-09-25: "你总是不去设计UI，而是…用caption去弥补". The strip must say
  // it can be dragged by how it looks, and what a colour means under the finger.
  test("says it can be dragged, and what is under the thumb, without any instructions", async ({ page }) => {
    await oneRecordingTenMinutesAgo(page);
    await openCameraDetail(page);
    const strip = todaySection(page).getByTestId("camera-timeline-density");
    await expect(strip).toBeVisible();

    // The old sentence and the colour legend are gone.
    await expect(page.getByText("拖动或点一下横条，可以跳到那一刻的画面。")).toHaveCount(0);
    await expect(page.getByTestId("camera-timeline-density-legend")).toHaveCount(0);

    // A grip-lined handle, a clock flag up before anyone drags, and both ends labelled with real clocks.
    const thumb = strip.locator('[data-slot="slider-thumb"]');
    expect(await thumb.locator("span").count()).toBeGreaterThanOrEqual(3);
    await expect(strip.getByTestId("camera-timeline-density-flag")).toHaveText(/^\d{2}:\d{2}$/);
    await expect(strip.getByTestId("camera-timeline-density-start")).toHaveText(/^\d{2}:\d{2}$/);
    await expect(strip.getByTestId("camera-timeline-density-end")).toHaveText(/^\d{2}:\d{2}$/);

    // Mid-drag, the card names the state under the thumb -- a quiet stretch
    // here (the only recording is 10 minutes before "now").
    const track = strip.locator('[data-slot="slider-track"]');
    await thumb.scrollIntoViewIfNeeded();
    const thumbBox = await thumb.boundingBox();
    const trackBox = await track.boundingBox();
    if (!thumbBox || !trackBox) throw new Error("slider has no bounding box");
    await page.mouse.move(thumbBox.x + thumbBox.width / 2, thumbBox.y + thumbBox.height / 2);
    await page.mouse.down();
    await page.mouse.move(trackBox.x + trackBox.width * 0.3, thumbBox.y + thumbBox.height / 2, { steps: 5 });
    const state = strip.getByTestId("camera-timeline-density-preview-state");
    await expect(state).toHaveAttribute("data-density-state", "quiet");
    await expect(state).toHaveText("没有录像");
    await page.mouse.up();
  });

  test("an index read that really fails renders 'unknown', never 'quiet' -- the one collapse that must not happen", async ({ page }) => {
    await oneRecordingTenMinutesAgo(page);
    // Opened once online, so the dialog's code is already in the page; the
    // real day reads fine here.
    await openCameraDetail(page);
    await expect(todaySection(page).getByTestId("camera-day-coverage")).toHaveText(/^已录制 /);
    await page.getByTestId("detail-title-row").getByRole("button", { name: "关闭", exact: true }).click();
    await expect(page.getByTestId("detail-title-row")).toHaveCount(0);

    // The network really goes away before the dialog's next reads: every
    // recordings read rejects for real. A real recording exists on the
    // server; the page must not paint the day it cannot read as an empty one.
    await page.context().setOffline(true);
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");

    const strip = todaySection(page).getByTestId("camera-timeline-density");
    await expect(strip).toBeVisible({ timeout: 30_000 });
    const blocks = strip.getByTestId("camera-timeline-density-block");
    await expect(blocks.first()).toBeAttached();
    const states = await blocks.evaluateAll((nodes) => nodes.map((node) => node.getAttribute("data-density-state")));

    expect(states.length).toBeGreaterThan(0);
    expect(new Set(states)).toEqual(new Set(["unknown"]));
    // The money assertion: the day agrees with the strip, not relabelling an unreadable day as an ordinary empty one.
    await expect(todaySection(page).getByTestId("camera-day-coverage")).toHaveText("读不到记录");
    await expect(todaySection(page).getByText("没有录像")).toHaveCount(0);
  });

  test("a real drag shows a live clock preview, then on release opens the day on the visit it picked and plays its real recording", async ({ page }) => {
    await oneRecordingTenMinutesAgo(page);
    await openCameraDetail(page);

    const thumb = todaySection(page).locator('[data-slot="slider-thumb"]').first();
    await expect(thumb).toBeVisible();
    await thumb.scrollIntoViewIfNeeded();
    const thumbBox = await thumb.boundingBox();
    const track = todaySection(page).locator('[data-slot="slider-track"]').first();
    const trackBox = await track.boundingBox();
    if (!thumbBox || !trackBox) throw new Error("slider thumb/track has no bounding box");

    const startX = thumbBox.x + thumbBox.width / 2;
    const startY = thumbBox.y + thumbBox.height / 2;
    const targetX = trackBox.x + trackBox.width * 0.25;

    await page.mouse.move(startX, startY);
    await page.mouse.down();
    await page.mouse.move(targetX, startY, { steps: 5 });

    const preview = todaySection(page).getByTestId("camera-timeline-density-preview");
    await expect(preview).toBeVisible();
    await expect(preview.getByTestId("camera-timeline-density-preview-clock")).toHaveText(/^\d{2}:\d{2}$/);

    await page.mouse.up();

    await expect(preview).toHaveCount(0);
    // The only visit is the one it snaps to, wherever the thumb was let go.
    await expect(todaySection(page).getByTestId("camera-visit-position")).toHaveText("第 1 段 / 共 1 段");
    // User, 2026-09-26: "拖动之后应该是自动播放才对" -- the release starts playback.
    await expect(todaySection(page).getByTestId("camera-playback")).toHaveCount(1);
    // ...of the real recording: go2rtc streams the .mkv and the <video> decodes it.
    await expect(todaySection(page).getByTestId("camera-playback-progress")).toBeVisible({ timeout: 30_000 });
    await expect
      .poll(() => todaySection(page).getByTestId("camera-playback").locator("video").evaluate((video: HTMLVideoElement) => video.readyState >= 2 && video.videoWidth > 0), { timeout: 30_000 })
      .toBe(true);
  });

  // PLAN_REF.MD §12.2: every new animation needs its own proof. The strip's
  // fade relies on the ambient <MotionConfig reducedMotion="user">; reaching
  // it through the real tree must still collapse the fade.
  test("prefers-reduced-motion: the strip's own fade-in is not left running", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await oneRecordingTenMinutesAgo(page);
    await openCameraDetail(page);

    const strip = todaySection(page).getByTestId("camera-timeline-density");
    await expect(strip).toBeVisible();
    // Read immediately: under reduced motion the opacity is already 1, never mid-fade.
    const opacity = await strip.evaluate((node) => getComputedStyle(node).opacity);
    expect(Number(opacity)).toBe(1);
  });
});
