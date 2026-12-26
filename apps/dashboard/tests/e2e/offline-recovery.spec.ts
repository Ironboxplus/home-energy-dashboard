import { expect, test } from "@playwright/test";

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
 * Service workers are blocked, the same as every other spec in this directory:
 * page.route() cannot see requests re-issued from the worker context, and the
 * recovery loop under test is the page's own inline script, not the worker's.
 */
test.use({ serviceWorkers: "block" });

/** The real endpoint the inline script probes -- matched the way the script asks for it. */
const HEALTH = "**/api/v1/health/live";

test("comes back by itself once the server is reachable again", async ({ page }) => {
  // Deliberately NOT stubbed: the local e2e server answers this for real, so
  // "recovered" here means a real 200 from a real route, not a fixture saying
  // so. The script probes immediately on load, so this should be quick.
  await page.goto("/offline");
  await expect(page).toHaveURL(/\/$|\/\?/, { timeout: 15_000 });
  await expect(page.getByRole("heading", { name: "家庭能源" })).toBeVisible();
});

test("keeps saying it is still trying while the server really is unreachable -- never a false 'recovered'", async ({ page }) => {
  await page.route(HEALTH, (route) => route.abort("failed"));

  await page.goto("/offline");

  // The honest state, in words an elderly reader can act on: still trying, and
  // it will come back on its own. Not a bare spinner, not "已恢复".
  await expect(page.getByTestId("offline-retry-status")).toHaveText(/还连不上/, { timeout: 10_000 });

  // And it must NOT have wandered off somewhere on a failed probe -- the whole
  // point of probing is that navigation waits for a real answer.
  await page.waitForTimeout(4_000);
  await expect(page).toHaveURL(/\/offline$/);
  await expect(page.getByTestId("offline-retry-status")).toHaveText(/还连不上|正在重试/);
});

test("the manual way out works even while every probe is failing", async ({ page }) => {
  // A link, not a button, precisely so it survives the case where the inline
  // script never ran; here the script IS running and failing, which is the
  // other half of the same requirement -- the user is never stuck waiting on
  // the automatic path.
  await page.route(HEALTH, (route) => route.abort("failed"));

  await page.goto("/offline");
  await expect(page.getByTestId("offline-retry-link")).toBeVisible();
  await page.getByTestId("offline-retry-link").click();

  await expect(page).toHaveURL(/\/$|\/\?/);
  await expect(page.getByRole("heading", { name: "家庭能源" })).toBeVisible();
});

test("still refuses to show stale readings -- the promise the page makes is unchanged", async ({ page }) => {
  await page.route(HEALTH, (route) => route.abort("failed"));
  await page.goto("/offline");

  await expect(page.getByText("为保护家庭数据，离线时不会显示或缓存旧用电信息。")).toBeVisible();
  // Nothing numeric-looking from the energy domain leaks onto this page: no
  // kWh, no ￥, no 度. A recovery loop is not permission to start rendering
  // cached readings here.
  const body = (await page.locator("main").innerText()).replace(/\s/g, "");
  expect(body).not.toMatch(/kWh|千瓦时|度电|￥/);
});
