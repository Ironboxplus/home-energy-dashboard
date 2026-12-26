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
 * Moves the BROWSER's "now" to `hours:minutes` on `day` (Shanghai wall clock;
 * specs using this run the browser with timezoneId Asia/Shanghai) before
 * navigation, and returns that instant. Only the page's wall-clock `Date` is
 * shifted -- the server, its clock, every request and every response stay
 * real. It is what lets a test own one past day (allocateTestDay) and still
 * have the timeline open on it as "今天".
 *
 * A constant OFFSET, not a frozen instant, and not Playwright's page clock at
 * all: CI traces showed page.clock.setFixedTime leaving motion/react's
 * animations stuck at t = 0 (the dialog's exit never finishing, an
 * `AnimatePresence mode="wait"` never letting the playback player in, the
 * outgoing day card staying in the DOM, the drag preview stuck mid-air).
 * Here no-argument `new Date()` and `Date.now()` read the real clock plus a
 * fixed offset, so time keeps flowing at its real rate from `nowMs`; every
 * `new Date(value)`, `Date.parse` and `Date.UTC` is the native one untouched,
 * and `instanceof Date` still holds. performance.now, requestAnimationFrame,
 * timers and the Web Animations API are never touched, so animations,
 * gestures, WebRTC and the stats poll all run natively.
 */
export async function freezeClockAt(page: Page, day: TestDay, hours: number, minutes: number): Promise<number> {
  const nowMs = day.midnightMs + hours * HOUR_MS + minutes * 60_000;
  await page.addInitScript(({ targetMs }: { targetMs: number }) => {
    const RealDate = Date;
    const offset = targetMs - RealDate.now();
    const shiftedNow = (): number => RealDate.now() + offset;
    const ShiftedDate = function (this: unknown, ...args: unknown[]): Date | string {
      // Called without `new`, Date() returns the current time as a string.
      if (new.target === undefined) return new RealDate(shiftedNow()).toString();
      return Reflect.construct(RealDate, args.length === 0 ? [shiftedNow()] : args, new.target) as Date;
    } as unknown as DateConstructor;
    Object.setPrototypeOf(ShiftedDate, RealDate);
    Object.defineProperty(ShiftedDate, "prototype", { value: RealDate.prototype });
    Object.defineProperty(ShiftedDate, "now", { value: shiftedNow, writable: true, configurable: true });
    Object.defineProperty(ShiftedDate, "parse", { value: RealDate.parse, writable: true, configurable: true });
    Object.defineProperty(ShiftedDate, "UTC", { value: RealDate.UTC, writable: true, configurable: true });
    (globalThis as { Date: DateConstructor }).Date = ShiftedDate;
  }, { targetMs: nowMs });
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
