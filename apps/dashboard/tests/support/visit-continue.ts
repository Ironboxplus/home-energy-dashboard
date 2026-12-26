import { expect, type Page } from "@playwright/test";
import { applyApprovedCameraSession } from "./camera-approved-session";

// Shared by the visit-continue specs: the day of real recordings, and how a switch is watched from inside the page.
export const DAY = "from=2026-10-10T04:30:00.000Z&to=2026-10-10T05:40:00.000Z";
export const VISIT_1 = "2026-10-10T04:42:57.619Z";
export const VISIT_2 = "2026-10-10T04:56:19.201Z";
export const VISIT_3 = "2026-10-10T05:04:45.712Z";
export const VISIT_4 = "2026-10-10T05:17:18.009Z";
export const VISIT_5 = "2026-10-10T05:27:01.781Z";

/** Opens the player on the real day below at `startAt`, waits for a picture, and picks `speedLabel` from the menu if given. */
export async function openPlayer(page: Page, startAt: string, speedLabel?: string) {
  await applyApprovedCameraSession(page);
  await page.goto(`/dev/playback-speed?${DAY}&start=${encodeURIComponent(startAt)}`);
  await expectPlaying(page);
  if (speedLabel) {
    await page.getByTestId("camera-playback-speed").click();
    await page.locator('[data-slot="menu-radio-item"]', { hasText: speedLabel }).click();
    await expectPlaying(page);
  }
}

/** Opens the player five seconds into the first real recording of the day below longer than 15 s and waits for a picture. */
export async function openRecordedPlayer(page: Page) {
  const file = (await recordedFiles(page)).find((entry) => entry.seconds > 15);
  if (!file) throw new Error("the recordings route lists no recording longer than 15 s on the day");
  await openPlayer(page, new Date(file.startMs + 5_000).toISOString());
}

/** The progress bar is up and the video has presented five frames (waited for as events, not polled). */
export async function expectPlaying(page: Page) {
  // Starting is page load + the day's scope + go2rtc's answer (about 3.4 s of ICE gathering), past expect's 5 s default.
  await expect(page.getByTestId("camera-playback-progress")).toBeVisible({ timeout: 15_000 });
  await page.locator("video").evaluate((video: HTMLVideoElement) => new Promise<void>((resolve) => {
    let frames = 0;
    const onFrame = () => { if (++frames >= 5) resolve(); else video.requestVideoFrameCallback(onFrame); };
    video.requestVideoFrameCallback(onFrame);
  }));
}

/**
 * From inside the page, event by event: the time of every presented video frame, and the moments the hint
 * appears and the focused visit changes. Nothing is sampled on a timer.
 */
export async function recordSwitch(page: Page) {
  await page.evaluate(() => {
    const record = { frames: [] as number[], hintAt: null as number | null, focusAt: null as number | null, clockAtHint: "" };
    (window as unknown as { __switch: typeof record }).__switch = record;
    const video = document.querySelector("video") as HTMLVideoElement;
    const onFrame = () => { record.frames.push(performance.now()); video.requestVideoFrameCallback(onFrame); };
    video.requestVideoFrameCallback(onFrame);
    new MutationObserver(() => {
      if (record.hintAt === null && document.querySelector('[data-testid="camera-playback-next-visit"]')) {
        record.hintAt = performance.now();
        record.clockAtHint = document.querySelector('[data-testid="camera-playback-time"]')?.textContent ?? "";
      }
    }).observe(document.body, { childList: true, subtree: true });
    new MutationObserver(() => { if (record.focusAt === null) record.focusAt = performance.now(); })
      .observe(document.querySelector('[data-testid="visit-focus"]')!, { attributes: true, attributeFilter: ["data-focus"] });
  });
}

/**
 * Every stretch over `gapMs` with no new video frame that begins within `beforeMs` of the hint or up to `afterMs`
 * after it, as [how long before the hint it began, how long it lasted] in ms: the seam and nothing else.
 */
export async function frameGapsUntilSwitch(page: Page, beforeMs = 1_500, afterMs = 3_000, gapMs = 300) {
  return page.evaluate(({ before, after, gap }) => {
    const { frames, hintAt, focusAt, clockAtHint } = (window as unknown as { __switch: { frames: number[]; hintAt: number | null; focusAt: number | null; clockAtHint: string } }).__switch;
    if (hintAt === null) return null;
    const gaps: Array<[number, number]> = [];
    const upto = frames.filter((time) => time <= hintAt + after);
    for (let at = 1; at < upto.length; at += 1) {
      if (upto[at]! - upto[at - 1]! > gap && upto[at - 1]! >= hintAt - before) gaps.push([Math.round(hintAt - upto[at - 1]!), Math.round(upto[at]! - upto[at - 1]!)]);
    }
    return { gaps, focusToHintMs: focusAt === null ? null : Math.round(hintAt - focusAt), clockAtHint };
  }, { before: beforeMs, after: afterMs, gap: gapMs });
}

export const focused = (page: Page) => page.getByTestId("visit-focus").getAttribute("data-focus");


/** Seconds into the visit being played, as the progress bar holds them. */
export async function barSeconds(page: Page): Promise<number> {
  return Number(await page.getByTestId("camera-playback-scrub").getAttribute("data-position"));
}

/** Resolves with the bar's seconds the moment they satisfy `want` (checked now and on every change of the bar, never on a timer). */
export async function barUntil(page: Page, want: { near: number; within: number } | { notEqual: number } | { above: number }): Promise<number> {
  return page.getByTestId("camera-playback-scrub").evaluate((node, condition) => new Promise<number>((resolve) => {
    const ok = (seconds: number) => "near" in condition ? Math.abs(seconds - condition.near) <= condition.within : "notEqual" in condition ? seconds !== condition.notEqual : seconds > condition.above;
    const check = () => { const seconds = Number(node.getAttribute("data-position")); if (ok(seconds)) { observer.disconnect(); resolve(seconds); } };
    const observer = new MutationObserver(check);
    observer.observe(node, { attributes: true, attributeFilter: ["data-position"] });
    check();
  }), want);
}

/** The day's real recording files in order, as the recordings route lists them (the second visit is files 1 and 2). */
export async function recordedFiles(page: Page): Promise<Array<{ startMs: number; seconds: number }>> {
  await applyApprovedCameraSession(page);
  const query = DAY.replace("from=", "start=").replace("&to=", "&end=");
  const response = await page.request.get(`/api/v1/camera/recordings?object_id=2&${query}`);
  const body = await response.json() as { segments: Array<{ start: string; end: string }> };
  return body.segments
    .map((segment) => ({ startMs: Date.parse(segment.start), seconds: (Date.parse(segment.end) - Date.parse(segment.start)) / 1000 }))
    .sort((left, right) => left.startMs - right.startMs);
}

/** Pauses on the next presented frame, so the bar can be read at the place the picture landed. */
export async function pauseOnNextFrame(page: Page) {
  await page.locator("video").evaluate((video: HTMLVideoElement) => new Promise<void>((resolve) => {
    video.requestVideoFrameCallback(() => { video.pause(); resolve(); });
  }));
}

/** After a seek: the "jumping to" cover has come and gone (the player shows the picture only once it has landed), then frames flow. */
export async function expectLanded(page: Page) {
  await expect(page.getByTestId("camera-playback-seeking")).toBeVisible();
  await expect(page.getByTestId("camera-playback-seeking")).toHaveCount(0);
  await expectPlaying(page);
}
