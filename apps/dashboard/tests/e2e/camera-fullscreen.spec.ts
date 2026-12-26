import { expect, test } from "@playwright/test";
import { freezeClockAt, stubApprovedDay, visitsToday } from "../support/camera-timeline-fixtures";

// PLAN_GO2RTC.md §7.5 F6: mobile fullscreen/landscape for the camera live
// preview. Same service-worker blind spot as camera-live-preview.spec.ts
// (sw.js:24-26 re-issues same-origin /api/ requests from the worker
// context, where page.route() cannot see them) -- every test here stubs at
// least one /api/ route, so this is required at file scope for the same
// reason that file's own comment gives.
test.use({ serviceWorkers: "block" });

/**
 * Stubs the two calls CameraLivePreview makes before it has anything real to
 * negotiate against: the access probe (always "allowed", no ICE servers --
 * 档0 needs none) and the WHEP signalling POST (a 502, which is enough of an
 * answer to move the component off "connecting" without needing a real
 * upstream). Returns the running count of /api/v1/camera/signal calls so
 * callers can assert on it directly -- the central claim of every test in
 * this file is "toggling fullscreen must not cause a new one of these".
 */
async function stubCameraNegotiation(page: import("@playwright/test").Page): Promise<{ signalCalls: () => number }> {
  let signalCalls = 0;
  // Both AWAITED, not fire-and-forget: page.route() registration is itself
  // async, and page.goto() below must not be able to race ahead of it. Under
  // real CPU contention (this surfaced running both Playwright projects
  // concurrently, 2026-09-10) an unawaited route() occasionally loses that
  // race, the real (unstubbed) route answers instead, and the resulting
  // failure looks nothing like a stubbing problem -- here it was the
  // detail dialog never appearing at all, several layers away from the
  // actual cause.
  await page.route(
    (url) => url.pathname === "/api/v1/camera/access",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
  );
  await page.route(
    (url) => url.pathname === "/api/v1/camera/signal",
    (route) => {
      signalCalls += 1;
      return route.fulfill({
        status: 502,
        contentType: "application/json",
        headers: { "X-Request-Id": "fullscreen-test" },
        body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "fullscreen-test" } }),
      });
    },
  );
  return { signalCalls: () => signalCalls };
}

async function openCameraDetail(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
}

/**
 * requestFullscreen()/exitFullscreen() settle asynchronously -- a click that
 * triggers one does not mean document.fullscreenElement has already updated
 * by the time the click() call itself returns. expect.poll (rather than a
 * single expect(page.evaluate(...)).resolves...) is what gives that
 * transition room to actually finish before the assertion is judged.
 */
async function expectFullscreen(page: import("@playwright/test").Page, expected: boolean) {
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(expected);
}

test("a fullscreen toggle is offered, on a browser that actually supports one of the two real fullscreen paths", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);

  // Chromium (both the desktop and chromium-android projects this suite
  // runs) implements Element.requestFullscreen -- the "container" path
  // useCameraFullscreen's own doc comment describes -- so the button must be
  // offered here. This assertion is the honest version of "supported":
  // reading the SAME feature-detection condition the hook itself uses,
  // rather than asserting visibility unconditionally and hoping every CI
  // browser happens to support one of the two paths.
  const supportsContainerFullscreen = await page.evaluate(() => typeof document.exitFullscreen === "function" && typeof document.body.requestFullscreen === "function");
  test.skip(!supportsContainerFullscreen, "neither fullscreen path is supported by this browser -- nothing to assert");

  await expect(page.getByTestId("camera-fullscreen-toggle")).toBeVisible();
  await expect(page.getByRole("button", { name: "全屏播放" })).toBeVisible();
});

test("entering and leaving fullscreen actually toggles document.fullscreenElement, and the button's label follows it", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);

  const supportsContainerFullscreen = await page.evaluate(() => typeof document.exitFullscreen === "function" && typeof document.body.requestFullscreen === "function");
  test.skip(!supportsContainerFullscreen, "neither fullscreen path is supported by this browser -- nothing to assert");

  await expectFullscreen(page, false);

  await page.getByRole("button", { name: "全屏播放" }).click();
  await expectFullscreen(page, true);
  await expect(page.getByRole("button", { name: "退出全屏" })).toBeVisible();

  await page.getByRole("button", { name: "退出全屏" }).click();
  await expectFullscreen(page, false);
  await expect(page.getByRole("button", { name: "全屏播放" })).toBeVisible();
});

// This is the trap PLAN_GO2RTC.md §7.5 F6 named explicitly: fullscreen must
// never tear down or restart the WebRTC session. camera-live-preview.tsx's
// generationRef/hevcExcludedRef/transportRetryAttemptedRef are bounded,
// one-shot retry budgets that stop() spends by resetting, and
// iceSessionIdRef must survive an entire viewing session unchanged for
// PLAN_GO2RTC.md §7.2's server-side ICE downgrade decision to ever see a
// second request for the SAME session id. None of those refs are reachable
// from a browser test directly, but every single one of them is only ever
// touched from inside connectRung0 (called from stop()/handleStall/the
// mount effect) -- so the number of /api/v1/camera/signal requests is a
// faithful proxy: if fullscreen caused a remount, a stop(), or a
// reconnect, a new signal request is the unavoidable, observable
// consequence, exactly the same reasoning
// tests/e2e/camera-live-preview.spec.ts's own "no-bytes retry" test already
// relies on for the SAME refs from the opposite direction.
test("toggling fullscreen repeatedly never sends another /api/v1/camera/signal request -- the WebRTC session must survive it untouched", async ({ page }) => {
  const negotiation = await stubCameraNegotiation(page);
  await openCameraDetail(page);

  const supportsContainerFullscreen = await page.evaluate(() => typeof document.exitFullscreen === "function" && typeof document.body.requestFullscreen === "function");
  test.skip(!supportsContainerFullscreen, "neither fullscreen path is supported by this browser -- nothing to assert");

  // Let the one real connection attempt this mount makes settle before
  // toggling fullscreen -- otherwise a signal request that was already in
  // flight for an unrelated reason (the initial mount) could be mistaken for
  // one fullscreen caused.
  await expect.poll(() => negotiation.signalCalls()).toBeGreaterThanOrEqual(1);
  const callsBeforeToggling = negotiation.signalCalls();

  await page.getByRole("button", { name: "全屏播放" }).click();
  await expectFullscreen(page, true);
  await page.getByRole("button", { name: "退出全屏" }).click();
  await expectFullscreen(page, false);
  // A second cycle: the first exit is also where a browser's own automatic
  // screen.orientation "unlock" (spec-mandated on fullscreen exit) would run
  // if the lock attempt had actually succeeded -- covering that transition
  // too, not just entry.
  await page.getByRole("button", { name: "全屏播放" }).click();
  await expectFullscreen(page, true);
  await page.getByRole("button", { name: "退出全屏" }).click();
  await expectFullscreen(page, false);

  // A generous settle window for anything fullscreen might have kicked off
  // asynchronously (it should kick off nothing at all) to have shown up.
  await page.waitForTimeout(1_000);
  expect(negotiation.signalCalls(), "fullscreen toggling must not cause any additional WHEP signal request").toBe(callsBeforeToggling);
});

test("attempting screen.orientation.lock() never throws or surfaces an error to the viewer, whether or not the browser actually supports it", async ({ page }) => {
  stubCameraNegotiation(page);
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));

  await openCameraDetail(page);
  const supportsContainerFullscreen = await page.evaluate(() => typeof document.exitFullscreen === "function" && typeof document.body.requestFullscreen === "function");
  test.skip(!supportsContainerFullscreen, "neither fullscreen path is supported by this browser -- nothing to assert");

  await page.getByRole("button", { name: "全屏播放" }).click();
  await expectFullscreen(page, true);
  // screen.orientation.lock() is expected to REJECT here (this is a desktop
  // Chromium engine underneath both Playwright projects this suite runs,
  // real or viewport-emulated) -- the claim under test is that the
  // rejection is swallowed, never an uncaught error or a visible message.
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
    const { signalCalls } = await stubCameraNegotiation(page);
    await openCameraDetail(page);
    const container = page.getByTestId("camera-fullscreen-toggle").locator("xpath=..");
    await expect.poll(() => signalCalls()).toBeGreaterThan(0);
    const callsBefore = signalCalls();

    await page.getByTestId("camera-fullscreen-toggle").click();
    await expect(page.getByTestId("camera-fullscreen-toggle")).toHaveAttribute("aria-label", "退出全屏");
    expect(await page.evaluate(() => document.fullscreenElement)).toBeNull();
    // Rotated a quarter turn: its box is the whole 412×915 viewport.
    const box = await container.boundingBox();
    expect(box).not.toBeNull();
    // Within a pixel: the quarter turn lands on sub-pixel edges.
    const edges = { left: box!.x, top: box!.y, right: box!.x + box!.width, bottom: box!.y + box!.height };
    expect(Math.abs(edges.left), JSON.stringify(box)).toBeLessThanOrEqual(1);
    expect(Math.abs(edges.top), JSON.stringify(box)).toBeLessThanOrEqual(1);
    expect(Math.abs(edges.right - 412), JSON.stringify(box)).toBeLessThanOrEqual(1);
    expect(Math.abs(edges.bottom - 915), JSON.stringify(box)).toBeLessThanOrEqual(1);
    // Nothing of the page shows past it: the element on top at the screen's
    // corners belongs to the picture.
    const cornersInside = await container.evaluate((element) => [[4, 4], [408, 911]].every(([x, y]) => element.contains(document.elementFromPoint(x!, y!))));
    expect(cornersInside).toBe(true);

    await page.goBack();
    await expect(page.getByTestId("camera-fullscreen-toggle")).toHaveAttribute("aria-label", "全屏播放");
    await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
    const inline = await container.boundingBox();
    expect(Math.round(inline!.width)).toBeLessThan(412);
    expect(signalCalls(), "covering the screen must not reconnect").toBe(callsBefore);
  });

  test("old WebView without dvh still fills portrait and follows rotation using pixel dimensions", async ({ page }) => {
    const { signalCalls } = await stubCameraNegotiation(page);
    await page.setViewportSize({ width: 360, height: 780 });
    await openCameraDetail(page);
    const container = page.getByTestId("camera-fullscreen-toggle").locator("xpath=..");
    await expect.poll(() => signalCalls()).toBeGreaterThan(0);
    const callsBefore = signalCalls();
    // Discard unsupported dynamic viewport declarations as the old engine does.
    await page.evaluate(() => {
      const discardDvh = () => {
        for (const node of document.querySelectorAll<HTMLElement>('[style]')) {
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
      expect(await container.evaluate(node => /^\d+(\.\d+)?px$/.test(node.style.width) && /^\d+(\.\d+)?px$/.test(node.style.height))).toBe(true);
    }
    await page.getByTestId("camera-fullscreen-toggle").click();
    await expect(page.getByTestId("camera-fullscreen-toggle")).toHaveAttribute("aria-label", "全屏播放");
    expect(signalCalls()).toBe(callsBefore);
  });

  test("recording playback in the old WebView covers the viewport and returns to the same player", async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    const nowMs = await freezeClockAt(page, 10, 0);
    await stubApprovedDay(page, nowMs, visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 }));
    await stubCameraNegotiation(page);
    await openCameraDetail(page);
    await page.getByTestId("camera-visit-play").click();
    const toggle = page.getByTestId("camera-playback-fullscreen-toggle");
    const container = toggle.locator("xpath=../..");
    const video = await container.locator("video").elementHandle();
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-label", "退出全屏");
    await expect.poll(async () => {
      const box = await container.boundingBox();
      return box ? Math.max(Math.abs(box.x), Math.abs(box.y), Math.abs(box.width - 360), Math.abs(box.height - 780)) : Infinity;
    }).toBeLessThanOrEqual(1);
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-label", "全屏播放");
    expect(await video?.evaluate(node => node.isConnected)).toBe(true);
  });
});
