import { expect, test, type Page } from "@playwright/test";
import { freezeClockAt, openCameraDetail, stubApprovedDay, visitsToday } from "../support/camera-timeline-fixtures";

test.use({ serviceWorkers: "block", viewport: { width: 360, height: 780 } });

async function setup(page: Page, manager: boolean, loseSession = false) {
  const nowMs = await freezeClockAt(page, 10, 0);
  await stubApprovedDay(page, nowMs, visitsToday(nowMs, { count: 1, spacingMinutes: 0, firstOffsetMinutes: 60 }));
  await page.route(url => url.pathname === "/api/v1/camera/access", route => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ state: "allowed", can_approve_devices: manager }) }));
  let calls = 0;
  await page.route(url => url.pathname === "/api/v1/camera/devices", route => {
    calls++;
    return route.fulfill({ status: loseSession ? 401 : 200, contentType: "application/json", body: JSON.stringify({ pending: [], hidden_by_cap: 0, flood_suspected: false, approved: [] }) });
  });
  return () => calls;
}

test("approved family device has no management control or list requests", async ({ page }) => {
  const calls = await setup(page, false);
  await openCameraDetail(page);
  await expect(page.getByTestId("camera-timeline")).toBeVisible();
  await expect(page.getByTestId("camera-device-management")).toHaveCount(0);
  await expect(page.getByRole("heading", { name: "批准设备" })).toHaveCount(0);
  expect(calls()).toBe(0);
});

test("manager sees a header button; opening and closing it starts and stops the list", async ({ page }) => {
  const calls = await setup(page, true);
  await openCameraDetail(page);
  const button = page.getByTestId("camera-device-management");
  await expect(button).toBeVisible();
  expect(await button.evaluate(node => !!node.closest('[data-testid="detail-title-row"]'))).toBe(true);
  await expect(page.getByRole("heading", { name: "批准设备" })).toHaveCount(0);
  expect(calls()).toBe(0);
  await button.click();
  const sheet = page.getByTestId("camera-device-management-sheet");
  await expect(sheet.getByRole("heading", { name: "批准设备" })).toBeVisible();
  await expect(sheet.getByText("现在没有等待批准的设备。")).toBeVisible();
  await expect.poll(calls).toBeGreaterThan(0);
  await sheet.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  const closedCount = calls();
  await page.waitForTimeout(4500); // longer than the existing 4s poll cadence
  expect(calls()).toBe(closedCount);
  await expect(page.getByTestId("detail-title-row")).toBeVisible();
});

test("expired management session removes the menu without closing the camera", async ({ page }) => {
  await setup(page, true, true);
  await openCameraDetail(page);
  await page.getByTestId("camera-device-management").click();
  await expect(page.getByTestId("camera-device-management")).toHaveCount(0);
  await expect(page.getByTestId("camera-device-management-sheet")).toHaveCount(0);
  await expect(page.getByTestId("detail-title-row")).toBeVisible();
});
