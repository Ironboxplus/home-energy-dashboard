import { expect, test } from "@playwright/test";
import {
  applyCameraSessionCookie,
  configureAgentDvr,
  leaveCameraPage,
  loadRealE2eRuntime,
  openCameraDetail,
  resetRealCameraTables,
  type AgentDvrControlConfig,
  type RealE2eRuntime,
} from "../support/real-e2e-env";

// The camera status chip reads the REAL recorder: GET /api/v1/camera/status
// asks the stack's Agent DVR (/q/getObjects) what the camera is doing, and the
// chip must say exactly that -- online, recording, offline -- or, when Agent
// DVR itself cannot be read, "unknown", never a guess. Each state is put into
// the real Agent DVR through its control API; nothing between the page and the
// server is touched. The live preview beside it is the real go2rtc stream.
//
// The status route caches one Agent DVR reading for 5 s and the page polls
// every 10 s, so each expectation waits long enough for a fresh reading.

test.use({ serviceWorkers: "block" });

const STATES: ReadonlyArray<{ state: "online" | "recording" | "offline" | "unknown"; dvr: AgentDvrControlConfig; label: string }> = [
  { state: "online", dvr: { online: true, recording: false }, label: "在线" },
  { state: "recording", dvr: { online: true, recording: true }, label: "录像中" },
  { state: "offline", dvr: { online: false, recording: false }, label: "摄像头离线" },
  { state: "unknown", dvr: { failStatus: 502 }, label: "状态未知" },
];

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

for (const { state, dvr, label } of STATES) {
  test(`status chip: ${state} as the real Agent DVR reports it, readable at 360px with diagnostics collapsed`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await configureAgentDvr(runtime, dvr);
    await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
    const statusReads: number[] = [];
    page.on("response", (response) => {
      if (new URL(response.url()).pathname === "/api/v1/camera/status") statusReads.push(response.status());
    });

    await openCameraDetail(page);
    const badge = page.getByTestId("camera-observability-badge");
    await expect(badge).toHaveAttribute("data-state", state, { timeout: 30_000 });
    await expect(badge).toContainText(label);
    // The route itself answered (the credential is real); "unknown" is the
    // server's honest "Agent DVR did not answer", not an access failure.
    expect(statusReads.length).toBeGreaterThan(0);
    expect(statusReads.every((status) => status === 200)).toBe(true);

    // The detail dialog scales in (0.985 -> 1): measure the chip once it has settled.
    await expect.poll(async () => (await badge.boundingBox())?.height ?? 0).toBeGreaterThanOrEqual(32);
    const box = (await badge.boundingBox())!;
    expect(box.x).toBeGreaterThanOrEqual(0);
    expect(box.x + box.width).toBeLessThanOrEqual(360);
    expect(box.height).toBeGreaterThanOrEqual(32);
    await badge.click();
    await expect(page.getByText("摄像头状态", { exact: true })).toBeVisible();
    await expect(page.getByTestId("camera-observability-transport-section")).toHaveCount(0);
    await page.screenshot({ path: `test-results/acceptance/camera-status-${state}-360.png` });
    await page.getByRole("button", { name: "连接诊断", exact: true }).click();
    await expect(page.getByTestId("camera-observability-transport-section")).toBeVisible();
  });
}

test("the chip follows the real recorder when it changes underneath an open page", async ({ page }) => {
  await configureAgentDvr(runtime, { online: true, recording: false });
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
  await openCameraDetail(page);
  const badge = page.getByTestId("camera-observability-badge");
  await expect(badge).toHaveAttribute("data-state", "online", { timeout: 30_000 });

  // The recorder starts recording: the next real poll (after the route's own
  // 5 s cache) says so, without a reload.
  await configureAgentDvr(runtime, { online: true, recording: true });
  await expect(badge).toHaveAttribute("data-state", "recording", { timeout: 30_000 });

  // The camera drops off: offline, not "unknown" -- Agent DVR answered.
  await configureAgentDvr(runtime, { online: false, recording: false });
  await expect(badge).toHaveAttribute("data-state", "offline", { timeout: 30_000 });
});
