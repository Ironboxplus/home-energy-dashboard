import { expect, test, type Page } from "@playwright/test";
import { expectPlaying, openRecordedPlayer } from "../support/visit-continue";

// 倍速播放 (PLAN_ONDEMAND_PLAYBACK.md), against the real server: the real recording player is hosted by
// /dev/playback-speed (DASHBOARD_PLAYBACK_SPEED_HARNESS=1) on a real recording, over the real data session out of the
// new go2rtc. Nothing is intercepted. The seam between visits at each speed is in camera-visit-continue.spec.ts.

test.use({ serviceWorkers: "block", launchOptions: { args: ["--autoplay-policy=no-user-gesture-required"] } });
test.describe.configure({ mode: "parallel" });
// Leaving the way a viewer does (pagehide, unmount), so the data session is closed rather than dropped with the context.
test.afterEach(async ({ page }) => { await page.goto("about:blank"); });

const MENU_ORDER = ["100×", "10×", "4×", "2×", "1.0×（正常）"] as const;

async function expectInsideViewport(page: Page, box: { x: number; y: number; width: number; height: number } | null, what: string) {
  const viewport = page.viewportSize()!;
  expect(box, `${what} has a box`).not.toBeNull();
  expect(box!.x, `${what} left`).toBeGreaterThanOrEqual(0);
  expect(box!.y, `${what} top`).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width, `${what} right`).toBeLessThanOrEqual(viewport.width);
  expect(box!.y + box!.height, `${what} bottom`).toBeLessThanOrEqual(viewport.height);
}

async function expectMenuInsideViewport(page: Page) {
  const menu = page.getByTestId("camera-playback-speed-menu");
  await expect(menu).toBeVisible();
  await expectInsideViewport(page, await menu.boundingBox(), "speed menu");
  const items = page.locator('[data-slot="menu-radio-item"]');
  await expect(items).toHaveText([...MENU_ORDER]);
  for (let index = 0; index < MENU_ORDER.length; index += 1) {
    const box = (await items.nth(index).boundingBox())!;
    expect(box.height, `row ${MENU_ORDER[index]} height`).toBeGreaterThanOrEqual(44);
    await expectInsideViewport(page, box, `row ${MENU_ORDER[index]}`);
    expect(await items.nth(index).evaluate((node) => node.scrollWidth <= node.clientWidth), `row ${MENU_ORDER[index]} clipped`).toBe(true);
  }
}

async function pickSpeed(page: Page, label: string) {
  await page.getByTestId("camera-playback-speed").click();
  await page.locator('[data-slot="menu-radio-item"]', { hasText: label }).click();
  await expect(page.getByTestId("camera-playback-speed-menu")).toHaveCount(0);
}

test("one compact speed control: 倍速 at 1x, a menu fastest first with the current rate checked, inside the screen", async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openRecordedPlayer(page);
  const trigger = page.getByTestId("camera-playback-speed");
  for (const size of [{ width: 360, height: 780 }, { width: 412, height: 915 }]) {
    await page.setViewportSize(size);
    const shot = (name: string) => page.screenshot({ path: `test-results/acceptance/playback-speed-${name}-${info.project.name}-${size.width}.png` });

    // Closed, at normal speed: the word 倍速, finger-sized, whole on screen, and no separate row of buttons.
    await expect(trigger).toHaveText("倍速");
    await expect(trigger).toHaveAttribute("aria-haspopup", "menu");
    await expect(trigger).toHaveAttribute("aria-expanded", "false");
    const box = (await trigger.boundingBox())!;
    // Same size as the other buttons in the picture's top-right toolbar, and the first of them.
    const refresh = (await page.getByTestId("camera-playback-refresh").boundingBox())!;
    expect(box.height).toBe(refresh.height);
    expect(box.width).toBeGreaterThanOrEqual(refresh.width);
    expect(box.x + box.width).toBeLessThanOrEqual(refresh.x);
    expect(await page.getByTestId("camera-playback-toolbar").evaluate((node, id) => node.firstElementChild === document.querySelector(`[data-testid="${id}"]`), "camera-playback-speed")).toBe(true);
    // Nothing of it hangs below the progress bar: the bottom container is exactly the progress row.
    const bottom = await page.getByTestId("camera-playback-bottom").boundingBox();
    const progress = (await page.getByTestId("camera-playback-progress").boundingBox())!;
    expect(bottom!.height).toBe(progress.height);
    await expectInsideViewport(page, box, "speed button");
    expect(await trigger.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await expect(page.getByRole("radiogroup", { name: "播放速度" })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await shot("closed-1x");

    // Open: five rows, fastest first, 1.0x checked.
    await trigger.click();
    await expect(trigger).toHaveAttribute("aria-expanded", "true");
    await expectMenuInsideViewport(page);
    const rows = page.locator('[data-slot="menu-radio-item"]');
    for (let index = 0; index < MENU_ORDER.length; index += 1) {
      await expect(rows.nth(index)).toHaveAttribute("aria-checked", MENU_ORDER[index] === "1.0×（正常）" ? "true" : "false");
    }
    await shot("open");

    // A tap outside closes it, and Escape does too.
    await page.mouse.click(2, size.height - 2);
    await expect(page.getByTestId("camera-playback-speed-menu")).toHaveCount(0);
    await trigger.click();
    await expect(page.getByTestId("camera-playback-speed-menu")).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByTestId("camera-playback-speed-menu")).toHaveCount(0);
  }
});

test("picking a speed plays at that speed, the button then names it, and 正常 gives 倍速 back", async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openRecordedPlayer(page);
  const trigger = page.getByTestId("camera-playback-speed");
  const video = page.locator("video");
  await expect(video).toHaveJSProperty("playbackRate", 1);

  for (const [label, rate, variant] of [["10×", 1, "h264"], ["4×", 1, "h264"], ["2×", 2, null]] as const) {
    await pickSpeed(page, label);
    await expectPlaying(page);
    await expect(trigger).toHaveText(label);
    await expect(video).toHaveJSProperty("playbackRate", rate);
    if (variant) await expect(video).toHaveAttribute("data-variant", variant);
    if (label === "10×") {
      for (const size of [{ width: 360, height: 780 }, { width: 412, height: 915 }]) {
        await page.setViewportSize(size);
        await expectInsideViewport(page, await trigger.boundingBox(), "speed button at 10x");
        await page.screenshot({ path: `test-results/acceptance/playback-speed-closed-10x-${info.project.name}-${size.width}.png` });
      }
      await page.setViewportSize({ width: 360, height: 780 });
    }
    // The menu marks what is playing.
    await trigger.click();
    await expect(page.locator('[data-slot="menu-radio-item"]', { hasText: label })).toHaveAttribute("aria-checked", "true");
    await page.keyboard.press("Escape");
  }

  await pickSpeed(page, "1.0×（正常）");
  await expectPlaying(page);
  await expect(trigger).toHaveText("倍速");
  await expect(video).toHaveJSProperty("playbackRate", 1);
});

/** The toolbar's buttons left to right, with their boxes. */
async function toolbarButtons(page: Page) {
  return page.getByTestId("camera-playback-toolbar").locator("> *").evaluateAll((nodes) => nodes.map((node) => {
    const box = node.getBoundingClientRect();
    return { id: node.getAttribute("data-testid"), left: box.left, right: box.right };
  }));
}

test("fullscreen: no close X, the shrink button takes the right corner, and the speed menu stays inside the picture", async ({ page }, info) => {
  await page.setViewportSize({ width: 360, height: 780 });
  await openRecordedPlayer(page);
  const toggle = page.getByTestId("camera-playback-fullscreen-toggle");
  const close = page.getByTestId("camera-playback-close");
  await expect(toggle).toBeVisible();

  // Not fullscreen: the X is the rightmost button, the enlarge button keeps its place before refresh.
  await expect(close).toBeVisible();
  let order = await toolbarButtons(page);
  expect(order.at(-1)?.id).toBe("camera-playback-close");
  expect(order.map((entry) => entry.id)).toEqual(["camera-playback-speed", "camera-playback-sound", "camera-playback-fullscreen-toggle", "camera-playback-refresh", "camera-playback-close"]);

  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-label", "退出全屏");
  await expect(close).toHaveCount(0);
  order = await toolbarButtons(page);
  expect(order.at(-1)?.id, "the shrink button is the rightmost control").toBe("camera-playback-fullscreen-toggle");
  const toolbarRight = (await page.getByTestId("camera-playback-toolbar").boundingBox())!;
  expect(Math.abs(order.at(-1)!.right - (toolbarRight.x + toolbarRight.width))).toBeLessThan(1);
  for (let index = 1; index < order.length; index += 1) expect(order[index].left, "buttons do not overlap").toBeGreaterThanOrEqual(order[index - 1].right);
  await page.screenshot({ path: `test-results/acceptance/playback-fullscreen-no-close-${info.project.name}-360.png` });

  await page.getByTestId("camera-playback-speed").click();
  await expectMenuInsideViewport(page);
  // Only the fullscreen element's own subtree is visible, so the menu has to be in it.
  expect(await page.getByTestId("camera-playback-speed-menu").evaluate((node) => node.closest('[data-fullscreen="true"]') !== null)).toBe(true);
  await page.screenshot({ path: `test-results/acceptance/playback-fullscreen-menu-${info.project.name}-360.png` });
  await page.keyboard.press("Escape");
  await expect(page.getByTestId("camera-playback-speed-menu")).toHaveCount(0);

  // Tapping it leaves fullscreen and the X comes back as the rightmost button.
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-label", "全屏播放");
  await expect(close).toBeVisible();
  expect((await toolbarButtons(page)).at(-1)?.id).toBe("camera-playback-close");
});

test("fullscreen in landscape, the way a phone is turned: still no X, shrink button at the right", async ({ page }, info) => {
  await page.setViewportSize({ width: 780, height: 360 });
  await openRecordedPlayer(page);
  const toggle = page.getByTestId("camera-playback-fullscreen-toggle");
  await toggle.click();
  await expect(toggle).toHaveAttribute("aria-label", "退出全屏");
  await expect(page.getByTestId("camera-playback-close")).toHaveCount(0);
  expect((await toolbarButtons(page)).at(-1)?.id).toBe("camera-playback-fullscreen-toggle");
  await page.screenshot({ path: `test-results/acceptance/playback-fullscreen-no-close-landscape-${info.project.name}-780x360.png` });
  await toggle.click();
  await expect(page.getByTestId("camera-playback-close")).toBeVisible();
});
