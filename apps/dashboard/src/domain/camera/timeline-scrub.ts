// PLAN_CAM_PLAYBACK_UI.md §3.5: dragging the day header's slider into a
// `quiet`/`unknown` stretch must select the first `recorded` entry AFTER the
// dragged instant, or -- when nothing recorded exists after it -- the last
// `recorded` entry BEFORE it. The one thing it must never do is leave the
// list selection unmoved: a reader who drags past the day's last visit and
// sees nothing happen would reasonably think the control is broken.
//
// This is deliberately about the LIST selection, not the slider thumb: the
// thumb stays wherever the pointer actually is (PLAN_CAM_PLAYBACK_UI.md §3.5's
// "密度条本身不吸附"). Snapping the thumb too would make it visibly jump away
// from the pointer, which is the "以为控件坏了" failure in the other
// direction.
//
// `unknown` is skipped exactly like `quiet` -- PLAN_CAM_PLAYBACK_UI.md §3.5
// is explicit that this asymmetry (the list may say less about `unknown` than
// the density strip does) only affects selection, never the density strip's
// own three-state rendering (ui-1b9aabc's rule, unchanged here).

import type { TimelineEntry } from "@/domain/camera/timeline-coverage";

type RecordedEntry = Extract<TimelineEntry, { kind: "recorded" }>;

/**
 * Picks which timeline entry a drag/tap at `instantMs` should scroll the list
 * to and highlight. Returns `null` only when the day has no `recorded` entry
 * at all -- there is nothing to select.
 */
export function snapToRecordedEntry(entries: readonly TimelineEntry[], instantMs: number): RecordedEntry | null {
  const recordedByStart = entries
    .filter((entry): entry is RecordedEntry => entry.kind === "recorded")
    .sort((a, b) => a.start - b.start);
  if (recordedByStart.length === 0) return null;

  // Half-open interval [start, end): an instant sitting exactly on a
  // recorded entry's END belongs to whatever comes next, matching how
  // buildTimelineCoverage's own entries partition the day (adjacent entries
  // share exactly one boundary instant, never overlap).
  const containing = recordedByStart.find((entry) => instantMs >= entry.start && instantMs < entry.end);
  if (containing) return containing;

  const nextAfter = recordedByStart.find((entry) => entry.start >= instantMs);
  if (nextAfter) return nextAfter;

  // Nothing recorded comes after `instantMs` -- fall back to the last
  // recorded entry the day has, rather than leaving the selection unmoved.
  return recordedByStart[recordedByStart.length - 1]!;
}

/**
 * Which visit's frame to show in the drag bubble while the viewer scrubs
 * (user item: "拖动条的时候应该也实时展示缩略图"). The same anchor
 * snapToRecordedEntry picks for the list, so the picture in the bubble is
 * always the row the list is scrolling to. Every recorded visit has a frame
 * since 2026-09-27 -- the described one, else Agent DVR's own frame of its
 * first segment (visit-thumbnail-fallback.ts; user: "没有描述可以，没缩略图不
 * 合理吧") -- so only a synthetic visit, which live-status announced before
 * any recording of it was indexed, has none to ask for.
 */
export function previewThumbnailEntry(entries: readonly TimelineEntry[], instantMs: number): RecordedEntry | null {
  const anchor = snapToRecordedEntry(entries, instantMs);
  return anchor && hasFrame(anchor) ? anchor : null;
}

/** Whether the day's connection can have a `thumb:` frame for this visit at all -- see previewThumbnailEntry. */
export function hasFrame(visit: RecordedEntry): boolean {
  return visit.synthetic !== true;
}
