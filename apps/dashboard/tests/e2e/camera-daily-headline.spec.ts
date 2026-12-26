import { expect, test } from "@playwright/test";
import {
  applyCameraSessionCookie,
  DAY_MS,
  leaveCameraPage,
  loadRealE2eRuntime,
  resetRealCameraTables,
  seedDailyNarrative,
  shanghaiDateKey,
  SHANGHAI_TIMEZONE,
  type RealE2eRuntime,
} from "../support/real-e2e-env";

// F4: PLAN_CAMERA.md §5.1's "卡片正文一句话" -- the home card must show the
// day's narrative sentence directly, without the viewer opening the detail
// dialog, and an unapproved device must never see one.
//
// Against the real stack: the sentence is written through the real ingest
// route (POST /api/v1/camera/narrative/daily with the real ingest token, the
// way `.11`'s nightly batch writes it) into the real SQLite database, and the
// real home page reads it back through the real access gate. The card reads
// YESTERDAY's row (use-camera-daily-headline.ts) by the browser's local date,
// so the browser runs in Asia/Shanghai and the row is keyed by Shanghai's
// yesterday -- the same calendar the server and the batch use.

test.use({ serviceWorkers: "block", timezoneId: SHANGHAI_TIMEZONE });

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

function yesterdayKey(): string {
  return shanghaiDateKey(Date.now() - DAY_MS);
}

test("yesterday's narrative sentence, really ingested, renders on the home card without opening the detail dialog", async ({ page }) => {
  await seedDailyNarrative(runtime, { date: yesterdayKey(), status: "reported", summary: "上午有人来过一次，下午一直没人。" });
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);

  await page.goto("/");
  const card = page.getByTestId("domain-card-camera");
  await expect(card).toBeVisible();

  // No dialog interaction anywhere above this line -- the sentence must
  // already be on the card.
  await expect(card.getByTestId("camera-daily-headline")).toHaveText("上午有人来过一次，下午一直没人。");
});

test("a fault day renders the fixed fault sentence and styling right on the card, never the system's raw reason", async ({ page }) => {
  await seedDailyNarrative(runtime, { date: yesterdayKey(), status: "fault", summary: "检测服务在线但未在正常工作（armed=false），疑似侦测链路中断。" });
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);

  await page.goto("/");
  const headline = page.getByTestId("domain-card-camera").getByTestId("camera-daily-headline");
  await expect(headline).toHaveText("摄像头出问题了，今天没能正常记录。");
  await expect(headline).toHaveAttribute("data-state", "fault");
});

test("an unapproved device sees no narrative sentence at all, even though a real one is stored -- never a guessed or placeholder line", async ({ page }) => {
  // A real sentence exists for exactly the day the card asks about; the only
  // thing standing between it and this browser is the real access gate.
  await seedDailyNarrative(runtime, { date: yesterdayKey(), status: "reported", summary: "这句话只有被批准的设备才能看到。" });

  const dailyRead = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/camera/narrative/daily");
  await page.goto("/");
  const card = page.getByTestId("domain-card-camera");
  await expect(card).toBeVisible();
  // The server really refused it (no credential cookie in this browser).
  expect((await dailyRead).status()).toBe(401);
  await page.waitForTimeout(1_000);
  await expect(card.getByTestId("camera-daily-headline")).toHaveCount(0);
  await expect(page.getByText("这句话只有被批准的设备才能看到。")).toHaveCount(0);
});

// The complement of camera-live-preview.spec.ts's "the home screen does not
// probe or signal for the camera before the card is opened": narrative/daily
// is a deliberate home-screen read, so it must fire, while the live preview's
// access probe and signalling must not.
test("the home card's narrative read hits narrative/daily, never the live-preview access/signal routes", async ({ page }) => {
  await seedDailyNarrative(runtime, { date: yesterdayKey(), status: "reported", summary: "今天一天没有活动。" });
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
  const cameraCalls: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/v1/camera/")) cameraCalls.push(path);
  });

  await page.goto("/");
  await expect(page.getByTestId("domain-card-camera").getByTestId("camera-daily-headline")).toHaveText("今天一天没有活动。");

  expect(cameraCalls.some((path) => path.startsWith("/api/v1/camera/narrative/daily"))).toBe(true);
  expect(cameraCalls.some((path) => path.startsWith("/api/v1/camera/access"))).toBe(false);
  expect(cameraCalls.some((path) => path.startsWith("/api/v1/camera/signal"))).toBe(false);
});
