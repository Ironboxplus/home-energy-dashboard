import { expect, test, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { openCameraDetail } from "../support/camera-timeline-fixtures";
import {
  applyCameraSessionCookie,
  CAMERA_SESSION_COOKIE,
  DEVICE_ID_COOKIE,
  leaveCameraPage,
  loadRealE2eRuntime,
  resetRealCameraTables,
  type RealE2eRuntime,
} from "../support/real-e2e-env";

// PLAN_CAMERA.md §7.3's approval surface, end to end on the real stack. The
// elderly viewer's device registers itself silently the first time it opens
// the camera (a real GET /api/v1/camera/access into the real SQLite
// device_registrations table), the manager -- a browser holding the real
// managerSessionToken credential -- approves or revokes it from the real sheet (real
// POST /api/v1/camera/devices), and the device collects (or loses) its own
// credential on its next visit. Nothing between any browser and the server is
// touched; what each side is allowed is decided by the real server.

test.use({ serviceWorkers: "block", viewport: { width: 360, height: 780 } });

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

type AccessAnswer = { state: string; can_approve_devices: boolean };

/** Opens the camera detail and returns the real access probe's answer for this browser. */
async function openAndReadAccess(page: Page): Promise<AccessAnswer> {
  const probe = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/camera/access");
  await openCameraDetail(page);
  return (await (await probe).json()) as AccessAnswer;
}

async function deviceIdOf(context: BrowserContext): Promise<string> {
  const cookie = (await context.cookies()).find((candidate) => candidate.name === DEVICE_ID_COOKIE);
  if (!cookie) throw new Error("the device was never issued a home_device_id cookie");
  return cookie.value;
}

/** A fresh household device opening the camera for the first time: it registers and waits. */
async function newWaitingDevice(browser: Browser): Promise<{ context: BrowserContext; page: Page; deviceId: string }> {
  const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 360, height: 780 }, baseURL: runtime.baseUrl });
  const page = await context.newPage();
  const answer = await openAndReadAccess(page);
  expect(answer.state).toBe("awaiting-approval");
  expect(answer.can_approve_devices).toBe(false);
  return { context, page, deviceId: await deviceIdOf(context) };
}

/**
 * Both browsers leave the camera the way a viewer does -- a real pagehide, so
 * each live preview sends its real DELETE and go2rtc drops that viewer --
 * and go2rtc must then list zero viewers on every tier before the device's
 * browser is closed. Closing a context straight away cut that DELETE off and
 * left the device's consumer on go2rtc for over 30 s (CI trace), failing the
 * next leaveCameraPage. afterEach re-checks zero for the manager's page.
 */
async function closeDevice(device: { context: BrowserContext; page: Page }, managerPage?: Page): Promise<void> {
  try {
    if (managerPage && !managerPage.isClosed()) await managerPage.goto("about:blank");
    await leaveCameraPage(device.page, runtime);
  } finally {
    await device.context.close();
  }
}

/** The manager's real sheet, opened from the title row. */
async function openManagerSheet(page: Page) {
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
  const answer = await openAndReadAccess(page);
  expect(answer).toMatchObject({ state: "allowed", can_approve_devices: true });
  await page.getByTestId("camera-device-management").click();
  const sheet = page.getByTestId("camera-device-management-sheet");
  await expect(sheet.getByRole("heading", { name: "批准设备" })).toBeVisible();
  return sheet;
}

/** Approves `deviceId` from the real sheet and waits until the server lists it as approved. */
async function approveFromSheet(page: Page, deviceId: string) {
  const sheet = await openManagerSheet(page);
  const pendingCard = sheet.locator("li").filter({ hasText: `编号 ${deviceId.slice(0, 8)}` }).filter({ has: page.getByRole("button", { name: "批准", exact: true }) });
  await expect(pendingCard).toHaveCount(1, { timeout: 15_000 });
  const approval = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/camera/devices" && response.request().method() === "POST");
  await pendingCard.getByRole("button", { name: "批准", exact: true }).click();
  expect((await approval).status()).toBe(200);
  const approvedCard = sheet.locator("li").filter({ hasText: `编号 ${deviceId.slice(0, 8)}` }).filter({ has: page.getByRole("button", { name: "撤销", exact: true }) });
  await expect(approvedCard).toHaveCount(1);
  return { sheet, approvedCard };
}

test("an approved family device -- approved for real -- sees no management control and never asks for the device list", async ({ page, browser }) => {
  const device = await newWaitingDevice(browser);
  try {
    await approveFromSheet(page, device.deviceId);

    // The device's next visit is where it collects its own credential.
    const listRequests: string[] = [];
    device.page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/v1/camera/devices") listRequests.push(request.method());
    });
    await device.page.goto("about:blank");
    const answer = await openAndReadAccess(device.page);
    expect(answer).toMatchObject({ state: "allowed", can_approve_devices: false });
    expect((await device.context.cookies()).some((cookie) => cookie.name === CAMERA_SESSION_COOKIE)).toBe(true);

    // The timeline's recordings read races the access probe that writes this
    // device's first session cookie; the probe's access-granted signal makes a
    // read that lost that race re-read (camera-live-preview.tsx), so the
    // timeline shows on this very first allowed open, no reopen needed.
    await expect(device.page.getByTestId("camera-timeline")).toBeVisible({ timeout: 15_000 });
    await expect(device.page.getByTestId("camera-device-management")).toHaveCount(0);
    await expect(device.page.getByRole("heading", { name: "批准设备" })).toHaveCount(0);
    expect(listRequests).toEqual([]);
    // And the server agrees this device is not a manager.
    expect((await device.context.request.get("/api/v1/camera/devices")).status()).toBe(401);
  } finally {
    await closeDevice(device, page);
  }
});

test("manager sees a header button; opening and closing it starts and stops the real list polling", async ({ page }) => {
  const listRequests: number[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === "/api/v1/camera/devices" && request.method() === "GET") listRequests.push(Date.now());
  });
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
  const answer = await openAndReadAccess(page);
  expect(answer).toMatchObject({ state: "allowed", can_approve_devices: true });

  const button = page.getByTestId("camera-device-management");
  await expect(button).toBeVisible();
  expect(await button.evaluate((node) => !!node.closest('[data-testid="detail-title-row"]'))).toBe(true);
  await expect(page.getByRole("heading", { name: "批准设备" })).toHaveCount(0);
  expect(listRequests).toHaveLength(0);

  await button.click();
  const sheet = page.getByTestId("camera-device-management-sheet");
  await expect(sheet.getByRole("heading", { name: "批准设备" })).toBeVisible();
  await expect(sheet.getByRole("heading", { name: "待批准" })).toBeVisible();
  await expect(sheet.getByRole("heading", { name: "已授权的设备" })).toBeVisible();
  await expect.poll(() => listRequests.length).toBeGreaterThan(0);

  await sheet.getByRole("button", { name: "关闭", exact: true }).click();
  await expect(sheet).toHaveCount(0);
  const closedCount = listRequests.length;
  await page.waitForTimeout(4_500); // longer than the panel's 4 s poll cadence
  expect(listRequests.length).toBe(closedCount);
  await expect(page.getByTestId("detail-title-row")).toBeVisible();
});

test("revoking a device from the sheet really ends its access: its next visit is refused as revoked", async ({ page, browser }) => {
  const device = await newWaitingDevice(browser);
  try {
    const { sheet, approvedCard } = await approveFromSheet(page, device.deviceId);
    await device.page.goto("about:blank");
    expect((await openAndReadAccess(device.page)).state).toBe("allowed");
    expect((await device.context.request.get("/api/v1/camera/status")).status()).toBe(200);

    const revocation = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/camera/devices" && response.request().method() === "POST");
    await approvedCard.getByRole("button", { name: "撤销", exact: true }).click();
    expect((await revocation).status()).toBe(200);
    await expect(sheet.locator("li").filter({ hasText: `编号 ${device.deviceId.slice(0, 8)}` }).filter({ has: page.getByRole("button", { name: "撤销", exact: true }) })).toHaveCount(0);

    // The device still holds its old cookie -- the server no longer honours it.
    expect((await device.context.request.get("/api/v1/camera/status")).status()).toBe(401);
    await device.page.goto("about:blank");
    const answer = await openAndReadAccess(device.page);
    expect(answer.state).toBe("revoked");
    await expect(device.page.getByTestId("camera-observability-badge")).toHaveAttribute("data-state", "unauthorized", { timeout: 20_000 });
  } finally {
    await closeDevice(device, page);
  }
});

test("a management session that is gone removes the menu without closing the camera", async ({ page }) => {
  await applyCameraSessionCookie(page.context(), runtime, runtime.managerSessionToken);
  expect((await openAndReadAccess(page)).can_approve_devices).toBe(true);
  await expect(page.getByTestId("camera-device-management")).toBeVisible();

  // The browser no longer holds the credential (expired / cleared): the real
  // /api/v1/camera/devices GET the sheet makes is answered 401 by the server.
  await page.context().clearCookies({ name: CAMERA_SESSION_COOKIE });
  const listRead = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/camera/devices");
  await page.getByTestId("camera-device-management").click();
  expect((await listRead).status()).toBe(401);

  await expect(page.getByTestId("camera-device-management")).toHaveCount(0);
  await expect(page.getByTestId("camera-device-management-sheet")).toHaveCount(0);
  await expect(page.getByTestId("detail-title-row")).toBeVisible();
});
