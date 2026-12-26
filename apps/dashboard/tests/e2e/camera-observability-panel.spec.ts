import { expect, test, type Page } from "@playwright/test";
import {
  applyCameraSessionCookie,
  configureFaultProxy,
  expectLivePicture,
  getFaultProxyRequests,
  leaveCameraPage,
  loadRealE2eRuntime,
  openCameraDetail,
  resetRealCameraTables,
  type RealE2eRuntime,
} from "../support/real-e2e-env";

// PLAN_REF.MD §7: the camera detail view's top-right observability badge and
// the panel it opens. §7.5 names the reference project's own P0 defect for
// building exactly this non-clickable ("UI-P0-003：右上状态不可点击，浪费了
// 最高价值入口") -- every test here treats "the badge opens a real panel" as
// the load-bearing claim.
//
// Against the real stack: real credential, the real live preview negotiating
// with the real go2rtc through the fault proxy, real getStats() feeding the
// panel. A failure is a real one: the fault proxy answers 502 in front of
// go2rtc's WHEP endpoint, so the server's own signal route really fails and
// the page really goes through its failure path.

test.use({ serviceWorkers: "block" });

const BADGE_LABEL = /查看状态与运行记录/;
const FIRST_PICTURE_MS = 60_000;
/** The chart's accessible name before ECharts renders (its title) or after (its aria description). */
const THROUGHPUT_CHART_NAME = /流量时间序列|码率时间序列/;
const LATENCY_CHART_NAME = /延迟时间序列|延迟（RTT）时间序列/;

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

async function openDiagnostics(page: Page) {
  await page.getByRole("button", { name: BADGE_LABEL }).click();
  await page.getByRole("button", { name: "连接诊断", exact: true }).click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();
}

/** go2rtc's WHEP endpoint refuses every offer; returns once the page has really been refused. */
async function openWithRefusedSignalling(page: Page) {
  await configureFaultProxy(runtime, { rules: [{ method: "POST", pathPrefix: "/api/webrtc", status: 502 }] });
  await openCameraDetail(page);
  // The server's real signal route answered 502 after go2rtc's (proxied) refusal,
  // and the page's connectRung0 catch branch put it on screen.
  await expect(page.getByText("摄像头暂时不可用。")).toBeVisible({ timeout: 30_000 });
  const refused = (await getFaultProxyRequests(runtime)).filter((request) => request.method === "POST" && request.path.startsWith("/api/webrtc"));
  expect(refused.length, "the refusal must have come from the proxy in front of go2rtc").toBeGreaterThan(0);
  expect(refused.every((request) => request.status === 502 && !request.forwarded)).toBe(true);
}

test("the badge is visible in the camera detail view and is a real, clickable trigger -- not a static status marker", async ({ page }) => {
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);

  const badge = page.getByTestId("camera-observability-badge");
  await expect(badge).toBeVisible();
  // A real interactive element: keyboard-focusable AND has an accessible name.
  await expect(page.getByRole("button", { name: BADGE_LABEL })).toBeVisible();

  await openDiagnostics(page);
  await expect(page.getByText("摄像头状态", { exact: true })).toBeVisible();
});

test("the panel's four §7.2 sections are all present", async ({ page }) => {
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await openDiagnostics(page);

  await expect(page.getByTestId("camera-observability-operations-section")).toBeVisible();
  await expect(page.getByTestId("camera-observability-transport-section")).toBeVisible();
  await expect(page.getByTestId("camera-observability-charts-section")).toBeVisible();
  await expect(page.getByTestId("camera-observability-log-section")).toBeVisible();
});

test("with the real stream playing, 系统工作状态 and the charts carry real measured samples", async ({ page }) => {
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);
  await openDiagnostics(page);

  // getStats() is sampled every 2 s; a few samples in, the panel has real numbers to draw.
  await expect(page.getByTestId("camera-observability-transport-section")).not.toContainText("尚无实测数据", { timeout: 30_000 });
  // EnergyChart's role="img" starts as aria-label={title} ("流量时间序列"); once
  // ECharts renders, its own `aria: { enabled: true }` rewrites that label to
  // the option's description (camera-observability-chart-options.ts).
  const throughputChart = page.getByRole("img", { name: THROUGHPUT_CHART_NAME });
  await expect(throughputChart).toHaveCount(1, { timeout: 30_000 });
  await expect(throughputChart.locator("canvas").first()).toBeVisible();
  await expect(page.getByTestId("camera-observability-charts-section")).not.toContainText("尚无实测流量数据");
  await expect(page.getByTestId("camera-observability-log-entry").first()).toBeVisible();
});

test("a real connection failure (go2rtc refusing) shows up as an operation entry with plain debug-facing text, not silently dropped", async ({ page }) => {
  await openWithRefusedSignalling(page);
  await openDiagnostics(page);
  await expect(page.getByTestId("camera-observability-operations-list")).toContainText("摄像头连接不可用");
});

test("系统工作状态 says 尚无实测数据 rather than fabricating a transport reading when no real session ever formed", async ({ page }) => {
  await openWithRefusedSignalling(page);
  await openDiagnostics(page);

  const section = page.getByTestId("camera-observability-transport-section");
  await expect(section).toContainText("尚无实测数据");
  // §7.6 ②'s side-by-side comparison must not claim agreement/disagreement with nothing real to compare.
  await expect(page.getByTestId("camera-observability-agreement")).toContainText("暂无法比较");
});

test("§7.5 point 3: a chart with no real samples renders nothing at all -- no chart element, no placeholder skeleton", async ({ page }) => {
  await openWithRefusedSignalling(page);
  await openDiagnostics(page);

  // EnergyChart renders role="img" aria-label={title}; ABSENT (not present-but-empty) with no real sample.
  await expect(page.getByRole("img", { name: LATENCY_CHART_NAME })).toHaveCount(0);
  await expect(page.getByRole("img", { name: THROUGHPUT_CHART_NAME })).toHaveCount(0);
  await expect(page.getByTestId("camera-observability-charts-section")).toContainText("尚无实测延迟数据");
  await expect(page.getByTestId("camera-observability-charts-section")).toContainText("尚无实测流量数据");
});

test("观测指标与日志 shows 尚无实测样本 (not a fabricated number) and the full log carries the real failure transition", async ({ page }) => {
  await openWithRefusedSignalling(page);
  await openDiagnostics(page);

  const logSection = page.getByTestId("camera-observability-log-section");
  await expect(logSection).toContainText("尚无实测样本");
  await expect(page.getByTestId("camera-observability-log-entry").first()).toBeVisible();
});

test("§7.4/§4.1.2: toggling fullscreen over the real stream writes real debug-log entries into the panel's full log", async ({ page }) => {
  await openCameraDetail(page);
  await expectLivePicture(page, FIRST_PICTURE_MS);

  const supportsContainerFullscreen = await page.evaluate(() => typeof document.exitFullscreen === "function" && typeof document.body.requestFullscreen === "function");
  test.skip(!supportsContainerFullscreen, "neither fullscreen path is supported by this browser -- nothing to assert");

  await page.getByRole("button", { name: "全屏播放" }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
  // Let the orientation.lock() promise settle before reading the log.
  await page.waitForTimeout(500);
  // The badge sits outside the fullscreened container; exit first, as a viewer would.
  await page.getByRole("button", { name: "退出全屏" }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false);

  await openDiagnostics(page);
  const fullLog = page.getByTestId("camera-observability-full-log");
  await expect(fullLog).toContainText("点击全屏播放");
  // Fullscreen really granted itself to OUR container, recorded rather than assumed.
  await expect(fullLog).toContainText("已进入全屏，容器匹配");
  // Whatever the lock API did, an "orientation-lock" entry records it.
  await expect(fullLog).toContainText("[orientation-lock]");
});
