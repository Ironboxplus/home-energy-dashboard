import { expect, type Page } from "@playwright/test";
import { operaCatalogSchema, type OperaCatalogItem } from "../../src/contracts/opera";
import { applyApprovedCameraSession } from "./camera-approved-session";

// The one performance whose file is on this machine (.handfree-output/opera-real, same relative path as on `.11`):
// "穆桂英大破天门阵02", 2423 s. Every other catalogue entry is the real Jellyfin's and has no file here.
const FIXTURE_TITLE = "穆桂英大破天门阵02";
const FIXTURE_SECONDS = 2423;

export type OperaFixture = { readonly items: readonly OperaCatalogItem[]; readonly index: number; readonly item: OperaCatalogItem };

/** The real catalogue in 换台 order (the route's own order), and where the fixture sits in it. */
export async function readOpera(page: Page): Promise<OperaFixture> {
  await applyApprovedCameraSession(page);
  const response = await page.request.get("/api/v1/opera/catalog");
  expect(response.status(), "the real opera catalogue").toBe(200);
  const items = operaCatalogSchema.parse(await response.json()).categories.flatMap((category) => category.items);
  const index = items.findIndex((item) => item.title.includes(FIXTURE_TITLE) && Math.abs(item.durationSeconds - FIXTURE_SECONDS) < 3);
  if (index < 0) throw new Error(`the catalogue has no "${FIXTURE_TITLE}" of ${FIXTURE_SECONDS} s`);
  return { items, index, item: items[index]! };
}

/** Writes Jellyfin's watch position for `itemId` back to what it was before the test touched it. */
export async function restorePosition(page: Page, itemId: string, positionSeconds: number) {
  const response = await page.request.post("/api/v1/opera/progress", {
    data: { itemId, positionSeconds, event: "stop", paused: true },
  });
  expect(response.status(), "restoring the watch position").toBeLessThan(300);
}
