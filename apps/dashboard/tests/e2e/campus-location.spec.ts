import { expect, test, type Page } from "@playwright/test";
import { applyApprovedCameraSession } from "../support/camera-approved-session";

/**
 * 威海校园 live location (PLAN-2026-12-17-campus-live-location.md §2.3 / §2.3.1 / §3), against the REAL production
 * server, the REAL static campus assets and the REAL device-approval check -- nothing is intercepted. What the
 * location API reports (configured or not, a fix or none) is whatever the server under test has, so the assertions
 * follow the API's own answer instead of assuming one.
 *
 * Holds the old-phone rules in place: the home screen and the 2D map never fetch three.js or the 3.7 MB model, 3D is
 * fetched only on demand and either loads or falls back to 2D without an uncaught error, the floating bars are not
 * frosted glass over the live canvas, and every control is at least 44 px tall.
 */
test.use({ serviceWorkers: "block" });

const MODEL_PATH = "/campus/hitwh-campus-v1.glb";
const MAP_PATH = "/campus/hitwh-campus-map-v1.json";

function recordBrowserErrors(page: Page) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  page.on("console", (message) => {
    if (message.type() === "error") consoleErrors.push(message.text());
  });
  page.on("pageerror", (error) => pageErrors.push(error.message));
  return { consoleErrors, pageErrors };
}

function recordRequests(page: Page) {
  const paths: string[] = [];
  page.on("request", (request) => paths.push(new URL(request.url()).pathname));
  return paths;
}

function parseView(value: string | null): { cx: number; cy: number; scale: number } {
  const [cx, cy, scale] = (value ?? "").split(",").map(Number);
  return { cx: cx ?? Number.NaN, cy: cy ?? Number.NaN, scale: scale ?? Number.NaN };
}

/** Distinct colours in a sparse sample of the 2D canvas: a blank or single-fill canvas has one or two. */
async function sampledColourCount(page: Page): Promise<number> {
  return page.getByTestId("campus-map-2d").evaluate((element) => {
    const canvas = element as HTMLCanvasElement;
    const ctx = canvas.getContext("2d");
    if (!ctx) return 0;
    const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
    const colours = new Set<number>();
    for (let i = 0; i < data.length; i += 4 * 61) colours.add(((data[i] ?? 0) << 16) | ((data[i + 1] ?? 0) << 8) | (data[i + 2] ?? 0));
    return colours.size;
  });
}

test.describe("a browser that has not been approved", () => {
  test("gets 401 from every location route and a 等待授权 card on /campus -- no map, no place, no model", async ({ page, baseURL }) => {
    const requested = recordRequests(page);
    const origin = new URL(baseURL ?? "http://127.0.0.1:3100").origin;
    expect((await page.request.get("/api/v1/location/current")).status()).toBe(401);
    expect((await page.request.get("/api/v1/location/stream")).status()).toBe(401);
    expect((await page.request.post("/api/v1/location/sharing", { data: { paused: true } })).status()).toBe(403);
    expect((await page.request.post("/api/v1/location/sharing", { headers: { Origin: origin }, data: { paused: true } })).status()).toBe(401);

    await page.goto("/campus");
    const gate = page.getByTestId("campus-gate");
    await expect(gate).toHaveAttribute("data-access", "awaiting-approval");
    await expect(page.getByTestId("campus-gate-title")).toHaveText("等待授权");
    await expect(page.getByRole("link", { name: "返回首页" })).toBeVisible();
    await expect(page.getByTestId("campus-map-2d")).toHaveCount(0);
    await expect(page.getByTestId("campus-headline")).toHaveCount(0);
    expect(requested).not.toContain(MAP_PATH);
    expect(requested).not.toContain(MODEL_PATH);
  });

  test("the home card says 等待授权 and nothing about where anyone is", async ({ page }) => {
    await page.goto("/");
    const card = page.getByTestId("domain-card-campus");
    await expect(card).toHaveAttribute("data-state", "unauthorized");
    await expect(card.getByTestId("campus-card-status")).toHaveText("等待授权");
    await expect(card.getByTestId("campus-card-headline")).toHaveCount(0);
    await expect(card.getByTestId("campus-freshness")).toHaveCount(0);
    await expect(card.getByTestId("campus-battery")).toHaveCount(0);
  });
});

test.describe("an approved device", () => {
  test.beforeEach(async ({ page }) => {
    await applyApprovedCameraSession(page);
  });

  test("the home card opens /campus, which draws the 2D map with building names and fetches no 3D", async ({ page }) => {
    const requested = recordRequests(page);
    await page.goto("/");
    const card = page.getByTestId("domain-card-campus");
    await expect(card).toBeVisible();
    await expect(card).not.toHaveAttribute("data-state", "loading");
    await expect(card).not.toHaveAttribute("data-state", "unauthorized");

    await card.getByRole("link").click();
    await expect(page).toHaveURL(/\/campus$/);
    const canvas = page.getByTestId("campus-map-2d");
    await expect(canvas).toHaveAttribute("data-state", "ready");
    await expect(canvas).toHaveAttribute("data-labels", /主楼/);
    await expect(canvas).toHaveAttribute("data-labels", /图书馆/);
    expect(await sampledColourCount(page)).toBeGreaterThan(12);
    await expect(page.getByTestId("campus-page")).toHaveAttribute("data-mode", "2d");
    expect(requested).toContain(MAP_PATH);
    expect(requested).not.toContain(MODEL_PATH);
    expect(requested.some((path) => path.startsWith("/campus/draco/"))).toBe(false);
  });

  test("the header reflects the API's own snapshot, and only a viewer who may manage sharing sees the pause button", async ({ page }) => {
    const errors = recordBrowserErrors(page);
    await page.goto("/campus");
    await expect(page.getByTestId("campus-map-2d")).toHaveAttribute("data-state", "ready");
    const snapshot = (await (await page.request.get("/api/v1/location/current")).json()) as {
      configured: boolean;
      sharing_paused: boolean;
      can_manage_sharing: boolean;
      current: { presence: string; headline: string; in_campus: boolean } | null;
    };

    const headline = page.getByTestId("campus-headline");
    if (snapshot.current && !snapshot.sharing_paused) {
      if (snapshot.current.in_campus) {
        await expect(headline).toHaveText(snapshot.current.headline);
        await expect(page.getByTestId("campus-focus-me")).toBeVisible();
      } else {
        await expect(headline).toHaveText("威海校园");
        await expect(page.getByTestId("campus-presence")).toHaveAttribute("data-presence", snapshot.current.presence);
        await expect(page.getByTestId("campus-presence")).toContainText(snapshot.current.headline);
        await expect(page.getByTestId("campus-focus-me")).toHaveCount(0);
      }
      await expect(page.getByTestId("campus-freshness")).toBeVisible();
    } else {
      await expect(headline).toHaveText("威海校园");
      const expected = !snapshot.configured ? "尚未配置定位" : snapshot.sharing_paused ? "已暂停位置共享" : "暂无位置记录";
      await expect(page.getByTestId("campus-subline")).toHaveText(expected);
      await expect(page.getByTestId("campus-focus-me")).toHaveCount(0);
      await expect(page.getByTestId("campus-presence")).toHaveCount(0);
    }
    await expect(page.getByTestId("campus-sharing-toggle")).toHaveCount(snapshot.can_manage_sharing ? 1 : 0);
    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });

  test("a landmark chip flies the 2D map there and the zoom buttons change the scale", async ({ page }) => {
    const errors = recordBrowserErrors(page);
    await page.goto("/campus");
    const canvas = page.getByTestId("campus-map-2d");
    await expect(canvas).toHaveAttribute("data-state", "ready");

    await page.getByTestId("campus-focus-library").click();
    // 图书馆 is at about (-256, 727) campus metres; the view centre sits within a header's height of it.
    await expect.poll(async () => {
      const view = parseView(await canvas.getAttribute("data-view"));
      return Math.hypot(view.cx + 256, view.cy - 727);
    }).toBeLessThan(200);
    const landed = parseView(await canvas.getAttribute("data-view"));

    await page.getByTestId("campus-zoom-in").click();
    await expect.poll(async () => parseView(await canvas.getAttribute("data-view")).scale).toBeGreaterThan(landed.scale * 1.8);

    await page.getByTestId("campus-focus-overview").click();
    await expect.poll(async () => parseView(await canvas.getAttribute("data-view")).scale).toBeLessThan(landed.scale);
    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });

  test("the floating bars are solid, not frosted glass over the live map, and every control is at least 44 px", async ({ page }) => {
    await page.goto("/campus");
    await expect(page.getByTestId("campus-map-2d")).toHaveAttribute("data-state", "ready");
    const blurred = await page.evaluate(() =>
      Array.from(document.querySelectorAll("[data-testid='campus-page'] *"))
        .filter((element) => {
          const style = getComputedStyle(element) as CSSStyleDeclaration & { webkitBackdropFilter?: string };
          return (style.backdropFilter && style.backdropFilter !== "none") || (style.webkitBackdropFilter && style.webkitBackdropFilter !== "none");
        })
        .map((element) => element.outerHTML.slice(0, 80)),
    );
    expect(blurred).toEqual([]);

    const controls = [
      page.getByRole("link", { name: "返回首页" }),
      page.getByTestId("campus-mode-2d"),
      page.getByTestId("campus-mode-3d"),
      page.getByTestId("campus-zoom-in"),
      page.getByTestId("campus-zoom-out"),
      page.getByTestId("campus-focus-main"),
      page.getByTestId("campus-focus-overview"),
    ];
    for (const control of controls) {
      const box = await control.boundingBox();
      expect(box, await control.evaluate((element) => element.outerHTML.slice(0, 60))).not.toBeNull();
      expect(box!.height).toBeGreaterThanOrEqual(44);
      expect(box!.width).toBeGreaterThanOrEqual(44);
    }
  });

  test("3D is fetched only when asked for, then loads the model -- or, without WebGL 2, stays on 2D and says so", async ({ page }) => {
    test.setTimeout(150_000);
    const errors = recordBrowserErrors(page);
    const requested = recordRequests(page);
    await page.goto("/campus");
    await expect(page.getByTestId("campus-map-2d")).toHaveAttribute("data-state", "ready");
    expect(requested).not.toContain(MODEL_PATH);

    const webgl2 = await page.evaluate(() => {
      const gl = document.createElement("canvas").getContext("webgl2");
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
      return gl !== null;
    });
    await page.getByTestId("campus-mode-3d").click();

    if (webgl2) {
      const scene = page.getByTestId("campus-scene-3d");
      // A software-GL CI browser can lose the context on a 1M-triangle scene; that must land back on 2D, never on a crash.
      await expect
        .poll(async () => {
          if ((await page.getByTestId("campus-page").getAttribute("data-mode")) === "2d") return "fell-back";
          return (await scene.count()) > 0 ? await scene.getAttribute("data-state") : "loading-chunk";
        }, { timeout: 120_000 })
        .toMatch(/^(ready|fell-back)$/);
      expect(requested).toContain(MODEL_PATH);
      expect(requested).toContain("/campus/draco/draco_decoder.wasm");
      if ((await page.getByTestId("campus-page").getAttribute("data-mode")) === "3d") {
        await expect(page.getByTestId("campus-mode-3d")).toHaveAttribute("aria-pressed", "true");
        await expect(scene.locator("canvas")).toHaveCount(1);
        // Back to 2D: the WebGL canvas goes with the scene.
        await page.getByTestId("campus-mode-2d").click();
        await expect(page.getByTestId("campus-map-2d")).toHaveAttribute("data-state", "ready");
        await expect(page.getByTestId("campus-scene-3d")).toHaveCount(0);
        await expect(page.locator("canvas")).toHaveCount(1);
      } else {
        await expect(page.getByTestId("campus-notice")).toBeVisible();
        await expect(page.getByTestId("campus-map-2d")).toHaveAttribute("data-state", "ready");
      }
    } else {
      await expect(page.getByTestId("campus-notice")).toContainText("暂不支持 3D");
      await expect(page.getByTestId("campus-page")).toHaveAttribute("data-mode", "2d");
      expect(requested).not.toContain(MODEL_PATH);
    }
    expect(errors.pageErrors).toEqual([]);
    expect(errors.consoleErrors).toEqual([]);
  });
});
