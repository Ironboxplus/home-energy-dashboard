import { expect, test, type Locator, type Page } from "@playwright/test";
import { freezeClockAt, openCameraDetail, shownDay } from "../support/camera-timeline-fixtures";
import {
  allocateTestDay,
  expectLivePicture,
  leaveCameraPage,
  loadRealE2eRuntime,
  resetRealCameraTables,
  seedApprovedDay,
  SHANGHAI_TIMEZONE,
  visitStartsOn,
  type RealE2eRuntime,
  type Span,
} from "../support/real-e2e-env";

// The recording controls -- play, pause/resume, speed, the progress bar, and
// back to live -- driven on the REAL camera detail view: real `next start`, a
// real credential, two real recordings (seeded .mkv files reported by the
// stack's Agent DVR) on a day this test owns, the day's real data session to
// go2rtc, go2rtc's real ondemand stream, MSE in the real browser decoding it.
// Every assertion reads the real <video> element (paused, playbackRate,
// presented frames via requestVideoFrameCallback) or what the player renders.
//
// Speeds above 2× ask go2rtc for a server-transcoded stream, which depends on
// the encoder build and is not what these controls are about; 2× is the
// <video>'s own playbackRate over the untouched stream (playback-speed.ts).

test.use({ serviceWorkers: "block", timezoneId: SHANGHAI_TIMEZONE, viewport: { width: 412, height: 915 } });

const FIRST_FRAME_MS = 30_000;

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

/** Two real recordings at 08:20 and 08:40, viewed at 10:00 on a day of this test's own; the camera detail open on it. */
async function openRecordedDay(page: Page): Promise<Span[]> {
  const day = await allocateTestDay(runtime);
  await freezeClockAt(page, day, 10, 0);
  const visits = await seedApprovedDay(runtime, page.context(), day, visitStartsOn(day, { count: 2, spacingMinutes: 20, firstOffsetMinutes: 8 * 60 + 20 }), { seconds: 30 });
  await openCameraDetail(page);
  await expect(shownDay(page).getByTestId("camera-visit-position")).toHaveText("第 2 段 / 共 2 段");
  return visits;
}

function player(page: Page): Locator {
  return shownDay(page).getByTestId("camera-playback");
}

function playerVideo(page: Page): Locator {
  return player(page).locator("video");
}

/** Counts frames the real <video> presents (requestVideoFrameCallback), from now on. */
async function countPresentedFrames(video: Locator): Promise<() => Promise<number>> {
  await video.evaluate((node) => {
    const element = node as HTMLVideoElement & { __presentedFrames?: number };
    if (element.__presentedFrames !== undefined) return;
    element.__presentedFrames = 0;
    const onFrame = () => {
      element.__presentedFrames = (element.__presentedFrames ?? 0) + 1;
      element.requestVideoFrameCallback(onFrame);
    };
    element.requestVideoFrameCallback(onFrame);
  });
  return () => video.evaluate((node) => (node as HTMLVideoElement & { __presentedFrames?: number }).__presentedFrames ?? 0);
}

/** The player is up and the real <video> is presenting new frames. */
async function expectPlaying(page: Page, frames: () => Promise<number>): Promise<void> {
  await expect(player(page).getByTestId("camera-playback-progress")).toBeVisible({ timeout: FIRST_FRAME_MS });
  const before = await frames();
  await expect.poll(frames, { timeout: FIRST_FRAME_MS, message: "the recording never presented new frames" }).toBeGreaterThan(before + 3);
  expect(await playerVideo(page).evaluate((video: HTMLVideoElement) => video.videoWidth > 0 && video.readyState >= 2)).toBe(true);
}

async function startPlaying(page: Page): Promise<() => Promise<number>> {
  // After ‹ / ›, the previous visit's card is still fading out (AnimatePresence)
  // for ~250 ms: two play buttons, a strict-mode violation. Wait for one.
  await expect(shownDay(page).getByTestId("camera-visit-play")).toHaveCount(1);
  await shownDay(page).getByTestId("camera-visit-play").click();
  await expect(player(page)).toHaveCount(1);
  await expect(playerVideo(page)).toHaveCount(1);
  const frames = await countPresentedFrames(playerVideo(page));
  await expectPlaying(page, frames);
  return frames;
}

async function chooseSpeed(page: Page, speed: 1 | 2, buttonLabel: string) {
  const button = player(page).getByTestId("camera-playback-speed");
  await expect(button).toBeEnabled({ timeout: FIRST_FRAME_MS });
  await button.click();
  await page.getByTestId("camera-playback-speed-menu").getByTestId(`camera-playback-speed-${speed}`).click();
  await expect(button).toHaveText(buttonLabel);
}

test("a real recording plays from the focus card, and pause / resume drive the real <video>", async ({ page }) => {
  const visits = await openRecordedDay(page);
  const frames = await startPlaying(page);
  // The newest visit is the one in focus and the one playing.
  await expect(player(page)).toHaveAttribute("data-visit-start", new Date(visits[1]!.start).toISOString());

  const toggle = player(page).getByTestId("camera-playback-pause-toggle");
  await expect(toggle).toHaveAttribute("aria-label", "暂停播放");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-label", "继续播放");
  await expect.poll(() => playerVideo(page).evaluate((video: HTMLVideoElement) => video.paused)).toBe(true);
  const pausedAt = await playerVideo(page).evaluate((video: HTMLVideoElement) => video.currentTime);
  await page.waitForTimeout(1_500);
  expect(await playerVideo(page).evaluate((video: HTMLVideoElement) => video.currentTime), "a paused recording must not move").toBeCloseTo(pausedAt, 1);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-label", "暂停播放");
  await expect.poll(() => playerVideo(page).evaluate((video: HTMLVideoElement) => video.currentTime), { timeout: 10_000 }).toBeGreaterThan(pausedAt + 0.3);
  await expectPlaying(page, frames);
});

test("2× plays the real stream at playbackRate 2 and back to normal, and the choice carries to the next visit played", async ({ page }) => {
  const visits = await openRecordedDay(page);
  await startPlaying(page);

  await expect(player(page).getByTestId("camera-playback-speed")).toHaveText("倍速");
  await chooseSpeed(page, 2, "2×");
  await expect.poll(() => playerVideo(page).evaluate((video: HTMLVideoElement) => video.playbackRate)).toBe(2);
  const frames = await countPresentedFrames(playerVideo(page));
  await expectPlaying(page, frames);

  // Closed, the earlier visit picked, played again: still 2×.
  await player(page).getByTestId("camera-playback-close").click();
  await expect(player(page)).toHaveCount(0);
  await shownDay(page).getByTestId("camera-visit-previous").click();
  await expect(shownDay(page).getByTestId("camera-visit-position")).toHaveText("第 1 段 / 共 2 段");
  await startPlaying(page);
  await expect(player(page)).toHaveAttribute("data-visit-start", new Date(visits[0]!.start).toISOString());
  await expect(player(page).getByTestId("camera-playback-speed")).toHaveText("2×");
  await expect.poll(() => playerVideo(page).evaluate((video: HTMLVideoElement) => video.playbackRate)).toBe(2);

  await chooseSpeed(page, 1, "倍速");
  await expect.poll(() => playerVideo(page).evaluate((video: HTMLVideoElement) => video.playbackRate)).toBe(1);
});

test("a click on the progress bar seeks the real recording there and it keeps playing from that point", async ({ page }) => {
  const visits = await openRecordedDay(page);
  const frames = await startPlaying(page);
  const totalSeconds = (visits[1]!.end - visits[1]!.start) / 1_000;
  const scrub = player(page).getByTestId("camera-playback-scrub");
  const startPosition = Number(await scrub.getAttribute("data-position"));
  expect(startPosition).toBeLessThan(totalSeconds * 0.4);

  const control = (await scrub.locator('[data-slot="slider-control"]').boundingBox())!;
  await page.mouse.click(control.x + control.width * 0.6, control.y + control.height / 2);

  // The bar lands near where it was clicked (a seek restarts at the keyframe at or before it)...
  await expect.poll(async () => Number(await scrub.getAttribute("data-position")), { timeout: FIRST_FRAME_MS }).toBeGreaterThan(totalSeconds * 0.4);
  // ...and the real stream from there is being presented.
  await expect(player(page).getByTestId("camera-playback-seeking")).toHaveCount(0, { timeout: FIRST_FRAME_MS });
  await expectPlaying(page, frames);
  await expect(player(page).getByTestId("camera-playback-error")).toHaveCount(0);
});

test("closing the recording goes back to the real live picture", async ({ page }) => {
  await openRecordedDay(page);
  await startPlaying(page);

  await player(page).getByTestId("camera-playback-close").click();
  await expect(player(page)).toHaveCount(0);
  await expect(shownDay(page).getByTestId("camera-visit-play")).toBeVisible();
  // The live preview above is the real go2rtc stream, decoding and moving.
  await expectLivePicture(page, 60_000);
});
