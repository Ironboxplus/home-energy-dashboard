import { build } from "esbuild";
import { createServer, type Server } from "node:http";
import { readFileSync, readdirSync } from "node:fs";
import { resolve } from "node:path";
import { expect, test, type Page } from "@playwright/test";

// Runs the real React controls with a simulated MSE boundary. Requires pnpm build for the current CSS;
// never starts Next, reads a deployment .env, connects to a camera, or claims to test media decoding.
let server: Server;
let origin: string;
let unexpectedRequests: string[] = [];
test.beforeEach(() => {
  unexpectedRequests = [];
});
test.afterEach(() => {
  expect(
    unexpectedRequests,
    "unexpected fixture HTTP requests must fail the test",
  ).toEqual([]);
});
test.beforeAll(async () => {
  const result = await build({
    entryPoints: [resolve("tests/support/camera-controls-fixture.tsx")],
    bundle: true,
    write: false,
    platform: "browser",
    format: "iife",
    jsx: "automatic",
    tsconfig: "tsconfig.json",
    logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
    alias: {
      "@/features/camera/playback/mse-stream-player": resolve(
        "tests/support/camera-controls-mse.ts",
      ),
    },
  });
  const js = result.outputFiles[0].text;
  const css = readdirSync(".next/static/chunks")
    .filter((name) => name.endsWith(".css"))
    .map((name) => readFileSync(resolve(".next/static/chunks", name), "utf8"))
    .join("\n");
  server = createServer((req, res) => {
    if (req.url === "/bundle.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(js);
    } else if (req.url === "/style.css") {
      res.setHeader("Content-Type", "text/css");
      res.end(css);
    } else if (req.url === "/favicon.ico") {
      res.writeHead(204);
      res.end();
    } else if (
      req.method === "GET" &&
      req.url === "/api/v1/camera/gpu/stream"
    ) {
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      });
      res.write("event: unavailable\ndata: {}\n\n");
    } else if (new URL(req.url!, "http://localhost").pathname === "/") {
      res.setHeader("Content-Type", "text/html; charset=utf-8");
      res.end(
        '<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="stylesheet" href="/style.css"></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>',
      );
    } else {
      unexpectedRequests.push(`${req.method} ${req.url}`);
      res.writeHead(500);
      res.end("Unexpected test request");
    }
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("missing local fixture port");
  origin = `http://127.0.0.1:${address.port}`;
});
test.afterAll(async () => {
  server?.closeAllConnections();
  await new Promise<void>((done) => server?.close(() => done()));
});

async function open(page: Page, query = "") {
  // The fixture has no upstream. Block anything other than its own HTTP server, including accidental real URLs.
  await page.route("**/*", (route) => {
    if (new URL(route.request().url()).origin === origin)
      return route.continue();
    unexpectedRequests.push(route.request().url());
    return route.abort();
  });
  await page.goto(origin + query);
  await expect(page.getByTestId("camera-visit-play")).toBeVisible();
}
const lastPlay = (page: Page) =>
  page.evaluate(() => window.cameraControlsTest.requests.at(-1)!);
async function respond(
  page: Page,
  response: "frame" | "timeout" | "io" = "frame",
) {
  await expect
    .poll(() => page.evaluate(() => Boolean(window.cameraControlsTest.respond)))
    .toBe(true);
  await page.evaluate(
    (response) => window.cameraControlsTest.respond!(response),
    response,
  );
}
async function play(page: Page) {
  await page.getByTestId("camera-visit-play").click();
  await respond(page);
}
async function choose(page: Page, speed: number, mediaSeconds?: number) {
  await expect(page.getByTestId("camera-playback-speed")).toBeEnabled();
  await page.getByTestId("camera-playback-speed").click();
  await expect(
    page.getByTestId(`camera-playback-speed-${speed}`),
  ).toBeVisible();
  // Change the media clock and click in one browser task, so the 250 ms progress poll cannot hide stale-position bugs.
  await page.evaluate(
    ({ speed, mediaSeconds }) => {
      if (mediaSeconds !== undefined)
        window.cameraControlsTest.seconds = mediaSeconds;
      document
        .querySelector<HTMLElement>(
          `[data-testid="camera-playback-speed-${speed}"]`,
        )!
        .click();
    },
    { speed, mediaSeconds },
  );
  await respond(page);
  await expect(page.getByTestId("camera-playback-speed")).toHaveText(
    speed === 1 ? "倍速" : `${speed}×`,
  );
  await expect(page.getByTestId("camera-playback-speed")).toBeEnabled();
}

test("100× uses the normal menu and keeps the exact current source time when changing speed", async ({
  page,
}) => {
  await open(page);
  await expect(page.getByTestId("camera-day-fast-review")).toHaveCount(0);
  await expect(page.getByText(/极速回顾|跳过空档|随时切回/)).toHaveCount(0);
  await play(page);
  const first = await lastPlay(page);
  await choose(page, 100, 17.25);
  expect(await lastPlay(page)).toMatchObject({
    key: first.key,
    speed: 100,
    startMs: 17250,
    follow: true,
  });
  await choose(page, 2, 0.125);
  expect(await lastPlay(page)).toMatchObject({
    key: first.key,
    speed: 1,
    startMs: 29750,
  });
  await expect(page.locator("video")).toHaveJSProperty("playbackRate", 2);
});

test("a requested stream stays pending until a frame arrives and exposes a timeout", async ({
  page,
}) => {
  await open(page);
  await page.getByTestId("camera-visit-play").click();
  await expect(page.getByTestId("camera-playback-speed")).toBeDisabled();
  await respond(page, "timeout");
  await expect(
    page.getByText("这段录像未能在合理时间内出现画面。", { exact: true }),
  ).toBeVisible();
  expect(
    await page.evaluate(() => window.cameraControlsTest.respond),
  ).toBeNull();
  expect(
    await page.evaluate(() => window.cameraControlsTest.requests.length),
  ).toBe(1);
});

test("day seek and reopening another visit retain 100× and the day thumb follows capture time", async ({
  page,
}) => {
  await open(page);
  await play(page);
  await choose(page, 100);
  const progress = (await page
    .getByTestId("camera-playback-scrub")
    .locator('[data-slot="slider-control"]')
    .boundingBox())!;
  await page.mouse.click(
    progress.x + progress.width * 0.5,
    progress.y + progress.height / 2,
  );
  await expect.poll(async () => (await lastPlay(page)).startMs).toBe(300000);
  await respond(page);
  expect((await lastPlay(page)).speed).toBe(100);
  const control = page
    .getByTestId("camera-timeline-density")
    .locator('[data-slot="slider-control"]');
  const box = (await control.boundingBox())!;
  await page.mouse.click(box.x + box.width * 0.5, box.y + box.height / 2);
  await expect
    .poll(async () => (await lastPlay(page)).key)
    .toBe(`rec:${new Date(2026, 9, 12, 8, 20).toISOString()}`);
  expect((await lastPlay(page)).startMs).toBe(300000);
  await respond(page);
  expect(await lastPlay(page)).toMatchObject({ speed: 100, follow: true });
  await expect(page.getByTestId("camera-playback-speed")).toHaveText("100×");
  await page.evaluate(() => {
    window.cameraControlsTest.seconds = 0.6;
  });
  await expect(
    page.getByTestId("camera-timeline-density").getByRole("slider"),
  ).toHaveAttribute(
    "aria-valuenow",
    String(new Date(2026, 9, 12, 8, 26).getTime()),
  );
  await page.getByTestId("camera-playback-close").click();
  await page.getByTestId("camera-visit-next").click();
  await play(page);
  await expect(page.getByTestId("camera-playback-speed")).toHaveText("100×");
  expect(await lastPlay(page)).toMatchObject({ speed: 100, startMs: 0 });
});
