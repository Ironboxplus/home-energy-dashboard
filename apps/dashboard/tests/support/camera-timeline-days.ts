import { expect, type Locator, type Page } from "@playwright/test";

/**
 * A day is always open now (user, 2026-09-27: "没必要展示下拉按钮了，默认就
 * 展开"; it used to start collapsed). Kept so the specs that call it still
 * wait for the day before reaching into it.
 */
export async function expandTimelineDay(day: Locator): Promise<void> {
  await expect(day).toHaveCount(1);
}

/** The single day on screen (today, when nothing has been paged). */
export function newestTimelineDay(page: Page): Locator {
  return page.getByTestId("camera-timeline").locator('section[data-testid^="camera-day-2"]');
}

export async function expandNewestTimelineDay(page: Page): Promise<Locator> {
  const day = newestTimelineDay(page);
  await expandTimelineDay(day);
  return day;
}
