/**
 * Interval arithmetic over camera recording segments. This is deliberately
 * separate from the Agent DVR repository (which produces the raw intervals
 * from `fileDB.db3` rows): everything here is pure, so the merge/gap logic
 * that decides "was anything actually recorded here" can be tested against
 * hand-built interval lists without touching SQLite or the network.
 *
 * The merge algorithm follows references/frigate/frigate/api/record.py's
 * `no_recordings` endpoint (§267-329): sort by start, then a single ordered
 * pass where each interval either extends the last merged one (when it
 * starts at or before the last one's end) or opens a new one. Gaps are the
 * complement of the merged intervals within the requested range.
 *
 * Timestamps are plain Unix milliseconds (numbers), not .NET ticks -- the
 * repository layer converts before calling into here, per
 * domain/camera/dotnet-ticks.ts.
 */
export interface RecordingInterval {
  readonly start: number;
  readonly end: number;
}

export interface TimeRange {
  readonly start: number;
  readonly end: number;
}

/**
 * Agent DVR's `AgentFile.DurationSeconds` is an INTEGER truncation of the
 * real segment length (PLAN_CAMERA.md §2.3: "3.7s stores as 3"), so a
 * segment's true coverage always runs slightly longer than the stored
 * value implies. Both the repository (range-query widening, so a segment
 * starting just before a query window isn't missed) and the service
 * (gap-computation widening, so the rounding error at a segment boundary
 * never shows up as a phantom sub-2-second "gap") need the exact same
 * number -- defined once here so they can't drift apart.
 */
export const AGENT_DVR_DURATION_ROUNDING_MARGIN_MS = 2_000;

/**
 * Merges overlapping AND touching intervals in one ordered pass. "Touching"
 * (one interval's end equals the next one's start) is intentional, not just
 * tolerated: that is the ordinary boundary between two back-to-back
 * recording segments, not a gap. `computeRecordingGaps` relies on this to
 * avoid reporting phantom zero-width gaps at every segment boundary.
 */
export function mergeRecordingIntervals(intervals: readonly RecordingInterval[]): RecordingInterval[] {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const merged: RecordingInterval[] = [];
  for (const interval of sorted) {
    const last = merged[merged.length - 1];
    if (last && interval.start <= last.end) {
      if (interval.end > last.end) merged[merged.length - 1] = { start: last.start, end: interval.end };
      // else: interval is wholly contained in `last` -- nothing to extend.
    } else {
      merged.push({ ...interval });
    }
  }
  return merged;
}

/** Actual recorded time divided by the elapsed part of this day. Visit spans
 * include gaps; only the original segments belong in the numerator. */
export function recordingCoverageRatio(intervals: readonly RecordingInterval[], range: TimeRange, nowMs: number): number {
  const end = Math.min(range.end, nowMs);
  const elapsed = end - range.start;
  if (elapsed <= 0) return 0;
  const clipped = intervals.map((interval) => ({ start: Math.max(range.start, interval.start), end: Math.min(end, interval.end) }))
    .filter((interval) => interval.end > interval.start);
  const recorded = mergeRecordingIntervals(clipped).reduce((sum, interval) => sum + interval.end - interval.start, 0);
  return Math.min(1, recorded / elapsed);
}

/**
 * Returns the time ranges within `range` that are NOT covered by any
 * recording interval -- i.e. stretches with no recording at all. This is
 * the single most safety-critical computation in the whole camera work
 * package (PLAN_CAMERA.md §2.3): without it, a blank stretch on the
 * timeline is indistinguishable from "nothing happened", which is exactly
 * the failure mode that must never be silent.
 */
export function computeRecordingGaps(intervals: readonly RecordingInterval[], range: TimeRange): RecordingInterval[] {
  if (range.end < range.start) {
    throw new Error(`Invalid time range: end (${range.end}) is before start (${range.start})`);
  }
  const merged = mergeRecordingIntervals(intervals);
  const gaps: RecordingInterval[] = [];
  let cursor = range.start;
  for (const interval of merged) {
    const clippedStart = Math.max(interval.start, range.start);
    const clippedEnd = Math.min(interval.end, range.end);
    if (clippedEnd <= clippedStart) continue; // interval doesn't actually overlap the range
    if (clippedStart > cursor) gaps.push({ start: cursor, end: clippedStart });
    cursor = Math.max(cursor, clippedEnd);
  }
  if (cursor < range.end) gaps.push({ start: cursor, end: range.end });
  return gaps;
}
