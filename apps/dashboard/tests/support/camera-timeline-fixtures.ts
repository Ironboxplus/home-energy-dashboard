import { expect, type Locator, type Page } from "@playwright/test";
import { HOUR_MS, type TestDay } from "./real-e2e-env";

/**
 * Navigation shared by the camera timeline specs. Nothing here answers a
 * request: the data a timeline spec shows is written into the real stack
 * through tests/support/real-e2e-env.ts (seedApprovedDay, seedNarrativeEvents,
 * seedLiveStatus, seedDetections, seedDetectionStatus) and read back by the
 * real page from the real routes.
 */

export type { Span, TestDay } from "./real-e2e-env";

/**
 * Pins the BROWSER's "now" to `hours:minutes` on `day` (Shanghai wall clock;
 * specs using this run the browser with timezoneId Asia/Shanghai) before
 * navigation, and returns that instant. Only the page's Date is pinned -- the
 * server, its clock, every request and every response stay real. It is what
 * lets a test own one past day (allocateTestDay) and still have the timeline
 * open on it as "今天".
 *
 * setFixedTime, not install: install also fakes timers and
 * requestAnimationFrame, which leaves every motion exit animation (day and
 * visit switches) frozen half-way and the outgoing card in the DOM forever.
 */
export async function freezeClockAt(page: Page, day: TestDay, hours: number, minutes: number): Promise<number> {
  const nowMs = day.midnightMs + hours * HOUR_MS + minutes * 60_000;
  await page.clock.setFixedTime(nowMs);
  return nowMs;
}

export async function openCameraDetail(page: Page): Promise<void> {
  await page.goto("/");
  // SSR controls can appear before their client handlers during a cold build.
  await page.waitForFunction(() => {
    const button = document.querySelector('button[aria-label="打开家里摄像头详情"]');
    return button && Object.keys(button).some((key) => key.startsWith("__reactProps$"));
  });
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
}

/** The one day card on screen. */
export function shownDay(page: Page): Locator {
  return page.getByTestId("camera-timeline").locator('section[data-testid^="camera-day-2"]');
}

/** The day is always open now (camera-timeline-days.ts); this only waits for it. */
export async function expandShownDay(page: Page): Promise<Locator> {
  const day = shownDay(page);
  await expect(day).toHaveCount(1);
  return day;
}
