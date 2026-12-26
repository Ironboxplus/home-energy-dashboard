import { expect, test } from "@playwright/test";

// PLAN_UI_FIX_4 §2 regression, caught in code review before it ever shipped:
// mounting detail content immediately (instead of waiting for contentReady —
// see dashboard-overview.tsx and energy-domain-morph.spec.ts) means
// energy-calendar.tsx's useStickyStackOffset hook now runs its first
// measurement while the dialog shell is still mid-transform, not after the
// card->dialog morph has settled.
//
// That hook measures the dialog's own sticky title row so the calendar's own
// sticky weekday header/month divider can stack *below* it instead of
// sharing the same top:0 and rendering invisibly behind it (PLAN_UI_FIX_3
// §7's original bug). It used to read `header.getBoundingClientRect().height`
// — the title row's post-transform *visual* height. Captured while an
// ancestor still carries the shared-layout scale transform, that reads a
// scaled-down value (the transform's own first applied frame can be as
// extreme as the card's original on-page size relative to the dialog, well
// below the ~0.68-0.93 range this round's own measurements caught even a
// hundred milliseconds in). Because that measurement runs inside a
// ResizeObserver callback watching the header's *layout* box, and a CSS
// `transform` never changes an element's layout box, the observer never
// re-fires once the transform finishes — so a wrong value captured here
// would never self-correct. The fix (see useStickyStackOffset) reads
// `header.offsetHeight` instead, which is immune to an ancestor's transform
// by construction.
//
// This test opens the dialog through the real card-click morph path (not
// direct navigation, which does not reproduce this — the bug is specifically
// about a measurement racing an in-flight transform that only exists on the
// morph-open path), scrolls until both the dialog's own sticky title row and
// the calendar's own sticky weekday header are stuck at once, and compares
// their real rendered geometry. This is deliberately a geometry comparison,
// not a visibility check: an element sitting behind a higher z-index sibling
// is still "visible" to Playwright's own visibility heuristics, so a
// toBeVisible()-style assertion would pass under both the buggy and the
// fixed implementation — the exact mistake already made once this round with
// the press-feedback test (see ui-production.spec.ts's poll-before-second-
// press comment). Geometry does not have that blind spot.
test("scrolling the grid detail dialog keeps the calendar's sticky weekday header fully below the dialog's own sticky title row", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: "打开国家用电详情" }).click();
  const gridDialog = page.getByRole("dialog", { name: "国家用电详情" });
  await expect(gridDialog).toBeVisible();

  const titleRow = gridDialog.locator('[data-testid="detail-title-row"]');
  const headerCell = gridDialog.locator('[data-testid="calendar-weekday-header-cell"]').first();
  await expect(headerCell).toBeVisible();

  // Scroll deep enough that both the dialog's own title row (sticky at
  // top:0 the moment any scroll happens at all) and the calendar's own
  // weekday header (sticky at top:stickyOffsetPx, only once the balance
  // line/monthly chart above it has scrolled out of flow) are stuck
  // simultaneously — the exact configuration the original PLAN_UI_FIX_3 §7
  // bug hid behind, and the one this round's regression revives.
  // Dialog.Popup's own parentElement is Dialog.Viewport, the real scrolling
  // ancestor — the same relationship multi-month-calendar.spec.ts's own
  // dialogViewportScrollTop helper already relies on.
  await gridDialog.evaluate((node) => { (node.parentElement as HTMLElement).scrollTop = 600; });
  const scrollTop = await gridDialog.evaluate((node) => (node.parentElement as HTMLElement).scrollTop);
  expect(scrollTop).toBeGreaterThan(0);

  const titleRect = await titleRow.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom, height: rect.height };
  });
  const headerRect = await headerCell.evaluate((node) => {
    const rect = node.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom };
  });

  // Justified threshold: offsetHeight only loses sub-pixel precision — the
  // title row's real height carries a fractional env(safe-area-inset-top)
  // component (measured ~88.84px, rounding to 89px), under 1px of error.
  // 2px comfortably covers that rounding without being anywhere near loose
  // enough to also pass under the bug: a value captured on the transform's
  // first applied frame (matching the card's much smaller on-page size)
  // would be wrong by tens of pixels, not one or two — this assertion fails
  // hard under the old getBoundingClientRect() implementation and passes
  // cleanly under the offsetHeight fix, confirmed by toggling between the
  // two during development.
  expect(headerRect.top).toBeGreaterThanOrEqual(titleRect.bottom - 2);
});
