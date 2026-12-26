import { describe, expect, it } from "vitest";
import {
  buildTimelineCoverage,
  type TimelineCoverageInput,
  type TimelineEntry,
} from "@/domain/camera/timeline-coverage";
import { VISIT_GROUPING_TOLERANCE_MS } from "@/domain/camera/visit-grouping";

// Same convention as tests/domain/camera-recording-timeline.test.ts: offsets
// from an arbitrary anchor, because only the relationships matter.
const T0 = 1_757_000_000_000;
const min = (n: number) => n * 60_000;
const NOW = T0 + min(600);

// Every sentence in this file is invented. Real narrative text describes the
// household and never enters the repository -- PLAN_CAMERA.md §5.2's privacy
// boundary applies to fixtures exactly as it applies to logs and commits.
const FAKE_SENTENCE = "测试用占位描述一";
const OTHER_FAKE_SENTENCE = "测试用占位描述二";

function coverage(overrides: Partial<TimelineCoverageInput> = {}): TimelineEntry[] {
  return buildTimelineCoverage({
    range: { start: T0, end: T0 + min(60) },
    nowMs: NOW,
    index: { available: true, segments: [], gaps: [{ start: T0, end: T0 + min(60) }], indexedFromMs: T0 - min(1_000) },
    events: [],
    pipelineFaultRanges: [],
    ...overrides,
  });
}

describe("buildTimelineCoverage: the third state never collapses into the second", () => {
  it("renders a failed index read as one unknown span, never as 'no recording'", () => {
    const entries = coverage({ index: { available: false } });
    expect(entries).toEqual([{ kind: "unknown", start: T0, end: T0 + min(60), reason: "index-unavailable" }]);
    expect(entries.some((entry) => entry.kind === "no-recording")).toBe(false);
  });

  it("marks everything older than the oldest indexed row as unknown, not as an empty stretch", () => {
    // Agent DVR's storage GC (PLAN_CAMERA.md §2.9) deletes old recordings, so
    // absence here means "deleted", which is not evidence about anybody.
    const entries = coverage({ index: { available: true, segments: [], gaps: [{ start: T0, end: T0 + min(60) }], indexedFromMs: T0 + min(20) } });
    expect(entries).toEqual([
      { kind: "no-recording", start: T0 + min(20), end: T0 + min(60) },
      { kind: "unknown", start: T0, end: T0 + min(20), reason: "outside-index-coverage" },
    ]);
  });

  it("treats an entirely empty index as unknown everywhere", () => {
    const entries = coverage({ index: { available: true, segments: [], gaps: [{ start: T0, end: T0 + min(60) }], indexedFromMs: null } });
    expect(entries).toEqual([{ kind: "unknown", start: T0, end: T0 + min(60), reason: "outside-index-coverage" }]);
  });

  it("downgrades an absence that overlaps a known pipeline fault, and only the overlapping part", () => {
    const entries = coverage({ pipelineFaultRanges: [{ start: T0 + min(10), end: T0 + min(30) }] });
    expect(entries).toEqual([
      { kind: "no-recording", start: T0 + min(30), end: T0 + min(60) },
      { kind: "unknown", start: T0 + min(10), end: T0 + min(30), reason: "pipeline-fault" },
      { kind: "no-recording", start: T0, end: T0 + min(10) },
    ]);
  });

  it("prefers 'outside coverage' over 'pipeline fault' where both apply", () => {
    // If the row is gone we cannot even tell whether the detector's state was
    // relevant, so the weaker claim wins.
    const entries = coverage({
      index: { available: true, segments: [], gaps: [{ start: T0, end: T0 + min(60) }], indexedFromMs: T0 + min(30) },
      pipelineFaultRanges: [{ start: T0, end: T0 + min(60) }],
    });
    expect(entries).toEqual([
      { kind: "unknown", start: T0 + min(30), end: T0 + min(60), reason: "pipeline-fault" },
      { kind: "unknown", start: T0, end: T0 + min(30), reason: "outside-index-coverage" },
    ]);
  });

  it("never reports the future as an empty stretch", () => {
    const entries = coverage({
      range: { start: NOW - min(30), end: NOW + min(120) },
      index: { available: true, segments: [], gaps: [{ start: NOW - min(30), end: NOW + min(120) }], indexedFromMs: T0 },
    });
    expect(entries).toEqual([{ kind: "no-recording", start: NOW - min(30), end: NOW }]);
  });

  it("returns nothing at all for a window entirely in the future", () => {
    expect(coverage({ range: { start: NOW + min(10), end: NOW + min(20) } })).toEqual([]);
  });
});

describe("buildTimelineCoverage: recordings and their sentences", () => {
  const segment = { start: T0 + min(20), end: T0 + min(20) + 30_000 };
  const indexWithSegment: TimelineCoverageInput["index"] = {
    available: true,
    segments: [segment],
    gaps: [{ start: T0, end: T0 + min(20) }, { start: T0 + min(21), end: T0 + min(60) }],
    indexedFromMs: T0 - min(1_000),
  };

  it("attaches an overlapping narrative sentence to its segment", () => {
    const entries = coverage({ index: indexWithSegment, events: [{ start: segment.start, end: segment.end, summary: FAKE_SENTENCE }] });
    expect(entries).toContainEqual({ kind: "recorded", start: segment.start, end: segment.end, segmentCount: 1, narration: "described", sentences: [FAKE_SENTENCE] });
  });

  it("distinguishes a model that declined to answer from one that has not run yet", () => {
    const declined = coverage({ index: indexWithSegment, events: [{ start: segment.start, end: segment.end, summary: null }] });
    expect(declined).toContainEqual({ kind: "recorded", start: segment.start, end: segment.end, segmentCount: 1, narration: "declined", sentences: [] });

    const pending = coverage({ index: indexWithSegment, events: [] });
    expect(pending).toContainEqual({ kind: "recorded", start: segment.start, end: segment.end, segmentCount: 1, narration: "pending", sentences: [] });
  });

  it("keeps a segment's true length instead of clipping it to the requested window", () => {
    const straddling = { start: T0 - min(1), end: T0 + min(1) };
    const entries = coverage({
      index: { available: true, segments: [straddling], gaps: [{ start: T0 + min(1), end: T0 + min(60) }], indexedFromMs: T0 - min(10) },
    });
    expect(entries).toContainEqual({ kind: "recorded", start: straddling.start, end: straddling.end, segmentCount: 1, narration: "pending", sentences: [] });
  });

  it("does not downgrade a real recording because the day was faulty", () => {
    const entries = coverage({ index: indexWithSegment, pipelineFaultRanges: [{ start: T0, end: T0 + min(60) }] });
    expect(entries).toContainEqual({ kind: "recorded", start: segment.start, end: segment.end, segmentCount: 1, narration: "pending", sentences: [] });
  });

  it("keeps a narrative whose recording the index no longer holds, and carves it out of the absence", () => {
    // The two stores have different lifetimes: fileDB.db3 rows are GC'd, the
    // dashboard's narrative rows are not. Dropping the orphan would discard
    // the only thing this feature exists to show.
    const orphan = { start: T0 + min(30), end: T0 + min(31) };
    const entries = coverage({ events: [{ ...orphan, summary: OTHER_FAKE_SENTENCE }] });
    expect(entries).toEqual([
      { kind: "no-recording", start: T0 + min(31), end: T0 + min(60) },
      { kind: "recorded", start: orphan.start, end: orphan.end, segmentCount: 1, narration: "described", sentences: [OTHER_FAKE_SENTENCE] },
      { kind: "no-recording", start: T0, end: T0 + min(30) },
    ]);
  });

  it("does not count one narrative twice when it matches a segment", () => {
    const entries = coverage({ index: indexWithSegment, events: [{ start: segment.start, end: segment.end, summary: FAKE_SENTENCE }] });
    expect(entries.filter((entry) => entry.kind === "recorded")).toHaveLength(1);
  });

  it("orders newest first", () => {
    const entries = coverage({ index: indexWithSegment });
    const starts = entries.map((entry) => entry.start);
    expect(starts).toEqual([...starts].sort((a, b) => b - a));
  });

  it("ignores events and segments that fall entirely outside the window", () => {
    const entries = coverage({
      index: { available: true, segments: [{ start: T0 - min(90), end: T0 - min(89) }], gaps: [{ start: T0, end: T0 + min(60) }], indexedFromMs: T0 - min(1_000) },
      events: [{ start: T0 - min(90), end: T0 - min(89), summary: FAKE_SENTENCE }],
    });
    expect(entries).toEqual([{ kind: "no-recording", start: T0, end: T0 + min(60) }]);
  });
});

// The rows a real day actually produced before this: 634 segments and the ~632
// stretches between them, ~1266 rows, almost all of them under a minute long
// and saying only that there was no description for them.
describe("buildTimelineCoverage: one row per visit, not per recording segment", () => {
  const first = { start: T0 + min(20), end: T0 + min(20) + 30_000 };
  const second = { start: T0 + min(21), end: T0 + min(21) + 30_000 };
  const twoSegments: TimelineCoverageInput["index"] = {
    available: true,
    segments: [first, second],
    gaps: [
      { start: T0, end: first.start },
      { start: first.end, end: second.start },
      { start: second.end, end: T0 + min(60) },
    ],
    indexedFromMs: T0 - min(1_000),
  };

  it("renders two segments 30s apart as ONE row spanning both", () => {
    const recorded = coverage({ index: twoSegments }).filter((entry) => entry.kind === "recorded");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ start: first.start, end: second.end, segmentCount: 2 });
  });

  it("does not report the quiet stretch inside a visit as its own 'no recording' row", () => {
    // This single assertion is the 1266-row problem: that 30-second stretch is
    // real, but a row for it tells a reader nothing they can act on, and there
    // were ~632 of them on one real day.
    const absences = coverage({ index: twoSegments }).filter((entry) => entry.kind !== "recorded");
    expect(absences.some((entry) => entry.start === first.end && entry.end === second.start)).toBe(false);
    expect(absences).toEqual([
      { kind: "no-recording", start: second.end, end: T0 + min(60) },
      { kind: "no-recording", start: T0, end: first.start },
    ]);
  });

  it("still reports a quiet stretch LONGER than the grouping tolerance", () => {
    // The bound on the narrowing above. A gap a person would notice keeps its
    // own row and its own reason -- PLAN_CAMERA.md §2.3's rule that an absence
    // must never silently read as "nothing happened" survives the grouping.
    const far = { start: first.end + VISIT_GROUPING_TOLERANCE_MS + min(1), end: first.end + VISIT_GROUPING_TOLERANCE_MS + min(2) };
    const entries = coverage({
      index: {
        available: true,
        segments: [first, far],
        gaps: [{ start: T0, end: first.start }, { start: first.end, end: far.start }, { start: far.end, end: T0 + min(60) }],
        indexedFromMs: T0 - min(1_000),
      },
    });
    expect(entries.filter((entry) => entry.kind === "recorded")).toHaveLength(2);
    expect(entries).toContainEqual({ kind: "no-recording", start: first.end, end: far.start });
  });

  it("attaches a visit-level sentence to the whole visit", () => {
    const entries = coverage({
      index: twoSegments,
      events: [{ start: first.start, end: second.end, summary: FAKE_SENTENCE }],
    });
    expect(entries).toContainEqual({
      kind: "recorded",
      start: first.start,
      end: second.end,
      segmentCount: 2,
      narration: "described",
      sentences: [FAKE_SENTENCE],
    });
  });

  it("shows the visit-level sentence, not a stack of the per-segment ones it superseded", () => {
    // The mixed state a re-narrated day is really in: `.11` writes one row per
    // visit, but the rows the OLD per-segment pipeline wrote for the same
    // stretch are still in the database (only the one sharing the visit's
    // start is overwritten, since that is the key). Those old rows were
    // measured repeating each other; stacking them back into one row would
    // rebuild the wall of near-identical text this change removes.
    const entries = coverage({
      index: twoSegments,
      events: [
        { start: first.start, end: second.end, summary: FAKE_SENTENCE },
        { start: second.start, end: second.end, summary: OTHER_FAKE_SENTENCE },
      ],
    });
    const recorded = entries.filter((entry) => entry.kind === "recorded");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ sentences: [FAKE_SENTENCE] });
  });

  it("reports 'declined' when the visit-level row is null, even if an older per-segment row has text", () => {
    // Not "pending": the model ran on this visit and returned null (§5.6), and
    // a reader told "描述还没有生成" would be waiting for something that is
    // never coming.
    const entries = coverage({
      index: twoSegments,
      events: [
        { start: first.start, end: second.end, summary: null },
        { start: second.start, end: second.end, summary: OTHER_FAKE_SENTENCE },
      ],
    });
    expect(entries.filter((entry) => entry.kind === "recorded")[0]).toMatchObject({ narration: "declined", sentences: [] });
  });

  it("groups orphan narratives by the same rule, so a GC'd day does not render finer than the day before it", () => {
    const orphanA = { start: T0 + min(30), end: T0 + min(31) };
    const orphanB = { start: T0 + min(32), end: T0 + min(33) };
    const entries = coverage({
      events: [
        { ...orphanA, summary: FAKE_SENTENCE },
        { ...orphanB, summary: OTHER_FAKE_SENTENCE },
      ],
    });
    const recorded = entries.filter((entry) => entry.kind === "recorded");
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ start: orphanA.start, end: orphanB.end, segmentCount: 2 });
  });
});

// PLAN_LIVE_NARRATION.md §3.4: the live narrator's own heartbeat overlaid onto
// what the recording index and the narrative-events read already produced.
describe("buildTimelineCoverage: live-status overlay", () => {
  const segment = { start: T0 + min(20), end: T0 + min(20) + 30_000 };
  const indexWithSegment: TimelineCoverageInput["index"] = {
    available: true,
    segments: [segment],
    gaps: [{ start: T0, end: T0 + min(20) }, { start: T0 + min(21), end: T0 + min(60) }],
    indexedFromMs: T0 - min(1_000),
  };

  it("regression: offline live-status changes nothing at all", () => {
    const withoutLiveStatus = coverage({ index: indexWithSegment });
    const offline = coverage({ index: indexWithSegment, liveStatus: { online: false, current: segment, queued: [segment] } });
    expect(offline).toEqual(withoutLiveStatus);
  });

  it("regression: live-status omitted entirely changes nothing (the default, every pre-existing test above)", () => {
    const withField = coverage({ index: indexWithSegment, liveStatus: null });
    const withoutField = coverage({ index: indexWithSegment });
    expect(withField).toEqual(withoutField);
  });

  it("a pending visit the live narrator is describing right now becomes 'describing'", () => {
    const entries = coverage({ index: indexWithSegment, liveStatus: { online: true, current: segment, queued: [] } });
    expect(entries).toContainEqual({ kind: "recorded", start: segment.start, end: segment.end, segmentCount: 1, narration: "describing", sentences: [] });
  });

  it("a pending visit sitting in the live narrator's queue stays 'pending' but gains queued: true", () => {
    const entries = coverage({ index: indexWithSegment, liveStatus: { online: true, current: null, queued: [segment] } });
    expect(entries).toContainEqual({ kind: "recorded", start: segment.start, end: segment.end, segmentCount: 1, narration: "pending", sentences: [], queued: true });
  });

  it("never re-opens a described visit into 'describing', even if live-status still names its time range", () => {
    const entries = coverage({
      index: indexWithSegment,
      events: [{ start: segment.start, end: segment.end, summary: FAKE_SENTENCE }],
      liveStatus: { online: true, current: segment, queued: [] },
    });
    expect(entries).toContainEqual({ kind: "recorded", start: segment.start, end: segment.end, segmentCount: 1, narration: "described", sentences: [FAKE_SENTENCE] });
  });

  it("never re-opens a declined visit into 'describing' or 'queued', either", () => {
    const entries = coverage({
      index: indexWithSegment,
      events: [{ start: segment.start, end: segment.end, summary: null }],
      liveStatus: { online: true, current: segment, queued: [segment] },
    });
    expect(entries).toContainEqual({ kind: "recorded", start: segment.start, end: segment.end, segmentCount: 1, narration: "declined", sentences: [] });
  });

  it("a visit live-status knows about that the recording index has not caught up to yet renders as a synthetic entry", () => {
    const notYetIndexed = { start: T0 + min(45), end: T0 + min(46) };
    const entries = coverage({ index: indexWithSegment, liveStatus: { online: true, current: notYetIndexed, queued: [] } });
    expect(entries).toContainEqual({
      kind: "recorded",
      start: notYetIndexed.start,
      end: notYetIndexed.end,
      segmentCount: 0,
      narration: "describing",
      sentences: [],
      synthetic: true,
    });
  });

  it("a queued-only synthetic visit is 'pending' with queued: true, not 'describing'", () => {
    const notYetIndexed = { start: T0 + min(45), end: T0 + min(46) };
    const entries = coverage({ index: indexWithSegment, liveStatus: { online: true, current: null, queued: [notYetIndexed] } });
    expect(entries).toContainEqual({
      kind: "recorded",
      start: notYetIndexed.start,
      end: notYetIndexed.end,
      segmentCount: 0,
      narration: "pending",
      sentences: [],
      queued: true,
      synthetic: true,
    });
  });

  it("the synthetic visit is superseded once a real recorded entry with the same span arrives -- never both at once", () => {
    // Same span as `segment`, which `indexWithSegment` already covers: the
    // real recorded entry from the index must win, with no duplicate row.
    const entries = coverage({ index: indexWithSegment, liveStatus: { online: true, current: segment, queued: [] } });
    const matching = entries.filter((entry) => entry.kind === "recorded" && entry.start === segment.start);
    expect(matching).toHaveLength(1);
    expect(matching[0]).not.toMatchObject({ synthetic: true });
  });

  it("a live-status visit entirely outside the requested range produces no synthetic row", () => {
    const farAway = { start: T0 + min(1000), end: T0 + min(1001) };
    const entries = coverage({ index: indexWithSegment, liveStatus: { online: true, current: farAway, queued: [] } });
    expect(entries.some((entry) => entry.kind === "recorded" && entry.start === farAway.start)).toBe(false);
  });
});
