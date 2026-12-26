import { expect, test } from "@playwright/test";

// F4: PLAN_CAMERA.md §5.1's "卡片正文一句话" -- the home card must show
// today's narrative sentence directly, without the viewer opening the
// detail dialog. Before this, the narrative rendered ONLY inside
// camera-timeline.tsx, gated on the dialog being open (§1.1's "点开卡片才起
// 预览", which was written for the live video, not the narrative). This
// file proves the sentence is now on the CARD itself, and that an
// unapproved device never sees one.
//
// Every test here stubs /api/ routes, so the PWA service worker must be
// disabled at file scope -- see camera-live-preview.spec.ts's own comment on
// why sw.js:24-26 otherwise silently swallows these stubs.
test.use({ serviceWorkers: "block" });

test("today's narrative sentence renders on the home card without opening the detail dialog", async ({ page }) => {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/daily",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ narrative: { status: "reported", summary: "上午有人来过一次，下午一直没人。" } }) }),
  );

  await page.goto("/");
  const card = page.getByTestId("domain-card-camera");
  await expect(card).toBeVisible();

  // No dialog interaction anywhere above this line -- the sentence must
  // already be on the card.
  await expect(card.getByTestId("camera-daily-headline")).toHaveText("上午有人来过一次，下午一直没人。");
});

test("a fault day renders the same fault sentence and styling as the dialog, right on the card", async ({ page }) => {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/daily",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ narrative: { status: "fault", summary: "检测服务在线但未在正常工作（armed=false），疑似侦测链路中断。" } }) }),
  );

  await page.goto("/");
  const headline = page.getByTestId("domain-card-camera").getByTestId("camera-daily-headline");
  await expect(headline).toHaveText("摄像头出问题了，今天没能正常记录。");
  await expect(headline).toHaveAttribute("data-state", "fault");
});

test("an unapproved device sees no narrative sentence at all -- never a guessed or placeholder line", async ({ page }) => {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/daily",
    (route) => route.fulfill({ status: 401, contentType: "application/json", body: JSON.stringify({ error: { code: "unauthorized", message: "等待授权。", request_id: "headline-401-test" } }) }),
  );

  await page.goto("/");
  const card = page.getByTestId("domain-card-camera");
  await expect(card).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(card.getByTestId("camera-daily-headline")).toHaveCount(0);
});

// The existing guarantee this must not weaken: camera-live-preview.spec.ts's
// "the home screen does not probe or signal for the camera before the card
// is opened" already covers /api/v1/camera/access and /api/v1/camera/signal
// specifically (the WebRTC/live-preview path). This is the complementary
// check for the NEW route this feature adds: narrative/daily is a real,
// deliberate home-screen read (unlike access/signal), so the assertion here
// is that it fires (once, unconditionally) rather than that it does not.
test("the home card's narrative read hits narrative/daily, never the live-preview access/signal routes", async ({ page }) => {
  const cameraCalls: string[] = [];
  page.on("request", (request) => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/v1/camera/")) cameraCalls.push(path);
  });

  await page.route(
    (url) => url.pathname === "/api/v1/camera/narrative/daily",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ narrative: { status: "reported", summary: "今天一天没有活动。" } }) }),
  );

  await page.goto("/");
  await expect(page.getByTestId("domain-card-camera").getByTestId("camera-daily-headline")).toHaveText("今天一天没有活动。");

  expect(cameraCalls.some((path) => path.startsWith("/api/v1/camera/narrative/daily"))).toBe(true);
  expect(cameraCalls.some((path) => path.startsWith("/api/v1/camera/access"))).toBe(false);
  expect(cameraCalls.some((path) => path.startsWith("/api/v1/camera/signal"))).toBe(false);
});
