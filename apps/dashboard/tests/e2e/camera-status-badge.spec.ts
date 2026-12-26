import { expect, test } from "@playwright/test";
test.use({ serviceWorkers: "block" });

for (const state of ["online", "recording", "offline", "unknown"] as const) {
  test(`status chip: ${state}, readable at 360px with diagnostics collapsed`, async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 780 });
    await page.route("**/api/v1/camera/access", (r) => r.fulfill({ json: { state: "allowed", can_approve_devices: false } }));
    await page.route("**/api/v1/camera/signal", (r) => r.fulfill({ status: 502, json: { error: { code: "upstream_unavailable", message: "摄像头暂时不可用。" } } }));
    await page.route("**/api/v1/camera/status", (r) => r.fulfill({ json: {
      checkedAt: new Date().toISOString(),
      device: state === "unknown" ? null : { connected: state !== "offline", online: true, recording: state === "recording", detected: false, width: 2560, height: 1440 },
    } }));
    await page.goto("/");
    await page.getByRole("button", { name: "打开家里摄像头详情" }).click();
    const badge = page.getByTestId("camera-observability-badge");
    await expect(badge).toHaveAttribute("data-state", state);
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
