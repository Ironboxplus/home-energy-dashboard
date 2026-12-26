import { spawn, type ChildProcess } from "node:child_process";
import { expect, test, type Page } from "@playwright/test";
import { applyApprovedCameraSession } from "../support/camera-approved-session";
import { openRecordedPlayer } from "../support/visit-continue";

// 显卡 chip (item 4), against a real go2rtc started by this spec: the new exe with its config (datasession block over
// the real recordings), so /api/gpu/stream serves the real NVML numbers of this machine's card and the player's h264
// stream (bundled Chromium has no HEVC) really runs. The dashboard server under test points CAMERA_SIGNAL_RUNG0_URL at
// it. No route is intercepted. Needs GPU_E2E_GO2RTC_BIN, GPU_E2E_GO2RTC_CONFIG and GPU_E2E_GO2RTC_API (host:port the
// dashboard talks to); it fails, not skips, without them.

test.use({ serviceWorkers: "block" });
test.setTimeout(120_000);
test.describe.configure({ mode: "serial" });

const CHIP = "camera-playback-gpu";

function required(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is required for this spec`);
  return value;
}

let go2rtc: ChildProcess | null = null;

async function startGo2rtc() {
  if (go2rtc) return;
  const child = spawn(required("GPU_E2E_GO2RTC_BIN"), ["-config", required("GPU_E2E_GO2RTC_CONFIG")], { stdio: "ignore", windowsHide: true });
  go2rtc = child;
  child.once("exit", () => { if (go2rtc === child) go2rtc = null; });
  await expect.poll(async () => (await gpuStatus())?.supported ?? false, { timeout: 20_000 }).toBe(true);
}

async function stopGo2rtc() {
  const child = go2rtc;
  if (!child) return;
  go2rtc = null;
  const exited = new Promise<void>((done) => child.once("exit", () => done()));
  child.kill();
  await exited;
}

/** go2rtc's own count of connected stream subscribers; null while go2rtc is not answering. */
async function gpuStatus(): Promise<{ supported: boolean; subscribers: number } | null> {
  try {
    const response = await fetch(`http://${required("GPU_E2E_GO2RTC_API")}/api/gpu`, { signal: AbortSignal.timeout(2_000) });
    return response.ok ? await response.json() as { supported: boolean; subscribers: number } : null;
  } catch {
    return null;
  }
}

const subscribers = async () => (await gpuStatus())?.subscribers ?? -1;

test.beforeAll(startGo2rtc);
test.afterAll(stopGo2rtc);

test.afterEach(async ({ page }) => {
  await page.goto("about:blank");
});

async function expectInside(page: Page, box: { x: number; y: number; width: number; height: number } | null, what: string) {
  const viewport = page.viewportSize()!;
  expect(box, `${what} has a box`).not.toBeNull();
  expect(box!.x, `${what} left`).toBeGreaterThanOrEqual(0);
  expect(box!.y, `${what} top`).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width, `${what} right`).toBeLessThanOrEqual(viewport.width);
  expect(box!.y + box!.height, `${what} bottom`).toBeLessThanOrEqual(viewport.height);
}

/** The picture's top corners: the chip at the left on one line, the toolbar at the right on one line, never overlapping. */
async function expectCornersFit(page: Page, label: string) {
  const picture = (await page.getByTestId("camera-playback").locator("video").boundingBox())!;
  const chip = page.getByTestId(CHIP);
  const chipBox = (await chip.boundingBox())!;
  const toolbarBox = (await page.getByTestId("camera-playback-toolbar").boundingBox())!;
  const note = (what: string) => `${what} at ${label}`;
  expect(toolbarBox.height, note("toolbar one line")).toBeLessThanOrEqual(40.5);
  expect(chipBox.height, note("chip one line")).toBeLessThanOrEqual(30);
  expect(chipBox.x + chipBox.width, note("chip clear of the toolbar")).toBeLessThanOrEqual(toolbarBox.x);
  expect(toolbarBox.x + toolbarBox.width, note("toolbar inside the picture")).toBeLessThanOrEqual(picture.x + picture.width);
  for (const node of [chip, page.getByTestId("camera-playback-speed")]) {
    expect(await node.evaluate((element) => element.scrollWidth <= element.clientWidth), note("text clipped")).toBe(true);
  }
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
}

test("the route refuses a browser that has not been approved", async ({ playwright, baseURL }) => {
  const anonymous = await playwright.request.newContext({ baseURL });
  const response = await anonymous.get("/api/v1/camera/gpu/stream");
  expect(response.status()).toBe(401);
  await anonymous.dispose();
  expect(await subscribers()).toBe(0);
});

test("readings arrive in the browser as events, straight from the card, one a second", async ({ page }) => {
  await applyApprovedCameraSession(page);
  await page.goto("/dev/playback-speed"); // same origin as the route; no day on it, so nothing else subscribes
  const events = await page.evaluate(() => new Promise<Array<{ gpu: number; enc: number; dec: number; at: string }>>((resolve, reject) => {
    const source = new EventSource("/api/v1/camera/gpu/stream");
    const got: Array<{ gpu: number; enc: number; dec: number; at: string }> = [];
    source.addEventListener("gpu", (event) => {
      got.push(JSON.parse((event as MessageEvent<string>).data));
      if (got.length === 3) {
        source.close();
        resolve(got);
      }
    });
    source.addEventListener("error", () => reject(new Error("the stream failed")));
  }));
  expect(events).toHaveLength(3);
  for (const event of events) {
    for (const key of ["gpu", "enc", "dec"] as const) {
      expect(Number.isInteger(event[key])).toBe(true);
      expect(event[key]).toBeGreaterThanOrEqual(0);
      expect(event[key]).toBeLessThanOrEqual(100);
    }
  }
  const gaps = [Date.parse(events[1].at) - Date.parse(events[0].at), Date.parse(events[2].at) - Date.parse(events[1].at)];
  for (const gap of gaps) {
    expect(gap).toBeGreaterThan(500);
    expect(gap).toBeLessThan(2_000);
  }
});

test("the chip shows 显卡 N% next to 倍速, keeps updating, is whole at 360 and 412 and inside fullscreen", async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openRecordedPlayer(page);
  const chip = page.getByTestId(CHIP);
  await expect(chip).toBeVisible();
  await expect(chip).toHaveText(/^显卡 \d{1,3}%$/);
  await expect(chip).toHaveAttribute("aria-label", /^显卡 \d{1,3}%，解码 \d{1,3}% · 编码 \d{1,3}% · 整体 \d{1,3}%$/);
  await expect(chip).toHaveAttribute("title", /^解码 \d{1,3}% · 编码 \d{1,3}% · 整体 \d{1,3}%$/);

  // The reading is the busiest of the three numbers in its own tooltip.
  const label = (await chip.getAttribute("aria-label"))!;
  const [decoded, encoded, whole] = [...label.matchAll(/(\d+)%/g)].slice(1).map((found) => Number(found[1]));
  expect(Number((await chip.textContent())!.match(/\d+/)![0])).toBeGreaterThanOrEqual(Math.min(decoded, encoded, whole));

  // New readings keep arriving without any request from the page.
  const firstAt = (await chip.getAttribute("data-sampled-at"))!;
  await expect(chip).not.toHaveAttribute("data-sampled-at", firstAt, { timeout: 10_000 });
  await expect(chip).not.toHaveAttribute("data-sampled-at", (await chip.getAttribute("data-sampled-at"))!, { timeout: 10_000 });

  for (const size of [{ width: 360, height: 780 }, { width: 412, height: 915 }]) {
    await page.setViewportSize(size);
    await expectCornersFit(page, `${size.width}`);
    await page.screenshot({ path: `test-results/acceptance/gpu-chip-${info.project.name}-${size.width}.png` });
  }

  // The widest label, 10×, with the chip showing.
  await page.setViewportSize({ width: 360, height: 780 });
  await page.getByTestId("camera-playback-speed").click();
  await page.locator('[data-slot="menu-radio-item"]', { hasText: "10×" }).click();
  await expect(page.getByTestId("camera-playback-speed")).toHaveText("10×");
  await expect(chip).toBeVisible();
  for (const size of [{ width: 360, height: 780 }, { width: 412, height: 915 }]) {
    await page.setViewportSize(size);
    await expectCornersFit(page, `10x ${size.width}`);
    await page.screenshot({ path: `test-results/acceptance/gpu-chip-10x-${info.project.name}-${size.width}.png` });
  }
  await page.setViewportSize({ width: 360, height: 780 });
  const toggle = page.getByTestId("camera-playback-fullscreen-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-label", "退出全屏");
  await expect(chip).toBeVisible();
  expect(await chip.evaluate((node) => node.closest('[data-fullscreen="true"]') !== null)).toBe(true);
  await expectInside(page, await chip.boundingBox(), "chip in fullscreen");
  await expectCornersFit(page, "fullscreen 360");
  await page.screenshot({ path: `test-results/acceptance/gpu-chip-fullscreen-${info.project.name}-360.png` });
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-label", "全屏播放");
});

test("several browsers share one subscription to go2rtc, and it is released when the last one leaves", async ({ browser }) => {
  expect(await subscribers()).toBe(0);
  const pages: Page[] = [];
  for (let index = 0; index < 2; index += 1) {
    const context = await browser.newContext({ serviceWorkers: "block", viewport: { width: 360, height: 780 } });
    const page = await context.newPage();
    pages.push(page);
    await openRecordedPlayer(page);
    await expect(page.getByTestId(CHIP)).toBeVisible();
  }
  expect(await subscribers(), "two browsers, one upstream subscription").toBe(1);

  await pages[0].context().close();
  await expect.poll(subscribers, { message: "one browser still watching" }).toBe(1);
  await expect(pages[1].getByTestId(CHIP)).toBeVisible();

  await pages[1].context().close();
  await expect.poll(subscribers, { message: "the last browser left", timeout: 15_000 }).toBe(0);
});

test("a hidden tab gives up the subscription and takes it again when it is shown", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openRecordedPlayer(page);
  await expect(page.getByTestId(CHIP)).toBeVisible();
  expect(await subscribers()).toBe(1);

  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByTestId(CHIP)).toHaveCount(0);
  await expect.poll(subscribers, { timeout: 15_000 }).toBe(0);

  await page.evaluate(() => {
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await expect(page.getByTestId(CHIP)).toBeVisible();
  await expect.poll(subscribers).toBe(1);
});

test("the chip disappears without any error text when go2rtc stops, and returns when it is back", async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openRecordedPlayer(page);
  await expect(page.getByTestId(CHIP)).toBeVisible();
  const before = await page.locator("body").innerText();

  await stopGo2rtc();
  await expect(page.getByTestId(CHIP)).toHaveCount(0, { timeout: 20_000 });
  const after = await page.locator("body").innerText();
  expect(after).not.toMatch(/显卡|GPU|gpu|unavailable|错误/);
  expect(after.length).toBeGreaterThan(0);
  expect(before).toMatch(/显卡/);
  await expect(page.getByTestId("camera-playback-speed")).toBeVisible();
  await page.screenshot({ path: `test-results/acceptance/gpu-chip-hidden-${info.project.name}-360.png` });

  await startGo2rtc();
  await expect(page.getByTestId(CHIP)).toBeVisible({ timeout: 60_000 });
  await expect.poll(subscribers).toBe(1);
});
