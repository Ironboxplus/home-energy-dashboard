import { expect, test } from "@playwright/test";
import { applyApprovedCameraSession } from "../support/camera-approved-session";

// Real Next page, recording catalogue, WebRTC data transport and browser decoder.
// No request interception, clock replacement, synthetic recordings or player aliases.
test.use({
  serviceWorkers: "block",
  launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] },
});
test("real camera header, recorded playback, fullscreen and historical date stay usable on narrow screens", async ({
  page,
}, info) => {
  test.setTimeout(90_000);
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await applyApprovedCameraSession(page);
  await page.goto("/?detail=camera", { waitUntil: "domcontentloaded" });
  const date = page.getByTestId("camera-day-calendar");
  await expect(date).toBeVisible({ timeout: 30_000 });
  for (const width of [320, 360, 412]) {
    await page.setViewportSize({ width, height: 840 });
    // The status pill (camera state + Qwen and YOLO dots) is one line in the dialog's title row; the date row is one line too.
    const pill = page.getByTestId("camera-observability-badge");
    for (const el of [pill, date])
      expect((await el.boundingBox())!.height).toBe(32);
    const pager = (await page.getByTestId("camera-day-pager").boundingBox())!,
      coverage = (await page.getByTestId("camera-day-coverage").boundingBox())!;
    expect(coverage.y).toBeGreaterThanOrEqual(pager.y + pager.height);
    expect(await date.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
      true,
    );
  }
  await page.setViewportSize({ width: 320, height: 840 });
  await page.getByTestId("camera-visit-play").click();
  const video = page.locator('[data-testid="camera-playback"] video');
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => el.readyState), {
      timeout: 30_000,
    })
    .toBeGreaterThanOrEqual(2);
  const started = await video.evaluate(
    (el: HTMLVideoElement) => el.currentTime,
  );
  await expect
    .poll(() => video.evaluate((el: HTMLVideoElement) => el.currentTime), {
      timeout: 15_000,
    })
    .toBeGreaterThan(started + 0.2);
  await page.getByTestId("camera-playback-fullscreen-toggle").click();
  await page.getByTestId("camera-playback-speed").click();
  const menu = page.getByTestId("camera-playback-speed-menu");
  expect(
    await menu.evaluate((el) =>
      Boolean(el.closest('[data-fullscreen="true"]')),
    ),
  ).toBe(true);
  const box = (await menu.boundingBox())!;
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(320);
  await page.keyboard.press("Escape");
  await page.getByTestId("camera-playback-fullscreen-toggle").click();
  await page.getByTestId("camera-playback-close").click();
  await page.getByTestId("camera-day-older").click();
  await expect(date).toHaveCount(1);
  await expect(date.getByTestId("camera-day-label")).not.toHaveText("今天");
  expect(await date.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(
    true,
  );
  await page.screenshot({ path: info.outputPath("real-camera-controls.png") });
  expect(errors).toEqual([]);
  await page.goto("about:blank");
});
