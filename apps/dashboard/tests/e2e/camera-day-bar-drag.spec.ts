import { expect, test, type Page } from "@playwright/test";

// User report: 「当全天进度条在中间的时候，这时候拖动会有鬼畜抽动」 -- on the
// 全天 bar (camera-timeline-density.tsx), not the video's own progress bar.
// The real bar is hosted on a fixed day by /dev/day-bar (started with
// DASHBOARD_DAY_BAR_HARNESS=1), whose entries are rebuilt every 700 ms the
// way the open day is re-read every 10 s. The thumb is carried to the middle
// of the day and held there while several re-reads arrive; at every pointer
// step it has to be under the pointer.

const MAX_OFFSET_PX = 3;

async function thumbCenterX(page: Page): Promise<number> {
  const box = await page.locator('[data-testid="camera-timeline-density"] [data-slot="slider-thumb"]').first().boundingBox();
  if (!box) throw new Error("no day-bar thumb");
  return box.x + box.width / 2;
}

test("the day bar thumb stays under the pointer while the day is re-read mid-drag", async ({ page }) => {
  await page.goto("/dev/day-bar?refreshMs=700");
  const density = page.getByTestId("camera-timeline-density");
  await expect(density).toBeVisible();
  const control = density.locator('[data-slot="slider-control"]');
  const box = await control.boundingBox();
  if (!box) throw new Error("no slider control");
  const y = box.y + box.height / 2;
  const readsNow = async () => Number(await page.getByTestId("day-bar-reads").getAttribute("data-reads"));

  const start = await thumbCenterX(page);
  await page.mouse.move(start, y);
  await page.mouse.down();
  const offsets: number[] = [];
  const stepTo = async (x: number) => {
    await page.mouse.move(x, y);
    await page.evaluate(() => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    offsets.push(Math.abs((await thumbCenterX(page)) - x));
  };

  // Carry it to the middle of the day, then keep moving back and forth across it until three re-reads have landed mid-drag.
  const middle = box.x + box.width * 0.5;
  const readsAtGrab = await readsNow();
  for (let i = 1; i <= 10; i += 1) await stepTo(start + ((middle - start) * i) / 10);
  let direction = 1;
  let x = middle;
  while ((await readsNow()) < readsAtGrab + 3) {
    x += direction * 6;
    if (x > middle + 60 || x < middle - 60) direction = -direction;
    await stepTo(x);
  }
  await page.mouse.up();

  expect(offsets.length).toBeGreaterThan(20);
  expect(Math.max(...offsets), `offsets ${offsets.map((o) => Math.round(o * 10) / 10).join(",")}`).toBeLessThanOrEqual(MAX_OFFSET_PX);
});
