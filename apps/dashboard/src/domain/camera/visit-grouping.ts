/**
 * Groups recording segments into VISITS -- the unit a person actually thinks
 * in ("有人来过一次"), as opposed to the unit Agent DVR happens to write to
 * disk (a ~16s file, p50 over a real 7-day window).
 *
 * This is the TypeScript half of a rule that exists twice on purpose. The
 * Python half is `deploy/camera-vlm/narrate_visits.py`'s `group_into_visits`,
 * and the duplication is forced by where the two run: `.11` decides what to
 * narrate, the browser decides what to render, and they are different
 * machines with no shared runtime. The same forced split already exists for
 * `daily-narrative-status.ts` / `lib/daily-decision.ps1`.
 *
 * They may never disagree. A sentence is stored against a visit's
 * `event_start`; if this file drew the boundary one segment earlier, the
 * lookup misses and the row renders as "描述还没有生成" even though the
 * sentence exists. `visit-grouping.test.ts` feeds the same real timestamps to
 * both implementations for exactly that reason.
 *
 * Timestamps are Unix milliseconds, consistent with recording-timeline.ts.
 */

/**
 * Both bounds were measured against this camera's real 7-day history by
 * `deploy/camera-vlm/measure-segment-gaps.py`, not chosen for roundness.
 *
 * The gap bound alone is not enough, and that is the whole reason there are
 * two. This camera records near-continuously while anything is moving: at a
 * 10-minute gap threshold the resulting "visits" had a p90 span of 101
 * minutes and a worst case of 373 minutes across 219 segments. No single
 * sentence describes 6 hours, and no four sampled frames represent it.
 *
 * 5 minutes joins the gaps that are obviously one visit (59% of this
 * camera's real gaps are under 60s, 89% under 5 minutes); the 20-minute span
 * cap then cuts the runs that the gap rule alone would let grow without
 * limit.
 */
export const VISIT_GROUPING_TOLERANCE_MS = 5 * 60_000;
export const VISIT_MAX_SPAN_MS = 20 * 60_000;

/**
 * The one exception to the span cap (user, 2026-10-09: "把首尾相接的录像算成
 * 同一次来访"). Agent DVR cuts continuous motion into files of
 * `maxrecordtime="900"` seconds; a segment that ran to that limit ended
 * because of the cut, not because motion stopped, so whatever follows it
 * within the gap tolerance continues the visit however long it already is.
 * Short clips stay capped: this camera's nights are ~5,000 short clips ~27s
 * apart and must keep splitting at 20 minutes.
 *
 * Measured read-only on `.11` (fileDB.db3, 9,318 files over 8 days,
 * 2026-10-10): every file is under 9 minutes except six at 900-901s (the
 * 2026-10-09 19:15-20:45 run), and the gap after each was 0-2s. 890s leaves
 * 10s for the recorder's duration rounding without admitting anything that
 * was not cut. The gap after those twelve files (whole index, 2026-09-14 to
 * 10-10) was at most 1s; 10s is what the exemption tolerates, and a segment
 * that starts later than that after a cut file is judged by the normal rules.
 * Same constants as narrate_visits.py's VISIT_CUT_SEGMENT_MS / VISIT_CUT_GAP_MS.
 */
export const VISIT_CUT_SEGMENT_MS = 890_000;
export const VISIT_CUT_GAP_MS = 10_000;

export interface VisitSegment {
  readonly start: number;
  readonly end: number;
}

export interface Visit<TSegment extends VisitSegment> {
  readonly start: number;
  readonly end: number;
  readonly segments: readonly TSegment[];
}

/**
 * One ordered pass, the same shape as `mergeRecordingIntervals` in
 * recording-timeline.ts -- but this is NOT that function with different
 * constants, and the two must not be merged. `mergeRecordingIntervals`
 * answers "was the camera recording here", so it joins only intervals that
 * actually touch; a visit deliberately spans quiet stretches of up to
 * VISIT_GROUPING_TOLERANCE_MS, where nothing was recorded at all. Feeding
 * gap-spanning intervals into the gap computation would erase real
 * not-recording stretches from the timeline, which is the one thing
 * PLAN_CAMERA.md §2.3 says must never be silent.
 */
export function groupSegmentsIntoVisits<TSegment extends VisitSegment>(
  segments: readonly TSegment[],
): Visit<TSegment>[] {
  const sorted = [...segments].sort((a, b) => a.start - b.start);
  const visits: { start: number; end: number; tailCut: boolean; segments: TSegment[] }[] = [];
  for (const segment of sorted) {
    const current = visits[visits.length - 1];
    // `<=` on both bounds, matching narrate_visits.py exactly. An off-by-one
    // here does not throw -- it silently renders a different number of rows
    // than the machine that wrote the sentences assumed.
    const fits =
      current !== undefined &&
      segment.start - current.end <= VISIT_GROUPING_TOLERANCE_MS &&
      (Math.max(current.end, segment.end) - current.start <= VISIT_MAX_SPAN_MS ||
        (current.tailCut && segment.start - current.end <= VISIT_CUT_GAP_MS));
    if (fits) {
      current.segments.push(segment);
      if (segment.end >= current.end) current.tailCut = segment.end - segment.start >= VISIT_CUT_SEGMENT_MS;
      // max(), not assignment: a long segment followed by a short one wholly
      // inside it must not pull the visit's end backwards.
      current.end = Math.max(current.end, segment.end);
    } else {
      visits.push({ start: segment.start, end: segment.end, tailCut: segment.end - segment.start >= VISIT_CUT_SEGMENT_MS, segments: [segment] });
    }
  }
  return visits;
}
