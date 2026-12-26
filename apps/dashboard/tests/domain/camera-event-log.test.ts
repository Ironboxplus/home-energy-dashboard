import { describe, expect, it } from "vitest";
import { buildCameraEventLog, type RawSegmentTag } from "@/domain/camera/camera-event-log";
import type { TimelineEntry } from "@/domain/camera/timeline-coverage";

// Same convention as tests/domain/camera-timeline-coverage.test.ts: offsets
// from an arbitrary anchor, because only the relationships matter.
const T0 = 1_757_000_000_000;
const min = (n: number) => n * 60_000;

function recorded(overrides: Partial<Extract<TimelineEntry, { kind: "recorded" }>> = {}): TimelineEntry {
  return { kind: "recorded", start: T0, end: T0 + 20_000, segmentCount: 1, narration: "pending", sentences: [], ...overrides };
}

describe("buildCameraEventLog", () => {
  it("reports Agent DVR's own tag for each segment, verbatim", () => {
    const segments: RawSegmentTag[] = [{ start: T0, end: T0 + 20_000, containsAlert: true, containsAiAlert: false }];
    expect(buildCameraEventLog([recorded()], segments)).toEqual([
      { start: T0, end: T0 + 20_000, durationSeconds: 20, containsAlert: true, containsAiAlert: false },
    ]);
  });

  it("stays per-segment even though the timeline above it groups those segments into one visit", () => {
    // The reason this section exists. A visit row covering both segments would
    // report one 5-minute row with no tags at all, hiding the two real tagged
    // clips that fileDB.db3 is holding.
    const segments: RawSegmentTag[] = [
      { start: T0, end: T0 + 20_000, containsAlert: true, containsAiAlert: false },
      { start: T0 + min(1), end: T0 + min(1) + 20_000, containsAlert: false, containsAiAlert: true },
    ];
    const visit = recorded({ start: T0, end: T0 + min(1) + 20_000, segmentCount: 2 });
    const rows = buildCameraEventLog([visit], segments);
    expect(rows).toHaveLength(2);
    expect(rows.map((row) => row.containsAlert)).toEqual([false, true]);
    expect(rows.every((row) => row.durationSeconds === 20)).toBe(true);
  });

  it("never defaults a missing tag to false -- an orphan entry with no surviving segment reads as null, not 'no alert'", () => {
    // Mirrors timeline-coverage.ts's own orphan-event case: a narrative row
    // survives Agent DVR's storage GC, the segment it was generated from does
    // not. There is genuinely no tag to report here.
    const orphan = recorded({ start: T0, end: T0 + 5_000 });
    expect(buildCameraEventLog([orphan], [])).toEqual([
      { start: T0, end: T0 + 5_000, durationSeconds: 5, containsAlert: null, containsAiAlert: null },
    ]);
  });

  it("does not list an orphan twice when the same stretch also has a segment", () => {
    const segments: RawSegmentTag[] = [{ start: T0, end: T0 + 20_000, containsAlert: true, containsAiAlert: true }];
    expect(buildCameraEventLog([recorded()], segments)).toHaveLength(1);
  });

  it("excludes no-recording and unknown entries -- this is a log of what was actually recorded", () => {
    const entries: TimelineEntry[] = [
      { kind: "no-recording", start: T0, end: T0 + min(1) },
      { kind: "unknown", start: T0 + min(1), end: T0 + min(2), reason: "pipeline-fault" },
    ];
    expect(buildCameraEventLog(entries, [])).toEqual([]);
  });

  it("rounds a truncated-second duration rather than floor/ceiling silently", () => {
    const segments: RawSegmentTag[] = [{ start: T0, end: T0 + 14_600, containsAlert: false, containsAiAlert: false }];
    expect(buildCameraEventLog([], segments)[0]!.durationSeconds).toBe(15);
  });

  it("orders newest first, including orphans mixed in among real segments", () => {
    const segments: RawSegmentTag[] = [{ start: T0 + min(5), end: T0 + min(5) + 10_000, containsAlert: false, containsAiAlert: false }];
    const newerOrphan = recorded({ start: T0 + min(10), end: T0 + min(10) + 10_000 });
    const olderOrphan = recorded({ start: T0, end: T0 + 10_000 });
    const rows = buildCameraEventLog([olderOrphan, newerOrphan], segments);
    expect(rows.map((row) => row.start)).toEqual([newerOrphan.start, segments[0]!.start, olderOrphan.start]);
  });
});
