import { describe, expect, it } from "vitest";
import {
  VISIT_CUT_GAP_MS,
  VISIT_CUT_SEGMENT_MS,
  VISIT_GROUPING_TOLERANCE_MS,
  VISIT_MAX_SPAN_MS,
  groupSegmentsIntoVisits,
} from "@/domain/camera/visit-grouping";
import fixture from "@/domain/camera/__fixtures__/visit-grouping-fixture.json";
import cutFixture from "@/domain/camera/__fixtures__/visit-grouping-cut-fixture.json";

// Same convention as tests/domain/camera-timeline-density.test.ts: offsets
// from an arbitrary anchor, because only the relationships matter.
const T0 = 1_757_000_000_000;
const sec = (n: number) => n * 1_000;
const min = (n: number) => n * 60_000;

function segment(startOffsetSeconds: number, durationSeconds = 16) {
  const start = T0 + sec(startOffsetSeconds);
  return { start, end: start + sec(durationSeconds) };
}

// Every case in this block is also a case in
// deploy/camera-vlm/tests/test_narrate_visits.py. They are the shared
// specification of a rule that exists in two languages on two machines; a
// case added to one belongs in the other.
describe("groupSegmentsIntoVisits: the rule .11 narrates by and the browser renders by", () => {
  it("treats a single segment as one visit", () => {
    const visits = groupSegmentsIntoVisits([segment(0)]);
    expect(visits).toHaveLength(1);
    expect(visits[0]!.segments).toHaveLength(1);
  });

  it("keeps segments 40s apart in one visit", () => {
    // 44% of this camera's real gaps are under 30s and 59% under 60s
    // (measure-segment-gaps.py). Splitting these is exactly the behaviour
    // that produced ~1266 timeline rows for a single day.
    const visits = groupSegmentsIntoVisits([segment(0), segment(56)]);
    expect(visits).toHaveLength(1);
    expect(visits[0]!.segments).toHaveLength(2);
  });

  it("splits on a gap just over the tolerance", () => {
    const visits = groupSegmentsIntoVisits([segment(0), segment(VISIT_GROUPING_TOLERANCE_MS / 1000 + 17)]);
    expect(visits).toHaveLength(2);
  });

  it("does not split on a gap exactly at the tolerance", () => {
    // The boundary is inclusive on both sides of the mirror. An off-by-one
    // here does not throw -- it renders a different number of rows than the
    // machine that wrote the sentences assumed, and the sentence for the
    // visit that moved renders as "描述还没有生成".
    const visits = groupSegmentsIntoVisits([segment(0), segment(16 + VISIT_GROUPING_TOLERANCE_MS / 1000)]);
    expect(visits).toHaveLength(1);
  });

  it("splits a continuous run at the span cap", () => {
    // The bound a gap-only rule lacks: this camera records nearly
    // continuously while anything moves, so without a cap one "visit" ran
    // 219 segments across 373 minutes.
    const segments = Array.from({ length: 80 }, (_, index) => segment(index * 30));
    const visits = groupSegmentsIntoVisits(segments);
    expect(visits.length).toBeGreaterThan(1);
    for (const visit of visits) {
      expect(visit.end - visit.start).toBeLessThanOrEqual(VISIT_MAX_SPAN_MS);
    }
  });

  it("may produce back-to-back visits when the span cap fires, not only when a gap exists", () => {
    // A consequence the renderer has to handle: two visits can touch with no
    // quiet stretch between them, so "there is always a gap row between two
    // visits" is not a safe assumption to build the timeline on.
    const segments = Array.from({ length: 80 }, (_, index) => segment(index * 30));
    const visits = groupSegmentsIntoVisits(segments);
    const boundaryGaps = visits.slice(1).map((visit, index) => visit.start - visits[index]!.end);
    expect(boundaryGaps.some((gap) => gap <= VISIT_GROUPING_TOLERANCE_MS)).toBe(true);
  });

  // The one exception to the span cap: a segment cut by the recorder's 900s
  // limit continues the visit (2026-10-09). Mirrored case for case in
  // deploy/camera-vlm/tests/test_narrate_visits.py.
  it("chains recorder-cut files past the span cap", () => {
    // 2026-10-09 19:15-20:30: six 900s files, each starting ~1s after the last.
    const visits = groupSegmentsIntoVisits(Array.from({ length: 6 }, (_, index) => segment(index * 901, 900)));
    expect(visits).toHaveLength(1);
    expect(visits[0]!.end - visits[0]!.start).toBeGreaterThan(VISIT_MAX_SPAN_MS);
    expect(visits[0]!.segments).toHaveLength(6);
  });

  it("treats the cut threshold as inclusive, and chains nothing below it", () => {
    const atThreshold = VISIT_CUT_SEGMENT_MS / 1000;
    expect(groupSegmentsIntoVisits([0, 1, 2].map((i) => segment(i * atThreshold, atThreshold)))).toHaveLength(1);
    expect(groupSegmentsIntoVisits([0, 1, 2].map((i) => segment(i * (atThreshold - 1), atThreshold - 1))).length).toBeGreaterThan(1);
  });

  it("still splits a night of short clips at the cap", () => {
    const visits = groupSegmentsIntoVisits(Array.from({ length: Math.floor((5 * 3600) / 27) }, (_, index) => segment(index * 27)));
    expect(visits.length).toBeGreaterThan(10);
    for (const visit of visits) expect(visit.end - visit.start).toBeLessThanOrEqual(VISIT_MAX_SPAN_MS);
  });

  it("applies the cap rule to short clips followed by a cut file", () => {
    // 6 minutes of clips + a 900s file is 21 minutes, and the clips did not end in a cut.
    const clips = Array.from({ length: 12 }, (_, index) => segment(index * 30));
    expect(groupSegmentsIntoVisits([...clips, segment(360, 900)])).toHaveLength(2);
    expect(groupSegmentsIntoVisits([segment(0), segment(30, 900)])).toHaveLength(1);
  });

  it("lets only the segment right after a cut file join, then caps again", () => {
    const cuts = [0, 1, 2].map((index) => segment(index * 901, 900));
    const tail = [0, 40, 80].map((offset) => segment(3 * 901 + offset));
    expect(groupSegmentsIntoVisits([...cuts, ...tail]).map((visit) => visit.segments.length)).toEqual([4, 2]);
  });

  it("does not chain a cut file across a gap over the tolerance", () => {
    expect(groupSegmentsIntoVisits([segment(0, 900), segment(900 + VISIT_GROUPING_TOLERANCE_MS / 1000 + 17)])).toHaveLength(2);
  });

  it("treats the gap after a cut file as inclusive at ten seconds", () => {
    const gap = VISIT_CUT_GAP_MS / 1000;
    const first = [0, 1].map((index) => segment(index * 901, 900));
    const start = 901 + 900;
    expect(groupSegmentsIntoVisits([...first, segment(start + gap)])).toHaveLength(1);
    expect(groupSegmentsIntoVisits([...first, segment(start + gap + 1)])).toHaveLength(2);
  });

  it("keeps the cut tail when a short segment lies wholly inside a cut one", () => {
    expect(groupSegmentsIntoVisits([segment(0, 900), segment(60, 10), segment(901, 900)])).toHaveLength(1);
  });

  it("sorts unordered input instead of mangling it", () => {
    const visits = groupSegmentsIntoVisits([segment(120), segment(0), segment(56)]);
    expect(visits).toHaveLength(1);
    expect(visits[0]!.start).toBe(T0);
  });

  it("does not let a short segment inside a long one pull the visit's end backwards", () => {
    const visits = groupSegmentsIntoVisits([segment(0, 300), segment(60, 10)]);
    expect(visits).toHaveLength(1);
    expect(visits[0]!.end).toBe(T0 + sec(300));
  });

  it("returns nothing for no segments", () => {
    expect(groupSegmentsIntoVisits([])).toEqual([]);
  });

  it("does not mutate its input", () => {
    const segments = [segment(120), segment(0)];
    const snapshot = JSON.parse(JSON.stringify(segments));
    groupSegmentsIntoVisits(segments);
    expect(segments).toEqual(snapshot);
  });
});

// The half of WP-A that the hand-written cases above cannot do. Those assert
// that this implementation behaves as intended; this asserts that it agrees
// with the OTHER implementation on real input -- 634 segments from a real day,
// grouped by narrate_visits.py on `.11`, offsets only (see
// deploy/camera-vlm/tests/export-visit-fixture.py for how it is regenerated
// and why it carries no wall-clock times).
describe("groupSegmentsIntoVisits agrees with narrate_visits.py on a real day", () => {
  it("uses the same bounds as the Python side", () => {
    // If these ever drift, every assertion below would still pass by
    // reproducing the fixture's *inputs* through the wrong constants only by
    // coincidence -- so the constants are checked directly, first.
    expect(VISIT_GROUPING_TOLERANCE_MS).toBe(fixture.toleranceMs);
    expect(VISIT_MAX_SPAN_MS).toBe(fixture.maxSpanMs);
    expect(VISIT_CUT_SEGMENT_MS).toBe(fixture.cutSegmentMs);
    expect(VISIT_CUT_GAP_MS).toBe(fixture.cutGapMs);
  });

  it("reproduces every visit boundary Python produced, exactly", () => {
    const visits = groupSegmentsIntoVisits(fixture.segments);
    expect(visits).toHaveLength(fixture.visits.length);
    expect(
      visits.map((visit) => ({
        start: visit.start,
        end: visit.end,
        segmentCount: visit.segments.length,
      })),
    ).toEqual(
      fixture.visits.map((visit) => ({
        start: visit.start,
        end: visit.end,
        segmentCount: visit.segmentCount,
      })),
    );
  });

  it("accounts for every input segment exactly once", () => {
    // Cheap, but it is the property a subtle boundary bug breaks without
    // changing the visit COUNT -- a segment silently dropped at a split, or
    // counted into both sides.
    const visits = groupSegmentsIntoVisits(fixture.segments);
    const grouped = visits.flatMap((visit) => visit.segments);
    expect(grouped).toHaveLength(fixture.segments.length);
    expect(new Set(grouped.map((s) => s.start)).size).toBe(
      new Set(fixture.segments.map((s) => s.start)).size,
    );
  });
});

// A real day with the pattern the cut exception exists for: 2026-10-09 has a
// 7-file chain of 900s files (longer than the span cap) and a night of ~27s
// clips that must keep splitting. Regenerate with `--regroup`.
describe("groupSegmentsIntoVisits agrees with narrate_visits.py on a day with a recorder-cut chain", () => {
  it("reproduces every visit boundary Python produced, exactly", () => {
    expect(VISIT_CUT_SEGMENT_MS).toBe(cutFixture.cutSegmentMs);
    expect(VISIT_CUT_GAP_MS).toBe(cutFixture.cutGapMs);
    const visits = groupSegmentsIntoVisits(cutFixture.segments);
    expect(visits.map((visit) => ({ start: visit.start, end: visit.end, segmentCount: visit.segments.length }))).toEqual(
      cutFixture.visits.map((visit) => ({ start: visit.start, end: visit.end, segmentCount: visit.segmentCount })),
    );
  });

  it("contains exactly one visit over the cap, and it is the cut chain", () => {
    const visits = groupSegmentsIntoVisits(cutFixture.segments);
    const overCap = visits.filter((visit) => visit.end - visit.start > VISIT_MAX_SPAN_MS);
    expect(overCap).toHaveLength(1);
    expect(overCap[0]!.segments.filter((s) => s.end - s.start >= VISIT_CUT_SEGMENT_MS).length).toBeGreaterThanOrEqual(6);
    for (const visit of visits.filter((v) => !overCap.includes(v))) expect(visit.end - visit.start).toBeLessThanOrEqual(VISIT_MAX_SPAN_MS);
  });
});
