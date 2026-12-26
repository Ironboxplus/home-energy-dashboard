import { expect, test } from "@playwright/test";

// Regression guard for the day-cell reveal under prefers-reduced-motion.
//
// The pre-existing reduced-motion case in multi-month-calendar.spec.ts only
// asserts that a day cell is clickable, and an element at opacity 0 is still
// both visible and clickable to Playwright — so it passed for the whole time
// the stagger was ignoring the preference. This asserts the thing that was
// actually wrong.
test("prefers-reduced-motion: day cells carry no reveal delay and are painted immediately", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  // The monthly bar chart (PLAN_UI_FIX_2.MD §2) is the first real content
  // this view mounts, replacing the old per-month "本月用电统计" block this
  // wait used to target.
  await expect(gridDialog.getByRole("region", { name: "月度用电" })).toBeVisible();

  const cells = gridDialog.locator("button.cell-reveal");
  expect(await cells.count()).toBeGreaterThanOrEqual(28);

  // Every cell's staggered delay must collapse to zero. staggerDelay() returns
  // 0 under reduced motion, so --cell-delay must be 0ms at every index — the
  // later cells are the ones that used to inherit a delay of up to 480ms.
  const delays = await cells.evaluateAll((nodes) =>
    nodes.map((node) => getComputedStyle(node).getPropertyValue("--cell-delay").trim()),
  );
  expect([...new Set(delays)]).toEqual(["0ms"]);

  // And nothing is left held invisible by `animation-fill-mode: both`.
  const opacities = await cells.evaluateAll((nodes) => nodes.map((node) => getComputedStyle(node).opacity));
  expect(opacities.every((opacity) => Number(opacity) === 1)).toBe(true);
});

// Documents *why* the delay has to be zeroed in JS rather than left to CSS:
// the global prefers-reduced-motion override in styles/tokens.css neutralises
// animation-duration but deliberately does not touch animation-delay, so a
// non-zero --cell-delay would still hold a cell at its `from` keyframe.
test("the reduced-motion CSS override does not neutralise animation-delay", async ({ page }) => {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog.getByRole("region", { name: "月度用电" })).toBeVisible();

  const probed = await gridDialog.locator("button.cell-reveal").first().evaluate((node) => {
    (node as HTMLElement).style.setProperty("--cell-delay", "480ms");
    const computed = getComputedStyle(node);
    return { delay: computed.animationDelay, duration: computed.animationDuration };
  });
  expect(probed.delay).toBe("0.48s");
  expect(Number.parseFloat(probed.duration)).toBeLessThan(0.001);
});
