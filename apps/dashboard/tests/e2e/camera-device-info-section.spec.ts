import { expect, test } from "@playwright/test";

// PLAN_CAM_NEXT.md WP-4 (#6): the camera detail view's elder-facing device
// info block. This is a Playwright spec, not a vitest *.tsx render test --
// vitest.config.ts's own `include` is `tests/**/*.{test,spec}.ts` (no `.tsx`
// at all), and tests/components/transitions.test.ts's own comment already
// states the house rule this file follows: "The React components ... are
// exercised in Playwright instead -- this project's vitest config runs in a
// DOM-less node environment and only includes *.ts (never *.tsx)." A
// tests/features/*.test.tsx file would be silently excluded from every
// `npx vitest run` -- zero tests collected, not a red bar -- which is exactly
// the "永远绿的断言" trap this suite exists to avoid.
//
// Same service-worker blind spot as camera-observability-panel.spec.ts
// (sw.js re-issues same-origin /api/ requests from the worker context, where
// page.route() cannot see them).
test.use({ serviceWorkers: "block" });

async function stubCameraNegotiation(page: import("@playwright/test").Page): Promise<void> {
  await page.route(
    (url) => url.pathname === "/api/v1/camera/access",
    (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: false }) }),
  );
  await page.route(
    (url) => url.pathname === "/api/v1/camera/signal",
    (route) =>
      route.fulfill({
        status: 502,
        contentType: "application/json",
        headers: { "X-Request-Id": "device-info-test" },
        body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "device-info-test" } }),
      }),
  );
}

async function openCameraDetail(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
}

/** Device info lives in the badge's panel, in 媒体全链路 (user, 2026-09-27). */
async function openObservabilityPanel(page: import("@playwright/test").Page) {
  await page.getByTestId("camera-observability-badge").click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();
}

// §0/§10③'s whole point: these strings must exist SOMEWHERE in this
// project's vocabulary (the debug panel), but never inside the elder-facing
// detail view. Deliberately includes both ICE jargon (already covered by
// WP-1's own acceptance bar) and the WP-4-specific encoder wire vocabulary
// (contracts/camera-observability.ts's snake_case field names and go2rtc's
// own codec/format strings), since this is the first surface that reads the
// new `encoder` field at all.
const JARGON_TERMS = ["relay", "srflx", "turn:", "candidateType", "h264", "H264", "nvenc", "access_units", "input_packets", "decoded_frames", "dropped_packets", "requested_bitrate_bps"];

test("device info is in the badge panel's 媒体全链路 section, not on the camera detail view itself", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);
  await expect(page.getByTestId("camera-device-info-section")).toHaveCount(0);

  await openObservabilityPanel(page);
  const chain = page.getByTestId("camera-media-chain-section");
  await expect(chain.getByTestId("camera-device-info-section")).toBeVisible();
  await expect(chain.getByText("设备信息")).toBeVisible();

  // The 缩略图 line sits beside it; with no day connection here nothing has
  // been measured, so it says "—", never a number it did not measure.
  const thumbnails = chain.getByTestId("camera-thumbnail-stats");
  await expect(thumbnails).toBeVisible();
  await expect(thumbnails.getByTestId("camera-thumbnail-stats-path")).toContainText("—");
  await expect(thumbnails.getByTestId("camera-thumbnail-stats-time")).toContainText("—");
  await expect(thumbnails.getByTestId("camera-thumbnail-stats-failures")).toHaveText("失败 0");
});

test("with no real session yet (the stubbed 502 never lets a WebRTC session form), 画质/连接 read \"—\" and 画面情况 reads 尚无实测数据 -- never a fabricated reading, never 0", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);
  await openObservabilityPanel(page);

  const resolution = page.getByTestId("camera-device-info-resolution");
  const connection = page.getByTestId("camera-device-info-connection");
  const encoderHealth = page.getByTestId("camera-device-info-encoder-health");

  await expect(resolution).toContainText("—");
  await expect(connection).toContainText("—");
  // The third state (PLAN_CAM_NEXT.md WP-4's own hard requirement): this is
  // NOT allowed to read "画面正常" just because nothing has been measured.
  await expect(encoderHealth).toContainText("尚无实测数据");
  await expect(encoderHealth).not.toContainText("画面正常");
});

test("no jargon anywhere in the elder-facing camera detail view -- ICE/TURN terms and the new WP-4 encoder wire vocabulary are both absent from the visible DOM text", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);

  // "domain-morph-shell" is the Dialog.Popup's own render target
  // (dashboard-overview.tsx) -- it wraps the ENTIRE detail view (title row
  // plus scrolling body), not just the sticky title.
  const detailText = await page.getByTestId("domain-morph-shell").innerText();
  for (const term of JARGON_TERMS) {
    expect(detailText, `expected "${term}" to be absent from the elder-facing detail view`).not.toContain(term);
  }
});
