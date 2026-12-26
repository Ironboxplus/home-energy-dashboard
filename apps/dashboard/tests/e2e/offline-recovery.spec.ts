import { expect, test, type Page } from "@playwright/test";

/**
 * `/offline` is what sw.js serves when a navigation fetch REJECTS. On
 * 2026-09-11 the household hit it in the real world, and the page they landed
 * on was three lines of static text: no retry, no button, no way back except
 * reopening the app. Confirmed against production that day -- loaded
 * `/offline` in a real browser with the network up and the server answering
 * 200, waited nine seconds, and it was still sitting there.
 *
 * So the thing to pin here is not "the offline page renders" (it always did),
 * it is **"the offline page gets you back out"** -- and, just as importantly,
 * that it does not claim recovery it hasn't got.
 *
 * Everything below is the real path, end to end, against the real `next
 * start`: the real sw.js is installed and precaches `/offline`, the browser
 * context really goes offline (Playwright's context.setOffline -- the same
 * switch a phone's airplane mode flips), the real navigation really rejects,
 * the real worker really falls back to its cached `/offline`, the page's own
 * inline script really probes the real `/api/v1/health/live`, and the network
 * really comes back. Nothing is intercepted.
 */

/** The real service worker is the subject here, so it is allowed (most specs block it). */
test.use({ serviceWorkers: "allow" });

/** Opens the real dashboard online and waits until the real sw.js controls the page with `/offline` precached. */
async function installServiceWorker(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "家庭能源" })).toBeVisible();
  await page.evaluate(async () => {
    const registration = await navigator.serviceWorker.ready;
    if (!navigator.serviceWorker.controller) {
      await new Promise<void>((resolve) => navigator.serviceWorker.addEventListener("controllerchange", () => resolve(), { once: true }));
    }
    // install's waitUntil(cache.addAll(["/offline", ...])) has finished once the worker is active.
    if (!registration.active) throw new Error("service worker never activated");
  });
  await expect
    .poll(() => page.evaluate(async () => Boolean(await caches.match("/offline"))), { message: "sw.js never precached /offline" })
    .toBe(true);
}

/** Goes offline for real and lands on the worker's cached `/offline` the way a household member does: by opening the dashboard. */
async function landOfflineFromServiceWorker(page: Page): Promise<void> {
  await installServiceWorker(page);
  await page.context().setOffline(true);
  await page.goto("/");
  await expect(page.getByRole("heading", { name: "暂时离线" })).toBeVisible({ timeout: 15_000 });
}

test.afterEach(async ({ page }) => {
  await page.context().setOffline(false);
});

test("comes back by itself once the server is reachable again", async ({ page }) => {
  // Online from the start: the page's first probe gets a real 200 from the
  // real health route, so "recovered" means a real answer, not a fixture.
  await page.goto("/offline");
  await expect(page).toHaveURL(/\/$|\/\?/, { timeout: 15_000 });
  await expect(page.getByRole("heading", { name: "家庭能源" })).toBeVisible();
});

test("keeps saying it is still trying while the network really is down -- never a false 'recovered' -- and returns by itself when it comes back", async ({ page }) => {
  await landOfflineFromServiceWorker(page);

  // The honest state, in words an elderly reader can act on: still trying, and
  // it will come back on its own. Not a bare spinner, not "已恢复".
  await expect(page.getByTestId("offline-retry-status")).toHaveText(/还连不上/, { timeout: 10_000 });

  // And it must NOT have wandered off on a failed probe -- navigation waits for a real answer.
  await page.waitForTimeout(4_000);
  await expect(page.getByRole("heading", { name: "暂时离线" })).toBeVisible();
  await expect(page.getByTestId("offline-retry-status")).toHaveText(/还连不上|正在重试/);

  // The network really comes back: the page's own loop (the browser's real
  // `online` event, then a real probe of /api/v1/health/live) finds the
  // server and goes home without anyone touching it.
  const healthProbe = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/health/live" && response.status() === 200, { timeout: 30_000 });
  await page.context().setOffline(false);
  await healthProbe;
  await expect(page.getByRole("heading", { name: "家庭能源" })).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(/\/$|\/\?/);
});

test("the manual way out, pressed while the network is still down, keeps the honest page instead of a browser error", async ({ page }) => {
  await landOfflineFromServiceWorker(page);
  await expect(page.getByTestId("offline-retry-link")).toBeVisible();

  // The link's navigation really rejects, and the worker answers with the
  // same honest page again -- never a browser error page, never "已恢复".
  await page.getByTestId("offline-retry-link").click();
  await expect(page.getByRole("heading", { name: "暂时离线" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("offline-retry-status")).not.toHaveText(/已恢复/);
  await expect(page.getByTestId("offline-retry-status")).toHaveText(/还连不上|正在重试/, { timeout: 10_000 });
});

test.describe("with no script at all (an old cached copy, a script error)", () => {
  // The case the plain <a href="/"> exists for: the inline retry loop never
  // runs, so nothing navigates by itself and the link is the only way out.
  test.use({ javaScriptEnabled: false, serviceWorkers: "block" });

  test("the plain link still gets the reader home from the real /offline page", async ({ page }) => {
    await page.goto("/offline");
    // Server-rendered state, untouched by any script: honest, not "recovered".
    await expect(page.getByTestId("offline-retry-status")).toHaveText("正在重试…");
    await page.waitForTimeout(3_000);
    await expect(page).toHaveURL(/\/offline$/);

    await page.getByTestId("offline-retry-link").click();
    await expect(page).toHaveURL(/\/$|\/\?/, { timeout: 30_000 });
    await expect(page.getByRole("heading", { name: "暂时离线" })).toHaveCount(0);
  });
});

test("still refuses to show stale readings -- the promise the page makes is unchanged", async ({ page }) => {
  await landOfflineFromServiceWorker(page);

  await expect(page.getByText("为保护家庭数据，离线时不会显示或缓存旧用电信息。")).toBeVisible();
  // Nothing numeric-looking from the energy domain leaks onto this page: no
  // kWh, no ￥, no 度. A recovery loop is not permission to start rendering
  // cached readings here.
  const body = (await page.locator("main").innerText()).replace(/\s/g, "");
  expect(body).not.toMatch(/kWh|千瓦时|度电|￥/);
});
