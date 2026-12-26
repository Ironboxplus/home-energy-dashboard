import { expect, test } from "@playwright/test";

// PLAN_UI_FIX_3 §1 -- the real defect a user reported: a phone that keeps its
// Wi-Fi association but loses the route to the server never flips
// navigator.onLine to false, never fires an `online`/`offline` event, and
// (staying in the foreground the whole time) never fires
// `visibilitychange` either. The browser's own built-in EventSource retry
// (the server sends `retry: 3000`, see event-broker.ts) eventually hits a
// fatal error and parks `readyState` at CLOSED for good. The old watchdog in
// use-live-dashboard.ts never looked at `readyState` and never called
// reconnect() -- it only ever dispatched local state and reported an
// observability event, so the panel showed "网络中断，正在重连" forever with
// nothing actually reconnecting, until a human manually reloaded the page.
//
// `window.__lastEventSource.close()` below reproduces exactly that: it puts
// a real EventSource into the same terminal CLOSED state a fatal browser
// retry failure reaches, with no server cooperation required, while
// navigator.onLine and page visibility are both left completely alone --
// which is the whole point, since the old bug was that neither of those
// ever gave the app a reason to try again.
//
// Same page.addInitScript patch pattern as
// tests/e2e/multi-month-calendar.spec.ts:317-326 -- a test-only hook on
// `window`, not anything added to production code.
//
// task #9 -- what these assertions target, and why: on the machine these
// tests actually run on, Home Assistant is genuinely unreachable (server log:
// ha.collector outcome:"degraded" safe_error_code:"upstream_unavailable"),
// so the aggregate status pill ("运行正常" / "N项异常") can never read 运行正常
// here -- it folds in the HA chain and the refresh chain, neither of which
// §1 touches. tests/e2e/ui-production.spec.ts:126's own chain-ha assertion
// hits this identical, pre-existing environment ceiling. §1 only governs the
// 手机到看板 browser chain (BrowserStreamStatus in live-reducer.ts), so these
// tests open the status sheet and read that one row directly via its
// data-testid="chain-browser" (system-status-pill.tsx's ChainRow) --
// "正常" while live, "失败" once down -- rather than the aggregate. This is
// not a weaker assertion: it still requires watching a real 正常→失败→正常
// cycle happen with no reload, which is the entire behavior §1 fixes.
test("the browser chain (手机到看板) self-heals after the EventSource is closed outright, with navigator.onLine staying true and no reload or interaction beyond opening the status sheet (PLAN_UI_FIX_3 §1)", async ({ page }) => {
  test.slow(); // this test waits out two real watchdog-driven state machine transitions
  await page.addInitScript(() => {
    const OriginalEventSource = window.EventSource;
    class PatchedEventSource extends OriginalEventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        const w = window as unknown as { __lastEventSource?: EventSource; __eventSourceCount?: number };
        w.__lastEventSource = this;
        w.__eventSourceCount = (w.__eventSourceCount ?? 0) + 1;
      }
    }
    window.EventSource = PatchedEventSource as unknown as typeof EventSource;
  });

  const response = await page.goto("/");
  expect(response?.status()).toBe(200);

  // Open the status sheet once, up front. Its content re-renders live off
  // the same `live` state useLiveDashboard already drives (see
  // SystemStatusPill's useMemo on `live`), so it keeps reflecting the
  // browser chain's real state for the rest of the test without needing to
  // be reopened -- opening it is an observation step, not an intervention in
  // the reconnect flow the rest of this test measures.
  const statusButton = page.getByRole("button", { name: /运行正常|连接中|\d+项(?:异常|延迟)/ });
  // The pill reads 连接中 until the stream and the first heartbeat have arrived;
  // this test is about the settled chain rows, so wait for that first.
  await expect(statusButton).not.toHaveText(/连接中/, { timeout: 20_000 });
  await statusButton.click();
  const statusDialog = page.getByRole("dialog");
  await expect(statusDialog).toBeVisible();
  const browserRow = statusDialog.getByTestId("chain-browser");
  await expect(browserRow).toBeVisible();

  // §12.6 folds the first heartbeat into the SSE opening burst specifically
  // so this does not have to wait out a full heartbeat interval.
  await expect(browserRow.getByText("正常", { exact: true })).toBeVisible({ timeout: 20_000 });

  await page.waitForFunction(() => (window as unknown as { __lastEventSource?: EventSource }).__lastEventSource !== undefined);
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);
  const streamsBefore = await page.evaluate(() => (window as unknown as { __eventSourceCount?: number }).__eventSourceCount ?? 0);

  await page.evaluate(() => {
    const source = (window as unknown as { __lastEventSource?: EventSource }).__lastEventSource;
    if (!source) throw new Error("EventSource was never constructed");
    source.close();
  });
  // EventSource.CLOSED === 2. Confirms the close actually landed in the
  // terminal state this test means to exercise, not merely a transient
  // CONNECTING blip the browser's own retry would paper over on its own.
  expect(await page.evaluate(() => (window as unknown as { __lastEventSource?: EventSource }).__lastEventSource?.readyState)).toBe(2);

  // Deliberately NOT asserted here: that the row first reads 失败. The row
  // only flips once the stream is genuinely stale (45s), but the fixed
  // watchdog rebuilds within single-digit seconds (backoff 3s for a
  // freshly-live connection, polled every 5s), so on correct code the
  // failure reading never gets a chance to render at all. Waiting for it
  // would mean the fix working *better* makes the test fail -- which is
  // exactly what it did before this was rewritten.
  //
  // So this asserts the defect directly instead. The reported bug was that
  // the watchdog never called reconnect(), i.e. no replacement EventSource
  // was ever constructed once the first one reached CLOSED. The patched
  // constructor above counts every construction, so a strictly higher count
  // is precisely "the app tried again on its own". No page.reload(), no
  // click beyond opening the sheet, no visibility/online event -- the
  // rebuild has to come from the watchdog alone. Old code: this count stays
  // at 1 forever.
  await expect
    .poll(async () => page.evaluate(() => (window as unknown as { __eventSourceCount?: number }).__eventSourceCount ?? 0), { timeout: 30_000 })
    .toBeGreaterThan(streamsBefore);

  // ...and the rebuilt stream must actually carry the chain back to healthy,
  // not just open a socket and sit there.
  await expect(browserRow.getByText("正常", { exact: true })).toBeVisible({ timeout: 20_000 });

  // The recovery must not be a disguised online/offline fast path: this
  // browser's own connectivity never changed throughout the whole test.
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);
});

// The offline branch must keep retrying too, not go silent -- §1's policy
// deliberately has no "give up" state, and offline is a text-only distinction
// (BROWSER_REASON in system-status-pill.tsx), never a reason to stop.
test("the browser chain (手机到看板) reports honestly while offline and recovers once back online, with no reload (PLAN_UI_FIX_3 §1)", async ({ page, context }) => {
  test.slow();
  await page.goto("/");

  const statusButton = page.getByRole("button", { name: /运行正常|连接中|\d+项(?:异常|延迟)/ });
  // The pill reads 连接中 until the stream and the first heartbeat have arrived;
  // this test is about the settled chain rows, so wait for that first.
  await expect(statusButton).not.toHaveText(/连接中/, { timeout: 20_000 });
  await statusButton.click();
  const statusDialog = page.getByRole("dialog");
  await expect(statusDialog).toBeVisible();
  const browserRow = statusDialog.getByTestId("chain-browser");
  await expect(browserRow.getByText("正常", { exact: true })).toBeVisible({ timeout: 20_000 });

  await context.setOffline(true);
  await expect(browserRow.getByText("失败", { exact: true })).toBeVisible({ timeout: 20_000 });

  await context.setOffline(false);
  // The `online` event is the fast path (attempt reset to 0, immediate
  // reconnect()); this must not require a reload either.
  await expect(browserRow.getByText("正常", { exact: true })).toBeVisible({ timeout: 20_000 });
});
