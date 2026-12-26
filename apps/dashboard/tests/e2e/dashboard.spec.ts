import { expect, test } from "@playwright/test";
import type { Locator, Page } from "@playwright/test";
import { applyApprovedCameraSession } from "../support/camera-approved-session";

// Every test in this file loads "/" against the real production server, so
// the home card's camera snapshot really is requested (not stubbed). A
// fresh browser context has no approved session, and PLAN_GO2RTC.md's
// "阶段三验收总跑" section records exactly why that must be fixed at the
// fixture level (approve a device, the way a real returning household
// member's browser already is) rather than by widening
// CAMERA_SNAPSHOT_NOISE below to also tolerate 401 -- see
// tests/support/camera-approved-session.ts's own comment for the full
// argument. Harmless for tests here that never inspect console errors.
test.beforeEach(async ({ page }) => {
  await applyApprovedCameraSession(page);
});

type CalendarCell = {
  date: string;
  status: "observed" | "pending" | "missing" | "future";
  kwh: string | null;
};

type DashboardApiProbe = {
  status: number;
  etag: string | null;
  cachedStatus: number;
  calendar: CalendarCell[];
  solarSampleCount: number;
  solarPower: string | null;
};

// The camera card's snapshot <img> (camera-snapshot-cover.tsx) hits a real
// LAN device (Agent DVR) that, like Home Assistant elsewhere in this suite,
// is not guaranteed reachable in every environment this runs in. Chromium
// logs a "Failed to load resource" console line for a failed <img> load
// regardless of the component's own graceful onError handling (the honest
// "摄像头暂时无法连接" state), so every strict "no console errors" assertion
// in this file that loads "/" must allow exactly this one expected line
// through, the same way the rate-limit test below already allows its own
// expected real 429.
const CAMERA_SNAPSHOT_NOISE = /Failed to load resource: the server responded with a status of 503/;

function recordBrowserErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  return { consoleErrors, pageErrors };
}

async function readDashboardApi(page: Page): Promise<DashboardApiProbe> {
  return page.evaluate(async () => {
    const first = await fetch("/api/v1/dashboard");
    const etag = first.headers.get("etag");
    const payload = await first.json() as {
      calendar?: { grid_daily_window?: { cells?: CalendarCell[] } };
      realtime?: { solar_power_samples?: unknown[] };
      summary?: { solar_power_w?: string | null };
    };
    const cached = await fetch("/api/v1/dashboard", { headers: { "If-None-Match": etag ?? "" } });
    return {
      status: first.status,
      etag,
      cachedStatus: cached.status,
      calendar: payload.calendar?.grid_daily_window?.cells ?? [],
      solarSampleCount: payload.realtime?.solar_power_samples?.length ?? 0,
      solarPower: payload.summary?.solar_power_w ?? null,
    };
  });
}

async function expectValidCanvases(container: Page | Locator, minimum: number): Promise<void> {
  const canvases = container.locator("canvas");
  await expect.poll(async () => canvases.count()).toBeGreaterThanOrEqual(minimum);
  const dimensions = await canvases.evaluateAll((elements) => elements.map((element) => {
    const canvas = element as HTMLCanvasElement;
    return {
      cssWidth: canvas.getBoundingClientRect().width,
      cssHeight: canvas.getBoundingClientRect().height,
      bitmapWidth: canvas.width,
      bitmapHeight: canvas.height,
    };
  }));
  expect(dimensions.slice(0, minimum).every((dimension) => dimension.cssWidth > 0 && dimension.cssHeight > 0 && dimension.bitmapWidth > 0 && dimension.bitmapHeight > 0)).toBe(true);
}

test("real production dashboard renders both energy domains and navigates through accessible details without browser errors", async ({ page }) => {
  const errors = recordBrowserErrors(page);
  await page.emulateMedia({ reducedMotion: "reduce" });
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);

  await expect(page.getByRole("button", { name: "打开国家用电详情" })).toBeVisible();
  await expect(page.getByRole("button", { name: "打开逆变器详情" })).toBeVisible();
  await expect(page.getByText("逆变器", { exact: true })).toBeVisible();
  await expect(page.getByText("先展示最近缓存", { exact: false })).toHaveCount(0);
  await expectValidCanvases(page, 1);

  const api = await readDashboardApi(page);
  expect(api.status).toBe(200);
  expect(api.etag).toMatch(/^"[a-f0-9]{64}"$/);
  expect(api.cachedStatus).toBe(304);
  // Widened from a fixed 30-day lookback to the full accumulated history
  // (buildFullHistoryShanghaiCalendarWindow); a real seeded/production run
  // must not pin an exact day count that grows over time.
  expect(api.calendar.length).toBeGreaterThanOrEqual(30);
  expect(api.solarPower).toMatch(/^\d+$/);

  expect(errors.consoleErrors.filter((message) => !CAMERA_SNAPSHOT_NOISE.test(message))).toEqual([]);
  expect(errors.pageErrors).toEqual([]);
});

test("real public API preserves ETag, refresh and rate-limit behavior", async ({ page, request }, testInfo) => {
  const errors = recordBrowserErrors(page);
  const response = await page.goto("/");
  expect(response?.status()).toBe(200);
  const api = await readDashboardApi(page);
  expect(api.status).toBe(200);
  expect(api.etag).toMatch(/^"[a-f0-9]{64}"$/);
  expect(api.cachedStatus).toBe(304);

  // The Android project still exercises the same real GET/ETag path. Only one
  // production browser may consume the public write quota during this run.
  if (testInfo.project.name === "chromium-desktop") {
    // C5: the manual refresh button lives in the status Sheet, not the home
    // screen. Its first real click is what actually consumes the one shared
    // rate-limit window for this run (the browser cannot set x-forwarded-for,
    // so every same-origin caller here shares one subject bucket).
    const statusButton = page.getByRole("button", { name: /运行正常|连接中|\d+项(?:异常|延迟)/ });
    await statusButton.click();
    const refreshButton = page.getByTestId("refresh-button");
    await expect(refreshButton).toBeVisible();
    await refreshButton.click();
    // Real HA is not guaranteed to be reachable in every environment this
    // suite runs in; a real successful write and a real "upstream
    // unavailable" 503 are both legitimate real outcomes for the very first
    // call. What this test actually proves is the real rate limiter: the very
    // next call in this same window — whether direct HTTP or another real
    // button press — must be genuinely blocked.
    // Scoped to the aria-live notice region: the same copy is also mirrored
    // onto the button's own label (redundant confirmatory text for elderly
    // users), so an unscoped getByText() would match both and be ambiguous.
    const notice = page.getByRole("status");
    await expect(notice.getByText(/已更新，写入 \d+ 条|上游暂未响应，仍显示最近数据/)).toBeVisible({ timeout: 10_000 });

    // Use Playwright's real HTTP client for the expected 429. Chromium reports
    // an intentionally rate-limited page fetch as a console error even though
    // the response is the behavior under test.
    const headers = { Origin: new URL(page.url()).origin };
    const second = await request.post("/api/v1/refresh", { headers });
    expect(second.status()).toBe(429);
    await expect(second.json()).resolves.toMatchObject({ error: { code: "rate_limited" } });

    // The button's own next real click must reflect that same real 429.
    await refreshButton.click();
    await expect(notice.getByText("刚刚已刷新，请稍后再试")).toBeVisible({ timeout: 10_000 });
  }

  // Chromium always logs a "Failed to load resource" console line for any
  // non-2xx network response, independent of how gracefully the page's own
  // JS handles it — the real browser-driven click above intentionally
  // provokes a real 429, so this one specific, expected line is filtered
  // out here rather than masking any other unexpected console error. The
  // camera card's own possible 503 (CAMERA_SNAPSHOT_NOISE, see its comment
  // near the top of this file) is the same class of noise for a different
  // real upstream, filtered the same way.
  const expectedRateLimitNoise = /Failed to load resource: the server responded with a status of 429/;
  expect(errors.consoleErrors.filter((message) => !expectedRateLimitNoise.test(message) && !CAMERA_SNAPSHOT_NOISE.test(message))).toEqual([]);
  expect(errors.pageErrors).toEqual([]);
});

test.describe("320px mobile layout", () => {
  test.use({ viewport: { width: 320, height: 720 }, isMobile: true, hasTouch: true });

  test("has no horizontal overflow while both domain cards remain operable", async ({ page }) => {
    const errors = recordBrowserErrors(page);
    const response = await page.goto("/");
    expect(response?.status()).toBe(200);
    await expect(page.getByRole("button", { name: "打开国家用电详情" })).toBeVisible();
    await expect(page.getByRole("button", { name: "打开逆变器详情" })).toBeVisible();
    const viewport = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
    expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 1);
    // See the camera-snapshot 503 comment further up this file for why this
    // one status is filtered rather than asserted away entirely.
    expect(errors.consoleErrors.filter((message) => !CAMERA_SNAPSHOT_NOISE.test(message))).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  });

  test("system status Sheet and manual refresh button stay usable at 320px (C4/C5/C6)", async ({ page }) => {
    const errors = recordBrowserErrors(page);
    const response = await page.goto("/");
    expect(response?.status()).toBe(200);
    const statusButton = page.getByRole("button", { name: /运行正常|连接中|\d+项(?:异常|延迟)/ });
    await statusButton.click();
    const statusDialog = page.getByRole("dialog");
    await expect(statusDialog.getByText("系统状态", { exact: true })).toBeVisible();
    const refreshButton = page.getByTestId("refresh-button");
    await expect(refreshButton).toBeVisible();
    const refreshBox = await refreshButton.boundingBox();
    // Elderly-first minimum touch target height.
    expect(refreshBox?.height).toBeGreaterThanOrEqual(40);
    const viewport = await page.evaluate(() => ({ scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }));
    expect(viewport.scrollWidth).toBeLessThanOrEqual(viewport.clientWidth + 1);
    expect(errors.consoleErrors.filter((message) => !CAMERA_SNAPSHOT_NOISE.test(message))).toEqual([]);
    expect(errors.pageErrors).toEqual([]);
  });
});
