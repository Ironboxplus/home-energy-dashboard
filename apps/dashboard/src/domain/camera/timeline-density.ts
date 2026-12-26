// PLAN_REF.MD §6.2: "时间线上要标注「这段有没有事件」... 必须能区分三态：
// 有事件 / 没有事件 / 读不到（无法确认）". domain/camera/timeline-coverage.ts
// already computed exactly that three-state partition (`recorded` /
// `no-recording` / `unknown`) for the row-list view; this module does not
// recompute it -- it only re-projects the SAME `TimelineEntry[]` into
// fractional widths a density strip can paint, so the two views can never
// disagree about which stretch is which state.
//
// Deliberately not merging adjacent same-state entries into one wider block:
// a real day's "recorded" entries are themselves the density signal (many
// thin blocks close together reads as "busy", a few reads as "quiet"), and
// collapsing them into fewer, wider blocks would throw that texture away --
// exactly the "一串图标堆叠" this feature was asked NOT to look like, just
// approached from the other direction (one fixed-size icon per event is too
// coarse; one block per event, sized by its real duration, is the requested
// "密度信息").

import type { TimelineEntry } from "@/domain/camera/timeline-coverage";

/**
 * The three states a density block may be in, named for what the elderly
 * viewer is told (§0: "哪段时间有动静", never a tag enum or a confidence
 * number) rather than for the index mechanics behind them:
 *
 *   event   <- TimelineEntry.kind "recorded": Agent DVR kept a segment here.
 *   quiet   <- "no-recording": the index covers this stretch and holds nothing.
 *   unknown <- "unknown" (any of its three reasons): we cannot answer for
 *              this stretch at all. Never rendered the same as `quiet` --
 *              that collapse is the one PLAN_REF.MD §6.2 calls out by name
 *              ("不要退化成两态").
 */
export type TimelineDensityState = "event" | "quiet" | "unknown";

export interface TimelineDensityBlock {
  readonly state: TimelineDensityState;
  /** Unix ms, the entry's own true span -- never clipped to the strip's
   * rendered box, matching buildTimelineCoverage's own "report the real
   * length" rule. */
  readonly start: number;
  readonly end: number;
  /** Position and width as a fraction of the full strip, in [0, 1], derived
   * from every block's combined extent (see timelineDensityExtent) so the
   * caller never has to recompute the same range a second time. */
  readonly startFraction: number;
  readonly widthFraction: number;
  /**
   * PLAN_LIVE_NARRATION.md §3.5: "describing" pulses this block on the strip.
   * Undefined for every block that is not currently being described by the
   * live narrator -- including every block when live-status is offline or
   * absent, which is what keeps buildTimelineDensity's own output identical
   * to before this field existed (undefined compares equal to absent under
   * this project's own toEqual-based fixtures).
   */
  readonly liveState?: "describing";
}

function densityState(kind: TimelineEntry["kind"]): TimelineDensityState {
  if (kind === "recorded") return "event";
  if (kind === "no-recording") return "quiet";
  return "unknown";
}

function densityLiveState(entry: TimelineEntry): "describing" | undefined {
  return entry.kind === "recorded" && entry.narration === "describing" ? "describing" : undefined;
}

/**
 * Turns one day's (or any window's) `TimelineEntry[]` into density blocks,
 * sorted earliest-first for left-to-right rendering -- buildTimelineCoverage
 * itself returns newest-first (§5.1's "按时间倒序"), which is the right order
 * for a scrolling list and the wrong one for a left-to-right strip.
 *
 * Returns `[]` for an empty input rather than a single synthetic block: an
 * empty `entries` array means the caller has nothing to show yet (the day
 * has not loaded), and §7.5's "图表无真实样本完全不占位" applies here exactly
 * as it does to a chart -- no placeholder shape stands in for real data.
 */
export function buildTimelineDensity(entries: readonly TimelineEntry[]): TimelineDensityBlock[] {
  if (entries.length === 0) return [];
  const rangeStart = Math.min(...entries.map((entry) => entry.start));
  const rangeEnd = Math.max(...entries.map((entry) => entry.end));
  const span = rangeEnd - rangeStart;
  if (span <= 0) return [];
  return [...entries]
    .sort((a, b) => a.start - b.start)
    .map((entry) => ({
      state: densityState(entry.kind),
      start: entry.start,
      end: entry.end,
      startFraction: (entry.start - rangeStart) / span,
      widthFraction: (entry.end - entry.start) / span,
      liveState: densityLiveState(entry),
    }));
}

/**
 * The combined [start, end] every block's fraction was computed against.
 * Recomputed from the blocks themselves (not threaded through separately
 * from buildTimelineDensity's own inputs) so there is exactly one definition
 * of "the strip's range" for a caller that also needs it in absolute ms --
 * e.g. to set a drag control's `min`/`max` to the same bounds the blocks were
 * laid out against, which is what makes a tap/drag position translate back
 * into the same instant the colour under it represents.
 */
export function timelineDensityExtent(blocks: readonly TimelineDensityBlock[]): { readonly start: number; readonly end: number } | null {
  if (blocks.length === 0) return null;
  return {
    start: Math.min(...blocks.map((block) => block.start)),
    end: Math.max(...blocks.map((block) => block.end)),
  };
}

/**
 * Which state the strip draws under `instantMs` -- what the drag bubble names
 * next to its clock, so the colour under the thumb explains itself where the
 * finger already is instead of in a legend the reader has to look away to
 * (the user's "UI 自己去用图形去形象的告诉用户" rule). Blocks are half-open
 * [start, end), the same partition buildTimelineCoverage produces; the
 * strip's own final instant belongs to the last block.
 */
export function densityStateAt(blocks: readonly TimelineDensityBlock[], instantMs: number): TimelineDensityState | null {
  const containing = blocks.find((block) => instantMs >= block.start && instantMs < block.end);
  if (containing) return containing.state;
  const last = blocks[blocks.length - 1];
  return last && instantMs === last.end ? last.state : null;
}

const TICK_STEPS_HOURS = [1, 2, 3, 4, 6, 12] as const;

/**
 * Whole local hours to draw as ruler marks along the strip -- a scale is what
 * makes a coloured bar read as "a stretch of time you can move along" rather
 * than a static chart. Picks the smallest hour step that keeps the count at or
 * under `maxTicks`, and never returns the strip's own two ends (those are
 * labelled separately with exact clocks).
 */
export function timelineTicks(extent: { readonly start: number; readonly end: number }, maxTicks = 6): { readonly instant: number; readonly fraction: number; readonly hour: number }[] {
  const span = extent.end - extent.start;
  if (span <= 0) return [];
  const firstHour = new Date(extent.start);
  firstHour.setMinutes(0, 0, 0);
  if (firstHour.getTime() <= extent.start) firstHour.setHours(firstHour.getHours() + 1);
  for (const step of TICK_STEPS_HOURS) {
    const ticks: { instant: number; fraction: number; hour: number }[] = [];
    const cursor = new Date(firstHour);
    while (cursor.getTime() < extent.end) {
      if (cursor.getHours() % step === 0) ticks.push({ instant: cursor.getTime(), fraction: (cursor.getTime() - extent.start) / span, hour: cursor.getHours() });
      cursor.setHours(cursor.getHours() + 1);
    }
    if (ticks.length <= maxTicks) return ticks;
  }
  return [];
}
