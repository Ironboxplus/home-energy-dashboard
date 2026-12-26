import { expect, test, type Page } from "@playwright/test";
import {
  applyCameraSessionCookie,
  configureFaultProxy,
  expectLivePicture,
  leaveCameraPage,
  loadRealE2eRuntime,
  openCameraDetail,
  resetRealCameraTables,
  type RealE2eRuntime,
} from "../support/real-e2e-env";

// PLAN_CAM_NEXT.md WP-4 (#6): the camera's elder-facing device info line,
// shown in the status badge's 媒体全链路 section. Against the real stack: a
// real credential, the real live preview negotiating with the real go2rtc,
// real getStats() readings feeding the line. The "nothing measured yet" state
// is produced the way it really happens -- go2rtc's WHEP endpoint refusing
// (the fault proxy answers 502 in front of it), so no session ever forms --
// not by answering the page's requests for it.

test.use({ serviceWorkers: "block" });

const FIRST_PICTURE_MS = 60_000;

let runtime: RealE2eRuntime;

test.beforeAll(() => {
  runtime = loadRealE2eRuntime();
});

test.beforeEach(async ({ page }) => {
  await resetRealCameraTables(runtime);
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
});

test.afterEach(async ({ page }) => {
  await leaveCameraPage(page, runtime);
  await resetRealCameraTables(runtime);
});

/** Device info lives in the badge's panel, in 媒体全链路 (user, 2026-09-27). */
async function openObservabilityPanel(page: Page) {
  await page.getByTestId("camera-observability-badge").click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();
}

/** go2rtc's WHEP endpoint refuses every offer (the server's own signal route then answers 502). */
async function refuseLiveSignalling() {
  await configureFaultProxy(runtime, { rules: [{ method: "POST", pathPrefix: "/api/webrtc", status: 502 }] });
}

// §0/§10③: these strings exist in this project's vocabulary (the debug panel)
// but never inside the elder-facing detail view -- ICE jargon and the WP-4
// encoder wire vocabulary alike.
const JARGON_TERMS = ["relay", "srflx", "turn:", "candidateType", "h264", "H264", "nvenc", "access_units", "input_packets", "decoded_frames", "dropped_packets", "requested_bitrate_bps"];

test("device info is in the badge panel's 媒体全链路 section, not on the camera detail view itself", async ({ page }) => {
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await expect(page.getByTestId("camera-device-info-section")).toHaveCount(0);

  await openObservabilityPanel(page);
  const chain = page.getByTestId("camera-media-chain-section");
  await expect(chain.getByTestId("camera-device-info-section")).toBeVisible();
  await expect(chain.getByText("设备信息")).toBeVisible();

  // The 缩略图 line sits beside it, and counts what it really measured.
  const thumbnails = chain.getByTestId("camera-thumbnail-stats");
  await expect(thumbnails).toBeVisible();
  await expect(thumbnails.getByTestId("camera-thumbnail-stats-failures")).toHaveText(/^失败 \d+$/);
});

test("with a real live session the line reads what this viewer really receives -- real 画质 and 连接, never \"—\"", async ({ page }) => {
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await openObservabilityPanel(page);

  // Both come from real inbound-rtp / candidate-pair getStats() samples (every 2 s).
  await expect(page.getByTestId("camera-device-info-resolution")).not.toHaveText("—", { timeout: 20_000 });
  await expect(page.getByTestId("camera-device-info-connection")).not.toHaveText("—", { timeout: 20_000 });
  await expect(page.getByTestId("camera-device-info-resolution")).not.toHaveText("");
  await expect(page.getByTestId("camera-device-info-connection")).not.toHaveText("");
});

test("when go2rtc refuses and no session ever forms, 画质/连接 read \"—\" and 画面情况 reads 尚无实测数据 -- never a fabricated reading, never 0", async ({ page }) => {
  await refuseLiveSignalling();
  await openCameraDetail(page);
  await expect(page.getByText("摄像头暂时不可用。")).toBeVisible({ timeout: 30_000 });
  await openObservabilityPanel(page);

  const resolution = page.getByTestId("camera-device-info-resolution");
  const connection = page.getByTestId("camera-device-info-connection");
  const encoderHealth = page.getByTestId("camera-device-info-encoder-health");

  await expect(resolution).toContainText("—");
  await expect(connection).toContainText("—");
  // The third state (WP-4's own hard requirement): NOT "画面正常" just because nothing was measured.
  await expect(encoderHealth).toContainText("尚无实测数据");
  await expect(encoderHealth).not.toContainText("画面正常");
});

test("no jargon anywhere in the elder-facing camera detail view while the real stream plays", async ({ page }) => {
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);

  // "domain-morph-shell" wraps the ENTIRE detail view (title row plus scrolling body).
  const detailText = await page.getByTestId("domain-morph-shell").innerText();
  for (const term of JARGON_TERMS) {
    expect(detailText, `expected "${term}" to be absent from the elder-facing detail view`).not.toContain(term);
  }
});
