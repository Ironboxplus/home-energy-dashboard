import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, test, type Page } from "@playwright/test";
import { loadRealE2eRuntime } from "../support/real-e2e-env";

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
 * How the network goes down. The first version flipped Playwright's
 * context.setOffline and let the real sw.js fall back to its cached
 * `/offline`. CI traces showed why that cannot work in Chromium: a service
 * worker's own fetch() is NOT bound by the context's offline switch, so sw.js
 * still passed `/api/v1/health/live` through to the server, got a real 200,
 * and the page went home before a single "still offline" assertion ran --
 * the test's "network down" never was.
 *
 * So the network is cut where a real outage cuts it: on the wire, between the
 * browser and the server. Each test talks to the real `next start` through a
 * tiny real TCP hop -- a node:http reverse proxy started in this file -- that
 * forwards every byte untouched while `offline` is false. While it is true:
 *
 *  - anything under `/api/` gets its socket destroyed: the page's real
 *    `fetch("/api/v1/health/live")` really REJECTS, exactly as it does with no
 *    route to the server (no fabricated 503 the page could mistake for "the
 *    server answered");
 *  - a page navigation is answered with the real server's own `/offline`
 *    HTML -- the very response sw.js's navigation fallback gives in the
 *    field (it serves its precached `/offline` in place of the rejected
 *    navigation, URL unchanged). The service worker itself is blocked here,
 *    so this hop plays that one part of it; the subject of these tests is the
 *    offline page's own recovery loop, not the worker;
 *  - static assets (CSS, icons) keep flowing, as sw.js would serve them from
 *    its cache.
 *
 * Nothing in the page is intercepted or replaced: the HTML, the inline
 * recovery script, its probe and its navigation home are all real, and every
 * "recovered" is a real 200 from the real health route.
 */

test.use({ serviceWorkers: "block" });

let upstream: URL;
let proxy: Server;
let proxyOrigin: string;
/** The test's own network switch: true cuts the wire the way an outage does (see the file comment). */
let offline = false;

function isNavigation(request: IncomingMessage): boolean {
  if (request.headers["sec-fetch-mode"] === "navigate") return true;
  return request.method === "GET" && request.headers["sec-fetch-mode"] === undefined && (request.headers.accept ?? "").includes("text/html");
}

/** Forwards one request to the real `next start`, byte for byte, at `path`. */
function forward(request: IncomingMessage, response: ServerResponse, path: string, stripValidators: boolean): void {
  const headers = { ...request.headers, host: upstream.host };
  if (stripValidators) {
    // A different document is being fetched than the browser asked for; its
    // validators belong to the other URL and must not turn this into a 304.
    delete headers["if-none-match"];
    delete headers["if-modified-since"];
  }
  const upstreamRequest = httpRequest(
    { protocol: upstream.protocol, hostname: upstream.hostname, port: upstream.port, method: request.method, path, headers },
    (upstreamResponse) => {
      response.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
      upstreamResponse.pipe(response);
    },
  );
  upstreamRequest.on("error", () => {
    if (!response.headersSent) response.writeHead(502);
    response.end();
  });
  request.pipe(upstreamRequest);
}

test.beforeAll(async () => {
  upstream = new URL(loadRealE2eRuntime().baseUrl);
  if (upstream.protocol !== "http:") throw new Error(`offline-recovery's proxy forwards plain HTTP only; the real stack is at ${upstream.href}`);
  proxy = createServer((request, response) => {
    const path = request.url ?? "/";
    if (offline) {
      if (path.startsWith("/api/")) {
        request.socket.destroy();
        return;
      }
      if (isNavigation(request)) {
        forward(request, response, "/offline", true);
        return;
      }
    }
    forward(request, response, path, false);
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", () => resolve());
  });
  proxyOrigin = `http://127.0.0.1:${(proxy.address() as AddressInfo).port}`;
});

test.afterAll(async () => {
  if (!proxy) return;
  proxy.closeAllConnections();
  await new Promise<void>((resolve) => proxy.close(() => resolve()));
});

test.afterEach(() => {
  offline = false;
});

/** The wire goes down, then the household opens the dashboard and lands on the honest offline page. */
async function landOffline(page: Page): Promise<void> {
  offline = true;
  await page.goto(`${proxyOrigin}/`);
  await expect(page.getByRole("heading", { name: "暂时离线" })).toBeVisible({ timeout: 15_000 });
}

test("comes back by itself once the server is reachable again", async ({ page }) => {
  // Online from the start: the page's first probe gets a real 200 from the
  // real health route, so "recovered" means a real answer, not a fixture.
  await page.goto(`${proxyOrigin}/offline`);
  await expect(page).toHaveURL(/\/$|\/\?/, { timeout: 15_000 });
  await expect(page.getByRole("heading", { name: "家庭能源" })).toBeVisible();
});

test("keeps saying it is still trying while the network really is down -- never a false 'recovered' -- and returns by itself when it comes back", async ({ page }) => {
  await landOffline(page);

  // The honest state, in words an elderly reader can act on: still trying, and
  // it will come back on its own. Not a bare spinner, not "已恢复".
  await expect(page.getByTestId("offline-retry-status")).toHaveText(/还连不上/, { timeout: 10_000 });

  // And it must NOT have wandered off on a failed probe -- navigation waits for a real answer.
  await page.waitForTimeout(4_000);
  await expect(page.getByRole("heading", { name: "暂时离线" })).toBeVisible();
  await expect(page.getByTestId("offline-retry-status")).toHaveText(/还连不上|正在重试/);

  // The wire really comes back: the page's own backoff loop (2 s doubling to
  // 15 s) makes its next real probe of /api/v1/health/live, finds the server,
  // and goes home without anyone touching it.
  const healthProbe = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/v1/health/live" && response.status() === 200, { timeout: 30_000 });
  offline = false;
  await healthProbe;
  await expect(page.getByRole("heading", { name: "家庭能源" })).toBeVisible({ timeout: 30_000 });
  await expect(page).toHaveURL(/\/$|\/\?/);
});

test("the manual way out, pressed while the network is still down, keeps the honest page instead of a browser error", async ({ page }) => {
  await landOffline(page);
  await expect(page.getByTestId("offline-retry-link")).toBeVisible();

  // The link's navigation finds the wire still down and is answered with the
  // same honest page again -- never a browser error page, never "已恢复".
  await page.getByTestId("offline-retry-link").click();
  await expect(page.getByRole("heading", { name: "暂时离线" })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByTestId("offline-retry-status")).not.toHaveText(/已恢复/);
  await expect(page.getByTestId("offline-retry-status")).toHaveText(/还连不上|正在重试/, { timeout: 10_000 });
  // Still down: it stays put rather than claiming a recovery.
  await page.waitForTimeout(3_000);
  await expect(page.getByRole("heading", { name: "暂时离线" })).toBeVisible();
});

test.describe("with no script at all (an old cached copy, a script error)", () => {
  // The case the plain <a href="/"> exists for: the inline retry loop never
  // runs, so nothing navigates by itself and the link is the only way out.
  test.use({ javaScriptEnabled: false });

  test("the plain link still gets the reader home from the real /offline page", async ({ page }) => {
    await page.goto(`${proxyOrigin}/offline`);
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
  await landOffline(page);

  await expect(page.getByText("为保护家庭数据，离线时不会显示或缓存旧用电信息。")).toBeVisible();
  // Nothing numeric-looking from the energy domain leaks onto this page: no
  // kWh, no ￥, no 度. A recovery loop is not permission to start rendering
  // cached readings here.
  const body = (await page.locator("main").innerText()).replace(/\s/g, "");
  expect(body).not.toMatch(/kWh|千瓦时|度电|￥/);
});
