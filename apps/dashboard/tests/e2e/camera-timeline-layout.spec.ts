import { expect, test, type Locator, type Page } from "@playwright/test";
import { freezeClockAt, openCameraDetail, shownDay, stubApprovedDay, visitsToday } from "../support/camera-timeline-fixtures";
import { boxesIntersect, expectCleanLayout, expectNoPageOverflow } from "../support/layout-audit";

/**
 * The user's acceptance bar for this round (2026-09-26): "验收的时候要保证易用
 * 性，不能发生UI布局错位". Every state of the timeline, at a small phone, the
 * phone the complaint came from (412px), a tablet and a desktop -- checked for
 * horizontal overflow, text squeezed to a character per line, a focus card
 * that does not fit on one screen, and the floating day switch covering the
 * controls it floats over.
 *
 * Long described sentences on purpose: short fixture text hides exactly the
 * wrapping this exists to catch.
 */
test.use({ serviceWorkers: "block" });

const VIEWPORTS = [
  { width: 360, height: 780 },
  { width: 412, height: 915 },
  { width: 768, height: 1024 },
  { width: 1280, height: 800 },
] as const;

/** Scrolls the day's top to just under the dialog's title row -- where
 * someone reading it would have it, with nothing slid under the pinned title row. */
async function showDayUnderTitle(page: Page, day: Locator) {
  const titleBottom = await page.getByTestId("detail-title-row").evaluate((node) => node.getBoundingClientRect().bottom);
  await day.evaluate((node, top) => {
    let scroller: HTMLElement | null = node.parentElement;
    while (scroller && !["auto", "scroll"].includes(getComputedStyle(scroller).overflowY)) scroller = scroller.parentElement;
    const target = scroller ?? document.scrollingElement as HTMLElement;
    target.scrollTop += node.getBoundingClientRect().top - top - 8;
  }, titleBottom);
}

const LONG_SENTENCE = "一位穿深色外套的人从院门口走进来，在门廊前停了一会儿，把一个纸箱放在台阶上，又回头看了看街口，随后沿着来时的路离开了。";

for (const viewport of VIEWPORTS) {
  test.describe(`${viewport.width}×${viewport.height}`, () => {
    test.use({ viewport, hasTouch: viewport.width < 800, isMobile: false });

    test("open and playing: no overflow, nothing squeezed, the card fits, the day switch covers nothing", async ({ page }) => {
      await page.emulateMedia({ reducedMotion: "reduce" });
      const nowMs = await freezeClockAt(page, 21, 30);
      const visits = visitsToday(nowMs, { count: 6, spacingMinutes: 150, firstOffsetMinutes: 20 });
      await stubApprovedDay(page, nowMs, visits);
      await page.route(
        (url) => url.pathname === "/api/v1/camera/narrative/events",
        (route) => route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            events: visits.map((visit) => ({
              object_id: 2,
              event_start: new Date(visit.start).toISOString(),
              event_end: new Date(visit.end).toISOString(),
              summary: LONG_SENTENCE,
              confidence: 0.8,
              thumbnail_filename: null,
              model_version: "test-v1",
              generated_at: new Date(visit.end).toISOString(),
            })),
          }),
        }),
      );
      await page.route(
        (url) => url.pathname === "/api/v1/camera/narrative/daily",
        (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ narrative: { status: "reported", summary: "今天一共有六次来访，大多是送快递和邻居路过，晚上九点前后有人在门口停留了较长时间。" } }) }),
      );

      await openCameraDetail(page);
      const timeline = page.getByTestId("camera-timeline");
      const day = shownDay(page);
      await day.scrollIntoViewIfNeeded();

      // The ruler's clocks never run into each other ("18:0021:30" at 360px).
      const rulerLabels = day.locator('[data-testid="camera-timeline-density-tick"], [data-testid="camera-timeline-density-start"], [data-testid="camera-timeline-density-end"]');
      const labelCount = await rulerLabels.count();
      for (let first = 0; first < labelCount; first += 1) {
        for (let second = first + 1; second < labelCount; second += 1) {
          expect(await boxesIntersect(rulerLabels.nth(first), rulerLabels.nth(second)), `ruler labels ${first} and ${second} touch`).toBe(false);
        }
      }
      // Open (every day is, 2026-09-27).
      const focus = day.getByTestId("camera-visit-focus");
      await expect(focus).toBeVisible();
      await expectNoPageOverflow(page);
      await expectCleanLayout(timeline, "expanded");

      // The day header and the whole focus card fit on one screen below
      // the dialog's own title row.
      const titleRow = await page.getByTestId("detail-title-row").boundingBox();
      const header = await day.locator(":scope > div").first().boundingBox();
      const focusBox = await focus.boundingBox();
      if (!titleRow || !header || !focusBox) throw new Error("missing boxes");
      expect(titleRow.height + header.height + focusBox.height, "header + focus card taller than the screen").toBeLessThanOrEqual(viewport.height);

      // Read from its top, the floating day switch sits clear of ‹ ›.
      await showDayUnderTitle(page, day);
      await expect(page.getByTestId("camera-day-pager")).not.toHaveAttribute("data-floating", "");
      expect(await boxesIntersect(page.getByTestId("camera-day-pager"), focus.locator("nav"))).toBe(false);
      await page.screenshot({ path: `test-results/acceptance/camera-${viewport.width}-expanded.png` });

      // Mid-drag, the strip's card -- frame beside a long description -- stays
      // whole on screen at both ends of the strip, never off the top or a side.
      const thumb = day.locator('[data-slot="slider-thumb"]');
      const track = day.locator('[data-slot="slider-track"]');
      for (const fraction of [0.02, 0.98]) {
        const thumbBox = await thumb.boundingBox();
        const trackBox = await track.boundingBox();
        if (!thumbBox || !trackBox) throw new Error("strip has no box");
        const y = thumbBox.y + thumbBox.height / 2;
        await page.mouse.move(thumbBox.x + thumbBox.width / 2, y);
        await page.mouse.down();
        await page.mouse.move(trackBox.x + trackBox.width * fraction, y, { steps: 5 });
        const card = day.getByTestId("camera-timeline-density-preview");
        await expect(card.getByTestId("camera-timeline-density-preview-text")).toBeVisible();
        const cardBox = await card.boundingBox();
        if (!cardBox) throw new Error("no drag card");
        expect(cardBox.y, `drag card off the top at ${fraction}`).toBeGreaterThanOrEqual(0);
        expect(cardBox.x, `drag card off the left at ${fraction}`).toBeGreaterThanOrEqual(0);
        expect(cardBox.x + cardBox.width, `drag card off the right at ${fraction}`).toBeLessThanOrEqual(viewport.width);
        await page.screenshot({ path: `test-results/acceptance/camera-${viewport.width}-drag-${fraction}.png` });
        await page.mouse.up();
        // A release opens a player; close it so the next pass starts clean.
        await focus.getByTestId("camera-playback-close").click();
      }

      // Playing (the connection is refused here, so the player shows its
      // message -- the same box and controls row as when it plays).
      await focus.getByTestId("camera-visit-play").click();
      await expect(focus.getByTestId("camera-playback")).toBeVisible();
      await expectNoPageOverflow(page);
      await expectCleanLayout(timeline, "player open");
      const playerFocus = await focus.boundingBox();
      if (!playerFocus) throw new Error("no focus box");
      expect(titleRow.height + header.height + playerFocus.height, "header + player taller than the screen").toBeLessThanOrEqual(viewport.height);
      await showDayUnderTitle(page, day);
      expect(await boxesIntersect(page.getByTestId("camera-day-pager"), focus.locator("nav"))).toBe(false);
      expect(await boxesIntersect(page.getByTestId("camera-day-pager"), focus.getByTestId("camera-playback"))).toBe(false);
      await page.screenshot({ path: `test-results/acceptance/camera-${viewport.width}-player.png` });
    });
  });
}
