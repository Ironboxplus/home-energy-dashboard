import { expect, test, type Page } from "@playwright/test";
import {
  applyCameraSessionCookie,
  configureFaultProxy,
  expectLivePicture,
  expectLivePictureAdvances,
  expectStrictlyIncreasingGenerations,
  loadRealE2eRuntime,
  openCameraDetail,
  openLiveSettings,
  recordSignalExchanges,
  resetFaultProxy,
  waitForOneFlowingConsumer,
  waitForZeroConsumers,
  type RealE2eRuntime,
} from "../support/real-e2e-env";

// PLAN_CAM_NEXT.md WP-6 against the REAL stack (PLAN-2026-12-27 §3.1 item 3).
// Picking a quality tier cold-starts a different go2rtc stream; the viewer is
// shown "正在切换到…" for exactly as long as that takes, and the overlay may
// clear on one thing only: a real decoded frame in the <video>. Here the
// frame is a real one -- go2rtc transcoding a live ffmpeg source -- and so is
// everything around it: the picker is real, the signal requests are real
// (X-Camera-Peer-Generation counting up on one session), and go2rtc's own
// /api/streams shows the new tier gaining its viewer and the old tier really
// losing it.

test.use({ serviceWorkers: "block" });

const TIER_STREAMS = ["cam158_1080", "cam158_720", "cam158_480"] as const;
const FIRST_PICTURE_MS = 60_000;
const SWITCH_OVERLAY = /正在切换到/;

// On fast loopback go2rtc answers a tier's WHEP offer in well under 100ms, so
// the overlay and the disabled picker can be gone before Playwright looks.
// Holding exactly that one real POST in the fault proxy keeps the in-flight
// state up long enough to observe; the answer, and the frame that clears the
// overlay, still come from real go2rtc.
const HOLD_NEXT_WHEP_OFFER = {
  rules: [{ method: "POST", pathPrefix: "/api/webrtc", delayMs: 800, times: 1 }],
} as const;

let runtime: RealE2eRuntime;

test.beforeAll(() => {
  runtime = loadRealE2eRuntime();
});

test.beforeEach(async ({ page }) => {
  await resetFaultProxy(runtime);
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
});

test.afterEach(async ({ page }) => {
  await page.goto("about:blank");
  await resetFaultProxy(runtime);
  for (const stream of TIER_STREAMS) await waitForZeroConsumers(runtime, stream, 30_000);
});

type Reveal = { readyState: number; videoWidth: number; videoHeight: number; status: string | null };

/**
 * Arms an in-page observer that records the live <video>'s own state at the
 * exact moment the switching overlay goes away -- not a poll that could land
 * a frame later. Read it back with readReveal().
 */
async function armRevealObserver(page: Page): Promise<void> {
  await page.evaluate(() => {
    const holder = window as unknown as { __switchReveal?: Promise<Reveal> };
    holder.__switchReveal = new Promise<Reveal>((resolve) => {
      let seen = false;
      const check = () => {
        const showing = document.body.innerText.includes("正在切换到");
        if (showing) {
          seen = true;
          return;
        }
        if (!seen) return;
        observer.disconnect();
        const video = document.querySelector<HTMLVideoElement>('[data-testid="camera-live-video"]');
        resolve({
          readyState: video?.readyState ?? -1,
          videoWidth: video?.videoWidth ?? 0,
          videoHeight: video?.videoHeight ?? 0,
          status: video?.getAttribute("data-preview-status") ?? null,
        });
      };
      const observer = new MutationObserver(check);
      observer.observe(document.body, { subtree: true, childList: true, characterData: true, attributes: true });
    });
  });
}

async function readReveal(page: Page, timeoutMs: number): Promise<Reveal> {
  return page.evaluate(async (ms) => {
    const holder = window as unknown as { __switchReveal?: Promise<Reveal> };
    if (!holder.__switchReveal) throw new Error("reveal observer was not armed");
    return Promise.race([
      holder.__switchReveal,
      new Promise<Reveal>((_, reject) => setTimeout(() => reject(new Error(`switching overlay still up after ${ms}ms`)), ms)),
    ]);
  }, timeoutMs);
}

test("1080 -> 720 -> 480 -> 1080: each switch holds the overlay until a real frame, moves the viewer to the new tier, empties the old one, and counts the generation up", async ({ page }) => {
  const exchanges = recordSignalExchanges(page);
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await waitForOneFlowingConsumer(runtime, "cam158_1080", 20_000);
  expect(exchanges).toHaveLength(1);

  const steps = [
    { radio: "标准 720p", word: "标准", quality: "720", stream: "cam158_720", previous: "cam158_1080" },
    { radio: "流畅 480p", word: "流畅", quality: "480", stream: "cam158_480", previous: "cam158_720" },
    { radio: "高清 1080p（默认）", word: "高清", quality: "1080", stream: "cam158_1080", previous: "cam158_480" },
  ] as const;

  for (const step of steps) {
    const before = exchanges.length;
    await armRevealObserver(page);
    await openLiveSettings(page);
    // POST /config replaces the previous step's (already spent) rule.
    await configureFaultProxy(runtime, HOLD_NEXT_WHEP_OFFER);
    await page.getByRole("radio", { name: step.radio }).click();

    const overlay = page.getByText(SWITCH_OVERLAY);
    await expect(overlay).toHaveText(`正在切换到${step.word}…`);
    // §0's layering rule: the sentence never carries the vocabulary of the cause.
    await expect(page.getByText(/关键帧|IDR|GOP|缓冲/)).toHaveCount(0);
    // No second cold start may be layered on top while this one is in flight.
    await openLiveSettings(page);
    await expect(page.getByRole("radio", { name: "流畅 480p" })).toBeDisabled();
    await expect(page.getByRole("radio", { name: "标准 720p" })).toBeDisabled();

    const reveal = await readReveal(page, FIRST_PICTURE_MS);
    expect(reveal.readyState, "the overlay cleared before the <video> had a real frame").toBeGreaterThanOrEqual(2);
    expect(reveal.videoWidth).toBeGreaterThan(0);
    expect(reveal.videoHeight).toBeGreaterThan(0);
    await expect(overlay).toHaveCount(0);
    await expectLivePicture(page, 10_000);
    await expectLivePictureAdvances(page);

    expect(exchanges).toHaveLength(before + 1);
    const exchange = exchanges[before]!;
    expect(exchange.status).toBe(201);
    expect(exchange.url).toContain(`quality=${step.quality}`);
    expect(exchange.sessionId, "a quality change keeps the viewing session").toBe(exchanges[0]!.sessionId);

    await waitForOneFlowingConsumer(runtime, step.stream, 30_000);
    await waitForZeroConsumers(runtime, step.previous, 30_000);

    await openLiveSettings(page);
    await expect(page.getByRole("radio", { name: step.radio })).toHaveAttribute("aria-checked", "true");
    await expect(page.getByRole("radio", { name: "流畅 480p" })).toBeEnabled();
  }

  expect(exchanges.map((exchange) => exchange.generation)).toEqual(["1", "2", "3", "4"]);
  expectStrictlyIncreasingGenerations(exchanges);
});

test("a picked quality survives a reload and the reloaded page plays that tier on its first attempt", async ({ page }) => {
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await openLiveSettings(page);
  await page.getByRole("radio", { name: "流畅 480p" }).click();
  await expect(page.getByText(SWITCH_OVERLAY)).toHaveCount(0, { timeout: FIRST_PICTURE_MS });
  await expectLivePicture(page, 10_000);

  // Opening the detail pushed ?detail=camera (dashboard-overview.tsx), and the
  // page reopens that detail from the URL on load -- so the reloaded page is
  // already on the camera detail, exactly what a viewer pressing reload sees.
  expect(new URL(page.url()).searchParams.get("detail")).toBe("camera");
  const exchanges = recordSignalExchanges(page);
  await page.reload();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
  await expectLivePicture(page, FIRST_PICTURE_MS);
  expect(exchanges.map((exchange) => exchange.status)).toEqual([201]);
  expect(exchanges[0]!.url).toContain("quality=480");
  await openLiveSettings(page);
  await expect(page.getByRole("radio", { name: "流畅 480p" })).toHaveAttribute("aria-checked", "true");
  await waitForOneFlowingConsumer(runtime, "cam158_480", 20_000);
});

test("prefers-reduced-motion: the switching overlay is fully shown at once, never left mid-fade", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await openLiveSettings(page);
  await configureFaultProxy(runtime, HOLD_NEXT_WHEP_OFFER);
  await page.getByRole("radio", { name: "标准 720p" }).click();

  const overlay = page.getByText(SWITCH_OVERLAY);
  await expect(overlay).toBeVisible();
  const opacity = await overlay.evaluate((node) => getComputedStyle(node).opacity);
  expect(Number(opacity)).toBe(1);
  await expect(overlay).toHaveCount(0, { timeout: FIRST_PICTURE_MS });
  await expectLivePicture(page, 10_000);
});
