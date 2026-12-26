import { expect, test, type Page } from "@playwright/test";
import {
  freezeClockAt, markIn, openCameraDetail, shownDay, stubApprovedDay, stubDetections, stubDetectionStream, visitsToday,
} from "../support/camera-timeline-fixtures";

// "有人出现" toasts (user, 2026-10-31: "应该是可以左滑删除的"): a swipe to the left dismisses one, a tap still jumps to the
// moment. A touch-capable page; the new-mark feed is a route stub at the browser boundary like the other timeline specs.
test.use({ serviceWorkers: "block", hasTouch: true, viewport: { width: 360, height: 780 } });

async function openWithToasts(page: Page) {
  const nowMs = await freezeClockAt(page, 10, 0);
  const visits = visitsToday(nowMs, { count: 3, spacingMinutes: 180, firstOffsetMinutes: 60 });
  await stubApprovedDay(page, nowMs, visits);
  const marks = [markIn(visits[0]!, "有人出现"), markIn(visits[1]!, "夜间有人")];
  await stubDetections(page, marks);
  await stubDetectionStream(page, marks);
  await openCameraDetail(page);
  await expect(page.getByTestId("camera-detection-toast")).toHaveCount(2);
  return { visits, marks };
}

/** A real finger: touchStart, a few touchMoves, touchEnd, through the browser's own input pipeline. */
async function swipe(page: Page, from: { x: number; y: number }, dx: number) {
  const client = await page.context().newCDPSession(page);
  await client.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
  for (let step = 1; step <= 6; step += 1) {
    await client.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + (dx * step) / 6, y: from.y }] });
  }
  await client.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await client.detach();
}

const center = async (page: Page, index: number) => {
  const box = await page.getByTestId("camera-detection-toast").nth(index).boundingBox();
  if (!box) throw new Error("no toast box");
  return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
};

test("a swipe to the left dismisses that toast and leaves the other", async ({ page }) => {
  await openWithToasts(page);
  const toasts = page.getByTestId("camera-detection-toast");
  const survivor = await toasts.nth(1).innerText();
  await swipe(page, await center(page, 0), -200);
  await expect(toasts).toHaveCount(1);
  expect(await toasts.first().innerText()).toBe(survivor);
  expect(await page.getByTestId("camera-playback").count(), "a swipe is not a tap").toBe(0);
});

test("a swipe to the right does not dismiss, and a short drag springs back", async ({ page }) => {
  await openWithToasts(page);
  const toasts = page.getByTestId("camera-detection-toast");
  await swipe(page, await center(page, 0), 200);
  await swipe(page, await center(page, 0), -20);
  await page.waitForTimeout(400);
  await expect(toasts).toHaveCount(2);
  expect(await page.getByTestId("camera-playback").count()).toBe(0);
});

test("a tap on the toast still jumps to that moment and closes it", async ({ page }) => {
  const { visits, marks } = await openWithToasts(page);
  const toasts = page.getByTestId("camera-detection-toast");
  const target = toasts.filter({ hasText: "夜间有人" });
  const box = (await target.boundingBox())!;
  await page.touchscreen.tap(box.x + box.width / 2, box.y + box.height / 2);
  await expect(toasts).toHaveCount(1);
  const player = page.getByTestId("camera-playback");
  await expect(player).toHaveAttribute("data-visit-start", new Date(visits[1]!.start).toISOString());
  await expect(player).toHaveAttribute("data-start-at", new Date(Date.parse(marks[1]!.instant) - 3000).toISOString());
  await expect(shownDay(page)).toBeVisible();
});

test("the keyboard can open and close a toast: Enter jumps, Escape closes", async ({ page }) => {
  const { visits } = await openWithToasts(page);
  const toasts = page.getByTestId("camera-detection-toast");
  await toasts.nth(0).focus();
  await page.keyboard.press("Escape");
  await expect(toasts).toHaveCount(1);
  await toasts.first().focus();
  await page.keyboard.press("Enter");
  await expect(toasts).toHaveCount(0);
  await expect(page.getByTestId("camera-playback")).toHaveAttribute("data-visit-start", new Date(visits[0]!.start).toISOString());
});

test("a focused toast offers an explicit close for a screen reader, which closes without opening", async ({ page }) => {
  await openWithToasts(page);
  const toasts = page.getByTestId("camera-detection-toast");
  // Urgent toasts are announced through the viewport's live region and stay out of the accessibility tree until F6 puts a reader in the viewport.
  await page.keyboard.press("F6");
  const close = toasts.nth(0).getByRole("button", { name: "关闭这条提醒" });
  await close.focus();
  await page.keyboard.press("Enter");
  await expect(toasts).toHaveCount(1);
  expect(await page.getByTestId("camera-playback").count(), "closing is not opening").toBe(0);
});
