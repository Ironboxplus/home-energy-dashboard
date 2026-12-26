import { expect, test } from "@playwright/test";

// PLAN_REF.MD §7: the camera detail view's top-right observability badge and
// the panel it opens. §7.5 names the reference project's own P0 defect for
// building exactly this non-clickable ("UI-P0-003：右上状态不可点击，浪费了
// 最高价值入口") -- every test here treats "the badge opens a real panel" as
// the load-bearing claim, not a decoration.
//
// Same service-worker blind spot as camera-live-preview.spec.ts /
// camera-fullscreen.spec.ts (sw.js re-issues same-origin /api/ requests from
// the worker context, where page.route() cannot see them) -- required at
// file scope for the same reason those files give.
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
        headers: { "X-Request-Id": "observability-test" },
        body: JSON.stringify({ error: { code: "upstream_unavailable", message: "摄像头暂时不可用。", request_id: "observability-test" } }),
      }),
  );
}

async function openCameraDetail(page: import("@playwright/test").Page) {
  await page.goto("/");
  await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
  await expect(page.getByTestId("detail-title-row")).toContainText("家里摄像头");
}

const BADGE_LABEL = /查看状态与运行记录/;

test("the badge is visible in the camera detail view and is a real, clickable trigger -- not a static status marker", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);

  const badge = page.getByTestId("camera-observability-badge");
  await expect(badge).toBeVisible();
  // A real interactive element: keyboard-focusable AND has an accessible name,
  // the same bar the codebase's own InverterStatusBadge (dashboard-overview.tsx)
  // already clears for the identical shape.
  await expect(page.getByRole("button", { name: BADGE_LABEL })).toBeVisible();

  await page.getByRole("button", { name: BADGE_LABEL }).click();
  await page.getByRole("button", { name: "连接诊断", exact: true }).click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();
  await expect(page.getByText("摄像头状态", { exact: true })).toBeVisible();
});

test("the panel's four §7.2 sections are all present", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);
  await page.getByRole("button", { name: BADGE_LABEL }).click();
  await page.getByRole("button", { name: "连接诊断", exact: true }).click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();

  await expect(page.getByTestId("camera-observability-operations-section")).toBeVisible();
  await expect(page.getByTestId("camera-observability-transport-section")).toBeVisible();
  await expect(page.getByTestId("camera-observability-charts-section")).toBeVisible();
  await expect(page.getByTestId("camera-observability-log-section")).toBeVisible();
});

test("a real connection failure (the stubbed 502) shows up as an operation entry with plain debug-facing text, not silently dropped", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);
  // The stubbed WHEP 502 drives connectRung0's catch branch, which calls
  // emitPreviewDiagnostics("unavailable", ...) -- this is a REAL client-side
  // state transition this page just went through, not a fabricated log line.
  await expect(page.getByText("摄像头暂时不可用。")).toBeVisible();

  await page.getByRole("button", { name: BADGE_LABEL }).click();
  await page.getByRole("button", { name: "连接诊断", exact: true }).click();
  await expect(page.getByTestId("camera-observability-operations-list")).toContainText("摄像头连接不可用");
});

test("系统工作状态 says 尚无实测数据 rather than fabricating a transport reading when no real getStats() sample exists yet", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);
  await page.getByRole("button", { name: BADGE_LABEL }).click();
  await page.getByRole("button", { name: "连接诊断", exact: true }).click();

  const section = page.getByTestId("camera-observability-transport-section");
  await expect(section).toContainText("尚无实测数据");
  // §7.6 ②'s side-by-side comparison must not claim agreement/disagreement
  // when it has nothing real to compare.
  await expect(page.getByTestId("camera-observability-agreement")).toContainText("暂无法比较");
});

test("§7.5 point 3: a chart with no real samples renders nothing at all -- no chart element, no placeholder skeleton", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);
  await page.getByRole("button", { name: BADGE_LABEL }).click();
  await page.getByRole("button", { name: "连接诊断", exact: true }).click();
  await expect(page.getByTestId("camera-observability-panel")).toBeVisible();

  // EnergyChart renders role="img" aria-label={title} -- these titles must be
  // ABSENT (not present-but-empty) when the underlying series has no real
  // sample, which is the case here since the stub never reaches getStats().
  await expect(page.getByRole("img", { name: "延迟时间序列" })).toHaveCount(0);
  await expect(page.getByRole("img", { name: "流量时间序列" })).toHaveCount(0);
  await expect(page.getByTestId("camera-observability-charts-section")).toContainText("尚无实测延迟数据");
  await expect(page.getByTestId("camera-observability-charts-section")).toContainText("尚无实测流量数据");
});

test("观测指标与日志 shows 尚无实测样本 (not a fabricated number) and the full log grows as real client-side events happen", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);
  await page.getByRole("button", { name: BADGE_LABEL }).click();
  await page.getByRole("button", { name: "连接诊断", exact: true }).click();

  const logSection = page.getByTestId("camera-observability-log-section");
  await expect(logSection).toContainText("尚无实测样本");
  // The full log (unlike the curated operations feed) also carries the raw
  // "unavailable" transition recorded above -- at least one entry exists.
  await expect(page.getByTestId("camera-observability-log-entry").first()).toBeVisible();
});

test("§7.4/§4.1.2: toggling fullscreen writes real debug-log entries -- document.fullscreenElement match, and orientation.lock before/after readings -- into the panel's full log, previously silent", async ({ page }) => {
  await stubCameraNegotiation(page);
  await openCameraDetail(page);

  const supportsContainerFullscreen = await page.evaluate(() => typeof document.exitFullscreen === "function" && typeof document.body.requestFullscreen === "function");
  test.skip(!supportsContainerFullscreen, "neither fullscreen path is supported by this browser -- nothing to assert");

  await page.getByRole("button", { name: "全屏播放" }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true);
  // Give the orientation.lock() promise (which real Chromium here always
  // rejects or has nothing to attempt -- see camera-fullscreen.spec.ts's own
  // "never throws" test) time to settle before reading the log.
  await page.waitForTimeout(500);
  // The badge lives in the detail view's own sticky title row, OUTSIDE the
  // fullscreened container -- unreachable while real fullscreen covers the
  // viewport, exactly like a native fullscreen video player. Exit first, the
  // same way an elderly viewer actually would (the same toggle button, now
  // reading "退出全屏").
  await page.getByRole("button", { name: "退出全屏" }).click();
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(false);

  await page.getByRole("button", { name: BADGE_LABEL }).click();
  await page.getByRole("button", { name: "连接诊断", exact: true }).click();
  const fullLog = page.getByTestId("camera-observability-full-log");
  await expect(fullLog).toContainText("点击全屏播放");
  // The direct evidence §4.1.2 names for the leading #4a hypothesis: fullscreen
  // actually granted itself to OUR container, recorded rather than assumed.
  await expect(fullLog).toContainText("已进入全屏，容器匹配");
  // Either the lock API does not exist, or it was attempted and its outcome
  // (locked/rejected) was recorded -- either way, an "orientation-lock" entry
  // must exist. Matched on the event KIND tag, not the outcome-specific
  // prose: real evidence here (not assumed) is that this engine's
  // screen.orientation.lock("landscape") actually RESOLVES after entering
  // real fullscreen (outcome "locked"), which is itself a finding worth
  // having -- a prior comment in this codebase assumed desktop engines
  // always reject it.
  await expect(fullLog).toContainText("[orientation-lock]");
});
