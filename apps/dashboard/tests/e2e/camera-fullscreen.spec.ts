import { expect, test, type Page } from "@playwright/test";
import { freezeClockAt } from "../support/camera-timeline-fixtures";
import {
  allocateTestDay,
  applyCameraSessionCookie,
  expectLivePicture,
  leaveCameraPage,
  loadRealE2eRuntime,
  openCameraDetail,
  recordSignalExchanges,
  resetRealCameraTables,
  seedApprovedDay,
  SHANGHAI_TIMEZONE,
  visitStartsOn,
  type RealE2eRuntime,
  type SignalExchange,
} from "../support/real-e2e-env";

// PLAN_GO2RTC.md §7.5 F6: mobile fullscreen/landscape for the camera live
// preview, over the REAL live stream: a real credential, the real go2rtc
// answering the real WHEP offer, a real decoded picture in the <video>. The
// central claim -- "toggling fullscreen must never tear down or restart the
// WebRTC session" -- is read off the real wire: every POST to
// /api/v1/camera/signal the browser really sends is recorded (observation
// only), and fullscreen must not add one.

test.use({ serviceWorkers: "block", timezoneId: SHANGHAI_TIMEZONE });

const FIRST_PICTURE_MS = 60_000;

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

/** Opens the detail with a real credential and waits for the real live picture; returns the live signalling record. */
async function openLiveDetail(page: Page): Promise<SignalExchange[]> {
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
  const exchanges = recordSignalExchanges(page);
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await expect.poll(() => exchanges.filter((exchange) => exchange.status !== null).length).toBeGreaterThanOrEqual(1);
  return exchanges;
}

/**
 * requestFullscreen()/exitFullscreen() settle asynchronously; expect.poll
 * gives that transition room to finish before the assertion is judged.
 */
async function expectFullscreen(page: Page, expected: boolean) {
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(expected);
}

async function supportsContainerFullscreen(page: Page): Promise<boolean> {
  return page.evaluate(() => typeof document.exitFullscreen === "function" && typeof document.body.requestFullscreen === "function");
}

test("a fullscreen toggle is offered over the real live picture, on a browser that supports one of the two real fullscreen paths", async ({ page }) => {
  await openLiveDetail(page);
  test.skip(!(await supportsContainerFullscreen(page)), "neither fullscreen path is supported by this browser -- nothing to assert");

  await expect(page.getByTestId("camera-fullscreen-toggle")).toBeVisible();
  await expect(page.getByRole("button", { name: "全屏播放" })).toBeVisible();
});

test("entering and leaving fullscreen actually toggles document.fullscreenElement, the button follows, and the picture keeps playing", async ({ page }) => {
  await openLiveDetail(page);
  test.skip(!(await supportsContainerFullscreen(page)), "neither fullscreen path is supported by this browser -- nothing to assert");

  await expectFullscreen(page, false);
  await page.getByRole("button", { name: "全屏播放" }).click();
  await expectFullscreen(page, true);
  await expect(page.getByRole("button", { name: "退出全屏" })).toBeVisible();
  // The same real decoded picture, now covering the screen.
  await expectLivePicture(page, 10_000);

  await page.getByRole("button", { name: "退出全屏" }).click();
  await expectFullscreen(page, false);
  await expect(page.getByRole("button", { name: "全屏播放" })).toBeVisible();
  await expectLivePicture(page, 10_000);
});

// The trap PLAN_GO2RTC.md §7.5 F6 named: every retry budget and the session id
// live behind connectRung0, so a new signal POST is the unavoidable,
// observable consequence of a remount, a stop() or a reconnect.
test("toggling fullscreen repeatedly never sends another /api/v1/camera/signal request -- the real WebRTC session survives it untouched", async ({ page }) => {
  const exchanges = await openLiveDetail(page);
  test.skip(!(await supportsContainerFullscreen(page)), "neither fullscreen path is supported by this browser -- nothing to assert");
  const signalPostsBeforeToggling = exchanges.length;

  for (let cycle = 0; cycle < 2; cycle += 1) {
    await page.getByRole("button", { name: "全屏播放" }).click();
    await expectFullscreen(page, true);
    await page.getByRole("button", { name: "退出全屏" }).click();
    await expectFullscreen(page, false);
  }

  // A generous settle window for anything fullscreen might have kicked off (it should kick off nothing).
  await page.waitForTimeout(1_000);
  expect(exchanges.length, "fullscreen toggling must not cause any additional WHEP signal request").toBe(signalPostsBeforeToggling);
  await expectLivePicture(page, 10_000);
});

test("attempting screen.orientation.lock() never throws or surfaces an error to the viewer, whether or not the browser supports it", async ({ page }) => {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  await openLiveDetail(page);
  test.skip(!(await supportsContainerFullscreen(page)), "neither fullscreen path is supported by this browser -- nothing to assert");

  await page.getByRole("button", { name: "全屏播放" }).click();
  await expectFullscreen(page, true);
  await page.waitForTimeout(500);

  expect(pageErrors).toEqual([]);
  await expect(page.getByText(/NotSupportedError|SecurityError/i)).toHaveCount(0);
});

// The home-energy Android app is a WebView whose WebChromeClient has no
// onShowCustomView: requestFullscreen() never settles there (measured over
// adb, 2026-09-26). Inside it -- recognised by the "; wv)" user-agent token
// -- the picture covers the screen on its own, turned to landscape on an
// upright phone, and the back key leaves the picture rather than the page.
test.describe("inside the Android app's WebView", () => {
  test.use({
    viewport: { width: 412, height: 915 },
    userAgent: "Mozilla/5.0 (Linux; Android 13; V2134A Build/TP1A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36",
  });

  test("fullscreen covers the whole upright screen in landscape, without the Fullscreen API, and back returns to the page", async ({ page }) => {
    const exchanges = await openLiveDetail(page);
    const container = page.getByTestId("camera-fullscreen-toggle").locator("xpath=..");
    const signalPostsBefore = exchanges.length;

    await page.getByTestId("camera-fullscreen-toggle").click();
    await expect(page.getByTestId("camera-fullscreen-toggle")).toHaveAttribute("aria-label", "退出全屏");
    expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
    // Rotated a quarter turn: its box is the whole 412×915 viewport, within a pixel.
    const box = await container.boundingBox();
    expect(box).not.toBeNull();
    const edges = { left: box!.x, top: box!.y, right: box!.x + box!.width, bottom: box!.y + box!.height };
    expect(Math.abs(edges.left), JSON.stringify(box)).toBeLessThanOrEqual(1);
    expect(Math.abs(edges.top), JSON.stringify(box)).toBeLessThanOrEqual(1);
    expect(Math.abs(edges.right - 412), JSON.stringify(box)).toBeLessThanOrEqual(1);
    expect(Math.abs(edges.bottom - 915), JSON.stringify(box)).toBeLessThanOrEqual(1);
    // Nothing of the page shows past it: the element on top at the corners belongs to the picture.
    const cornersInside = await container.evaluate((element) => [[4, 4], [408, 911]].every(([x, y]) => element.contains(document.elementFromPoint(x!, y!))));
    expect(cornersInside).toBe(true);
    await expectLivePicture(page, 10_000);

    await page.goBack();
    await expect(page.getByTestId("camera-fullscreen-toggle")).toHaveAttribute("aria-label", "全屏播放");
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
    const inline = await container.boundingBox();
    expect(Math.round(inline!.width)).toBeLessThan(412);
    expect(exchanges.length, "covering the screen must not reconnect").toBe(signalPostsBefore);
  });

  test("old WebView without dvh still fills portrait and follows rotation using pixel dimensions", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    const exchanges = await openLiveDetail(page);
    const container = page.getByTestId("camera-fullscreen-toggle").locator("xpath=..");
    const signalPostsBefore = exchanges.length;
    // Discard unsupported dynamic viewport declarations as the old engine does.
    await page.evaluate(() => {
      const discardDvh = () => {
        for (const node of document.querySelectorAll<HTMLElement>("[style]")) {
          if (node.style.width.includes("dvh")) node.style.removeProperty("width");
          if (node.style.height.includes("dvh")) node.style.removeProperty("height");
        }
      };
      new MutationObserver(discardDvh).observe(document.body, { subtree: true, attributes: true, attributeFilter: ["style"] });
      discardDvh();
    });
    await page.getByTestId("camera-fullscreen-toggle").click();
    for (const viewport of [{ width: 360, height: 780 }, { width: 780, height: 360 }, { width: 360, height: 700 }]) {
      await page.setViewportSize(viewport);
      await expect.poll(async () => {
        const box = await container.boundingBox();
        return box ? Math.max(Math.abs(box.x), Math.abs(box.y), Math.abs(box.width - viewport.width), Math.abs(box.height - viewport.height)) : Infinity;
      }).toBeLessThanOrEqual(1);
      expect(await container.evaluate((node) => /^\d+(\.\d+)?px$/.test(node.style.width) && /^\d+(\.\d+)?px$/.test(node.style.height))).toBe(true);
    }
    await page.getByTestId("camera-fullscreen-toggle").click();
    await expect(page.getByTestId("camera-fullscreen-toggle")).toHaveAttribute("aria-label", "全屏播放");
    expect(exchanges.length).toBe(signalPostsBefore);
  });

  test("a real recording playing in the old WebView covers the viewport and returns to the same player", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    const day = await allocateTestDay(runtime);
    await freezeClockAt(page, day, 10, 0);
    await seedApprovedDay(runtime, page.context(), day, visitStartsOn(day, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 }));
    await openCameraDetail(page);

    await page.getByTestId("camera-visit-play").click();
    // A real recording, really decoded: the player's progress bar is up and frames are presented.
    await expect(page.getByTestId("camera-playback-progress")).toBeVisible({ timeout: 30_000 });
    const toggle = page.getByTestId("camera-playback-fullscreen-toggle");
    const container = toggle.locator("xpath=../..");
    const video = await container.locator("video").elementHandle();
    await expect.poll(() => video!.evaluate((node: HTMLVideoElement) => node.readyState >= 2 && node.videoWidth > 0), { timeout: 30_000 }).toBe(true);

    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-label", "退出全屏");
    await expect.poll(async () => {
      const box = await container.boundingBox();
      return box ? Math.max(Math.abs(box.x), Math.abs(box.y), Math.abs(box.width - 360), Math.abs(box.height - 780)) : Infinity;
    }).toBeLessThanOrEqual(1);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-label", "全屏播放");
    // The same <video> element, still attached: the player was never rebuilt.
    expect(await video?.evaluate((node) => node.isConnected)).toBe(true);
  });
});
