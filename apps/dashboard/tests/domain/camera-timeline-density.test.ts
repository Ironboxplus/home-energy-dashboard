import { describe, expect, it } from "vitest";
import { buildTimelineDensity, densityStateAt, timelineDensityExtent, timelineTicks, type TimelineDensityBlock } from "@/domain/camera/timeline-density";
import type { TimelineEntry, UnknownReason } from "@/domain/camera/timeline-coverage";

// Same convention as tests/domain/camera-timeline-coverage.test.ts: offsets
// from an arbitrary anchor, because only the relationships matter.
const T0 = 1_757_000_000_000;
const min = (n: number) => n * 60_000;

function recorded(start: number, end: number): TimelineEntry {
  return { kind: "recorded", start, end, segmentCount: 1, narration: "pending", sentences: [] };
}
function noRecording(start: number, end: number): TimelineEntry {
  return { kind: "no-recording", start, end };
}
function unknown(start: number, end: number, reason: UnknownReason = "index-unavailable"): TimelineEntry {
  return { kind: "unknown", start, end, reason };
}

describe("buildTimelineDensity: the third state never collapses into the second", () => {
  it("maps recorded/no-recording/unknown onto event/quiet/unknown, one-to-one", () => {
    const entries: TimelineEntry[] = [
      recorded(T0, T0 + min(1)),
      noRecording(T0 + min(1), T0 + min(2)),
      unknown(T0 + min(2), T0 + min(3), "index-unavailable"),
    ];
    const blocks = buildTimelineDensity(entries);
    expect(blocks.map((block) => block.state)).toEqual(["event", "quiet", "unknown"]);
  });

  it("renders a failed-index stretch as 'unknown', never as 'quiet' -- the one collapse PLAN_REF.MD §6.2 forbids by name", () => {
    const entries: TimelineEntry[] = [unknown(T0, T0 + min(60), "index-unavailable")];
    const blocks = buildTimelineDensity(entries);
    expect(blocks).toHaveLength(1);
    expect(blocks[0]!.state).toBe("unknown");
    expect(blocks.some((block) => block.state === "quiet")).toBe(false);
  });

  it("renders every unknown reason (outside-index-coverage, pipeline-fault) the same visible state, distinct from quiet", () => {
    const entries: TimelineEntry[] = [
      unknown(T0, T0 + min(10), "outside-index-coverage"),
      unknown(T0 + min(10), T0 + min(20), "pipeline-fault"),
      noRecording(T0 + min(20), T0 + min(30)),
    ];
    const blocks = buildTimelineDensity(entries);
    expect(blocks.map((block) => block.state)).toEqual(["unknown", "unknown", "quiet"]);
  });

  it("keeps a genuinely empty stretch as 'quiet', never upgraded to 'unknown'", () => {
    const entries: TimelineEntry[] = [noRecording(T0, T0 + min(60))];
    const blocks = buildTimelineDensity(entries);
    expect(blocks).toEqual([{ state: "quiet", start: T0, end: T0 + min(60), startFraction: 0, widthFraction: 1 }]);
  });
});

describe("buildTimelineDensity: layout", () => {
  it("sorts earliest-first for left-to-right rendering, regardless of input order", () => {
    const entries: TimelineEntry[] = [
      recorded(T0 + min(40), T0 + min(41)),
      noRecording(T0, T0 + min(40)),
      unknown(T0 + min(41), T0 + min(60), "outside-index-coverage"),
    ];
    const blocks = buildTimelineDensity(entries);
    expect(blocks.map((block) => block.start)).toEqual([T0, T0 + min(40), T0 + min(41)]);
  });

  it("computes fractions relative to the combined extent of every entry, summing widths to 1", () => {
    const entries: TimelineEntry[] = [
      noRecording(T0, T0 + min(10)),
      recorded(T0 + min(10), T0 + min(10) + 15_000),
      noRecording(T0 + min(10) + 15_000, T0 + min(60)),
    ];
    const blocks = buildTimelineDensity(entries);
    const totalWidth = blocks.reduce((sum, block) => sum + block.widthFraction, 0);
    expect(totalWidth).toBeCloseTo(1, 10);
    expect(blocks[0]!.startFraction).toBe(0);
    const last = blocks[blocks.length - 1]!;
    expect(last.startFraction + last.widthFraction).toBeCloseTo(1, 10);
  });

  it("reports each block's own true start/end, not clipped to any rendered box", () => {
    const straddling = recorded(T0 - min(5), T0 + min(5));
    const blocks = buildTimelineDensity([straddling, noRecording(T0 + min(5), T0 + min(60))]);
    expect(blocks[0]).toMatchObject({ start: T0 - min(5), end: T0 + min(5) });
  });

  it("returns nothing for an empty input -- no placeholder block stands in for data that has not loaded", () => {
    expect(buildTimelineDensity([])).toEqual([]);
  });

  it("returns nothing for a single zero-length entry -- a degenerate, not a one-block strip", () => {
    expect(buildTimelineDensity([recorded(T0, T0)])).toEqual([]);
  });
});

describe("timelineDensityExtent", () => {
  it("returns null for no blocks", () => {
    expect(timelineDensityExtent([])).toBeNull();
  });

  it("returns the min start and max end across every block", () => {
    const blocks: TimelineDensityBlock[] = [
      { state: "quiet", start: T0 + min(10), end: T0 + min(20), startFraction: 0.2, widthFraction: 0.2 },
      { state: "event", start: T0, end: T0 + min(10), startFraction: 0, widthFraction: 0.2 },
      { state: "unknown", start: T0 + min(20), end: T0 + min(60), startFraction: 0.4, widthFraction: 0.6 },
    ];
    expect(timelineDensityExtent(blocks)).toEqual({ start: T0, end: T0 + min(60) });
  });
});

describe("densityStateAt", () => {
  const blocks = buildTimelineDensity([
    { kind: "no-recording", start: 0, end: 100 },
    { kind: "recorded", start: 100, end: 150, segmentCount: 1, narration: "pending", sentences: [] },
    { kind: "unknown", start: 150, end: 200, reason: "index-unavailable" },
  ] as TimelineEntry[]);

  it("names the block under the instant, half-open", () => {
    expect(densityStateAt(blocks, 50)).toBe("quiet");
    expect(densityStateAt(blocks, 100)).toBe("event");
    expect(densityStateAt(blocks, 150)).toBe("unknown");
  });

  it("gives the strip's final instant to the last block -- the thumb rests there by default", () => {
    expect(densityStateAt(blocks, 200)).toBe("unknown");
  });

  it("says nothing outside the strip", () => {
    expect(densityStateAt(blocks, 201)).toBeNull();
    expect(densityStateAt([], 0)).toBeNull();
  });
});

describe("timelineTicks", () => {
  const at = (hours: number, minutes = 0) => new Date(2026, 8, 20, hours, minutes).getTime();

  it("marks every whole hour when that fits", () => {
    const ticks = timelineTicks({ start: at(0), end: at(5, 30) });
    expect(ticks.map((tick) => tick.hour)).toEqual([1, 2, 3, 4, 5]);
  });

  it("widens the step for a full day instead of crowding the ruler", () => {
    const ticks = timelineTicks({ start: at(0), end: at(23, 59) });
    expect(ticks.map((tick) => tick.hour)).toEqual([4, 8, 12, 16, 20]);
  });

  it("never repeats the strip's own ends, which carry exact clocks instead", () => {
    const ticks = timelineTicks({ start: at(1), end: at(4) });
    expect(ticks.map((tick) => tick.hour)).toEqual([2, 3]);
  });

  it("places each mark at its fraction of the span", () => {
    const [tick] = timelineTicks({ start: at(0, 30), end: at(1, 30) });
    expect(tick?.fraction).toBeCloseTo(0.5);
  });
});
