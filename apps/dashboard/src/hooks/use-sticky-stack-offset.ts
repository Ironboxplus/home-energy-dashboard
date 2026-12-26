"use client";

import * as React from "react";

/**
 * Extracted from energy-calendar.tsx (PLAN_CAM_PLAYBACK_UI.md §1.2: "提取为
 * 共用 hook，日历与回放页共用一份" -- PLAN_CAM_NEXT.md §1's "已有的层，一律
 * 复用，不许写第二份" applies to this hook itself once a second sticky-header
 * surface (the camera playback day header) needs the exact same offset math).
 *
 * How much vertical space is already occupied, at the top of the real
 * scrolling ancestor, by sticky content the caller does not own. Measures the
 * one sticky element ABOVE `rootRef`'s subtree inside the nearest
 * `[data-testid="domain-morph-shell"]` ancestor, so the caller's own sticky
 * header/dividers can stack BELOW it instead of sharing the same `top: 0` and
 * rendering invisibly behind it (PLAN_UI_FIX_3 §7's original bug, in the
 * calendar; PLAN_UI_FIX_3 §7 is also the citation for why the camera playback
 * page's own entry anchors must reuse this exact number for their
 * `scrollMarginTop`, not invent a second one -- see camera-timeline.tsx).
 *
 * Falls back to 0 (stick at the very top) wherever that shell is absent --
 * e.g. a caller mounted standalone in a test, or a page with no dialog shell
 * at all -- so standalone rendering is unaffected.
 */
export function useStickyStackOffset(rootRef: React.RefObject<HTMLElement | null>): number {
  const [offsetPx, setOffsetPx] = React.useState(0);
  React.useEffect(() => {
    const root = rootRef.current;
    const shell = root?.closest<HTMLElement>('[data-testid="domain-morph-shell"]') ?? null;
    if (!shell || typeof ResizeObserver === "undefined") return;
    let header: HTMLElement | null = null;
    for (const candidate of shell.querySelectorAll<HTMLElement>(".sticky")) {
      // Skip the caller's own sticky content (its weekday header, its month
      // dividers, or -- for the camera playback page -- its own day header)
      // -- this is looking for the dialog's own title row above the caller,
      // not something the caller rendered itself.
      if (root?.contains(candidate)) continue;
      header = candidate;
      break;
    }
    if (!header) { setOffsetPx(0); return; }
    // PLAN_UI_FIX_4 §2: this used to read getBoundingClientRect().height --
    // the title row's *visual*, post-transform box. That's wrong the moment
    // content mounts immediately during the card→dialog morph: mid-morph, the
    // title row's ancestor still carries the shared-layout `transform: scale
    // (...)`, so getBoundingClientRect() would momentarily report a
    // scaled-down height. offsetHeight never has this problem -- it is the
    // element's own untransformed CSS layout box (what a normal, non-transformed
    // sibling would occupy), and `transform` is purely a paint/compositing
    // effect that never touches layout, so offsetHeight is identical whether
    // or not an ancestor happens to be mid-transform at read time. The
    // ResizeObserver watches that same layout box too, so it will never
    // re-fire just because a transform finished -- meaning a value captured
    // mid-transform here would otherwise never self-correct. The only cost is
    // rounding to the nearest integer pixel (sub-pixel safe-area insets
    // collapse to e.g. 89px instead of 88.84px), which is well inside this
    // stack's own visual tolerance.
    const measure = () => setOffsetPx(header!.offsetHeight);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    return () => observer.disconnect();
  }, [rootRef]);
  return offsetPx;
}
