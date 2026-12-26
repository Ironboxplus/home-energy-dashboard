import { expect, test, type Page } from "@playwright/test";
import { boxesIntersect, expectCleanLayout, expectNoPageOverflow } from "../support/layout-audit";
import { readOpera } from "../support/opera-fixture";

/**
 * 戏曲 as 换台: /opera is one performance filling the screen, swiped up/down to the next/previous one; 转过来 turns the
 * whole stage a quarter so a viewer lying on their side can watch on an upright tablet; /opera/list (剧目) is the way to
 * one particular performance. Against the REAL Jellyfin catalogue of the dashboard under test; nothing is intercepted and
 * nothing plays here (playback is in opera-playback.spec.ts), so only the channel changes, turning and layout.
 */
test.use({ serviceWorkers: "block" });

/** A finger (mouse-driven pointer) dragged across the stage by (dx, dy) screen pixels. */
async function swipe(page: Page, dx: number, dy: number) {
  const box = await page.getByTestId("opera-feed").boundingBox();
  if (!box) throw new Error("no feed");
  // Off-centre, clear of the centred ▶ and of the centred button row.
  const x = box.x + box.width * 0.2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + dx / 2, y + dy / 2, { steps: 4 });
  await page.mouse.move(x + dx, y + dy, { steps: 4 });
  await page.mouse.up();
}

const currentTitle = (page: Page) => page.getByTestId("opera-title").last();
const idUrl = (id: string) => new RegExp(`/opera\\?id=${id}$`);

test("swiping up is the next performance, down the previous one, and the address follows", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  const { items, index, item } = await readOpera(page);
  const next = items[index + 1]!;
  await page.goto(`/opera?id=${item.id}`);
  await expect(currentTitle(page)).toHaveText(item.title);
  await expect(page.getByTestId("opera-next-hint")).toContainText(next.title);

  await swipe(page, 0, -240);
  await expect(page.getByTestId("opera-announce")).toContainText(next.title);
  await expect(currentTitle(page)).toHaveText(next.title);
  await expect(page).toHaveURL(idUrl(next.id));

  await swipe(page, 0, 240);
  await expect(currentTitle(page)).toHaveText(item.title);
});

test("a swipe by mistake is undone from the announcement, and a short drift changes nothing", async ({ page }) => {
  const { items, index, item } = await readOpera(page);
  await page.goto(`/opera?id=${item.id}`);
  await swipe(page, 0, -30);
  await expect(currentTitle(page)).toHaveText(item.title);

  await swipe(page, 0, -240);
  await expect(currentTitle(page)).toHaveText(items[index + 1]!.title);
  await page.getByTestId("opera-announce-back").click();
  await expect(currentTitle(page)).toHaveText(item.title);
});

test("the keyboard (or a remote's arrows) changes the channel too, across 合集", async ({ page }) => {
  const { items } = await readOpera(page);
  // The last performance of the first 合集 and the first of the next one.
  const lastOfFirst = items.findIndex((item, at) => at > 0 && item.collection !== items[0]!.collection) - 1;
  await page.goto(`/opera?id=${items[lastOfFirst]!.id}`);
  await expect(currentTitle(page)).toHaveText(items[lastOfFirst]!.title);
  await page.keyboard.press("ArrowDown");
  await expect(currentTitle(page)).toHaveText(items[lastOfFirst + 1]!.title);
  await page.keyboard.press("ArrowUp");
  await expect(currentTitle(page)).toHaveText(items[lastOfFirst]!.title);
});

test("转过来 turns the stage a quarter; the stage's own up then points at the screen's right, and it is remembered", async ({ page }) => {
  await page.setViewportSize({ width: 820, height: 1180 });
  const { items, index, item } = await readOpera(page);
  await page.goto(`/opera?id=${item.id}`);
  const feed = page.getByTestId("opera-feed");
  await expect(feed).toHaveAttribute("data-layout", "tall");

  await page.getByTestId("opera-turn").click();
  await expect(feed).toHaveAttribute("data-rotation", "90");
  // An upright portrait tablet, turned: the stage is now landscape.
  await expect(feed).toHaveAttribute("data-layout", "wide");
  const box = await feed.boundingBox();
  expect(box && Math.round(box.width)).toBe(820);
  expect(box && Math.round(box.height)).toBe(1180);

  await swipe(page, 240, 0);
  await expect(currentTitle(page)).toHaveText(items[index + 1]!.title);

  await page.reload();
  await expect(page.getByTestId("opera-feed")).toHaveAttribute("data-rotation", "90");
});

test("剧目: 剧种 chips, 合集 blocks, and a poster opens 换台 there", async ({ page }) => {
  const { items } = await readOpera(page);
  await page.goto("/opera/list");
  await expect(page.getByRole("heading", { level: 1 })).toHaveText("剧目");
  await expect(page.getByTestId("opera-collection").first()).toBeVisible();

  const chips = page.getByTestId("opera-category");
  await expect(chips.first()).toBeVisible();
  await chips.last().click();
  await expect(page.getByTestId("opera-shelf").getByTestId("opera-poster").first()).toBeVisible();
  await page.getByTestId("opera-shelf").getByTestId("opera-poster").first().getByRole("link").click();
  await expect(page).toHaveURL(/\/opera\?id=/);
  const id = new URL(page.url()).searchParams.get("id");
  expect(items.some((item) => item.id === id), "the poster opened a real catalogue entry").toBe(true);
  await expect(currentTitle(page)).toHaveText(items.find((item) => item.id === id)!.title);
});

test("an old per-performance address lands on that performance in 换台", async ({ page }) => {
  const { item } = await readOpera(page);
  await page.goto(`/opera/${item.id}`);
  await expect(page).toHaveURL(idUrl(item.id));
  await expect(currentTitle(page)).toHaveText(item.title);
});

test("an unapproved device is told so, with a way back to approve", async ({ page }) => {
  await page.goto("/opera");
  await expect(page.getByTestId("opera-feed-unauthorized")).toBeVisible();
});

for (const viewport of [{ width: 360, height: 780 }, { width: 412, height: 915 }, { width: 820, height: 1180 }, { width: 1180, height: 820 }, { width: 915, height: 412 }]) {
  test(`layout at ${viewport.width}x${viewport.height}: 换台 and 剧目`, async ({ page }) => {
    await page.setViewportSize(viewport);
    await page.emulateMedia({ reducedMotion: "reduce" });
    // A performance saves its place from its own teardown; that once fed
    // itself into "Maximum update depth exceeded" on every channel.
    const loops: string[] = [];
    page.on("console", (message) => { if (/Maximum update depth/.test(message.text())) loops.push(message.text()); });
    const { item } = await readOpera(page);
    await page.goto(`/opera?id=${item.id}`);
    await expect(currentTitle(page)).toBeVisible();
    await expect(page.getByTestId("opera-play")).toBeVisible();
    await expectNoPageOverflow(page);
    await expectCleanLayout(page.getByTestId("opera-feed"), "换台");
    // The title never sits on ▶ (it did on a phone held sideways).
    expect(await boxesIntersect(currentTitle(page), page.getByTestId("opera-play")), "title over ▶").toBe(false);
    // Every control is on the screen, none cut off at an edge.
    for (const testId of ["opera-pause-toggle", "opera-restart", "opera-turn", "opera-list", "opera-home"]) {
      const box = await page.getByTestId(testId).boundingBox();
      if (!box) throw new Error(`no ${testId}`);
      expect(box.x, testId).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height, testId).toBeLessThanOrEqual(viewport.height);
      expect(box.x + box.width, testId).toBeLessThanOrEqual(viewport.width);
    }
    await page.evaluate(() => Promise.all(document.getAnimations().map((animation) => animation.finished.catch(() => undefined))));
    await page.screenshot({ path: `test-results/acceptance/opera-${viewport.width}x${viewport.height}-feed.png` });

    await page.goto("/opera/list");
    await expect(page.getByTestId("opera-shelf")).toBeVisible();
    await expectNoPageOverflow(page);
    await expectCleanLayout(page.locator("main"), "剧目");
    await page.screenshot({ path: `test-results/acceptance/opera-${viewport.width}x${viewport.height}-list.png`, fullPage: true });
    expect(loops, "render loop").toEqual([]);
  });
}
