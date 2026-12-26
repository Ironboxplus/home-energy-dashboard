import { describe, expect, it } from "vitest";
import { computeRecordingGaps, mergeRecordingIntervals, recordingCoverageRatio } from "@/domain/camera/recording-timeline";

// Millisecond timestamps as small offsets from an arbitrary anchor -- the
// exact wall-clock value doesn't matter for these pure interval-arithmetic
// tests, only the relationships between the numbers do.
const T0 = 1_757_000_000_000;
const min = (n: number) => n * 60_000;

describe("recordingCoverageRatio", () => {
  it("counts actual clips, without counting the gaps inside a visit or duplicate imports", () => {
    expect(recordingCoverageRatio([{ start: 0, end: 20 }, { start: 0, end: 20 }, { start: 100, end: 120 }], { start: 0, end: 1000 }, 200)).toBe(0.2);
  });
  it("clips midnight crossings and future clip tails to the elapsed day", () => {
    expect(recordingCoverageRatio([{ start: -50, end: 20 }, { start: 80, end: 150 }], { start: 0, end: 1000 }, 100)).toBe(0.4);
  });
  it("uses the whole past day and stays finite at midnight", () => {
    expect(recordingCoverageRatio([{ start: 0, end: 500 }], { start: 0, end: 1000 }, 2000)).toBe(0.5);
    expect(recordingCoverageRatio([], { start: 0, end: 1000 }, 0)).toBe(0);
  });
});

describe("mergeRecordingIntervals", () => {
  it("returns a single interval unchanged", () => {
    const merged = mergeRecordingIntervals([{ start: T0, end: T0 + min(5) }]);
    expect(merged).toEqual([{ start: T0, end: T0 + min(5) }]);
  });

  it("merges two overlapping intervals into one", () => {
    const merged = mergeRecordingIntervals([
      { start: T0, end: T0 + min(10) },
      { start: T0 + min(5), end: T0 + min(15) },
    ]);
    expect(merged).toEqual([{ start: T0, end: T0 + min(15) }]);
  });

  it("merges two back-to-back (touching, non-overlapping) intervals -- this is the recorder's normal segment boundary, not a gap", () => {
    const merged = mergeRecordingIntervals([
      { start: T0, end: T0 + min(15) },
      { start: T0 + min(15), end: T0 + min(30) },
    ]);
    expect(merged).toEqual([{ start: T0, end: T0 + min(30) }]);
  });

  it("keeps two intervals separate when there is a real gap between them", () => {
    const merged = mergeRecordingIntervals([
      { start: T0, end: T0 + min(10) },
      { start: T0 + min(20), end: T0 + min(30) },
    ]);
    expect(merged).toEqual([
      { start: T0, end: T0 + min(10) },
      { start: T0 + min(20), end: T0 + min(30) },
    ]);
  });

  it("merges correctly regardless of input order (sorts by start first)", () => {
    const merged = mergeRecordingIntervals([
      { start: T0 + min(20), end: T0 + min(30) },
      { start: T0, end: T0 + min(10) },
      { start: T0 + min(5), end: T0 + min(12) },
    ]);
    expect(merged).toEqual([
      { start: T0, end: T0 + min(12) },
      { start: T0 + min(20), end: T0 + min(30) },
    ]);
  });

  it("merges a fully-contained interval away without producing a spurious extra one", () => {
    const merged = mergeRecordingIntervals([
      { start: T0, end: T0 + min(30) },
      { start: T0 + min(10), end: T0 + min(15) }, // wholly inside the first
    ]);
    expect(merged).toEqual([{ start: T0, end: T0 + min(30) }]);
  });

  it("returns an empty list for no recordings", () => {
    expect(mergeRecordingIntervals([])).toEqual([]);
  });

  it("does not mutate its input array", () => {
    const input = [{ start: T0 + min(5), end: T0 + min(10) }, { start: T0, end: T0 + min(3) }];
    const copy = input.map((interval) => ({ ...interval }));
    mergeRecordingIntervals(input);
    expect(input).toEqual(copy);
  });
});

describe("computeRecordingGaps", () => {
  it("a fully-covered range has no gaps", () => {
    const gaps = computeRecordingGaps(
      [{ start: T0, end: T0 + min(60) }],
      { start: T0, end: T0 + min(60) },
    );
    expect(gaps).toEqual([]);
  });

  it("no recordings at all is one single gap spanning the whole requested range -- the dangerous case this whole feature exists for: a blank stretch must be reported explicitly, not left silently absent", () => {
    const gaps = computeRecordingGaps([], { start: T0, end: T0 + min(60) });
    expect(gaps).toEqual([{ start: T0, end: T0 + min(60) }]);
  });

  it("finds the gap between two recordings", () => {
    const gaps = computeRecordingGaps(
      [
        { start: T0, end: T0 + min(10) },
        { start: T0 + min(20), end: T0 + min(30) },
      ],
      { start: T0, end: T0 + min(30) },
    );
    expect(gaps).toEqual([{ start: T0 + min(10), end: T0 + min(20) }]);
  });

  it("finds a leading gap before the first recording and a trailing gap after the last", () => {
    const gaps = computeRecordingGaps(
      [{ start: T0 + min(10), end: T0 + min(20) }],
      { start: T0, end: T0 + min(30) },
    );
    expect(gaps).toEqual([
      { start: T0, end: T0 + min(10) },
      { start: T0 + min(20), end: T0 + min(30) },
    ]);
  });

  it("clips an interval that starts before the query range to the range boundary", () => {
    const gaps = computeRecordingGaps(
      [{ start: T0 - min(10), end: T0 + min(5) }],
      { start: T0, end: T0 + min(30) },
    );
    expect(gaps).toEqual([{ start: T0 + min(5), end: T0 + min(30) }]);
  });

  it("clips an interval that ends after the query range to the range boundary", () => {
    const gaps = computeRecordingGaps(
      [{ start: T0 + min(25), end: T0 + min(40) }],
      { start: T0, end: T0 + min(30) },
    );
    expect(gaps).toEqual([{ start: T0, end: T0 + min(25) }]);
  });

  it("treats overlapping/duplicate rows correctly via the merge step, not as separate gap boundaries", () => {
    const gaps = computeRecordingGaps(
      [
        { start: T0, end: T0 + min(10) },
        { start: T0 + min(2), end: T0 + min(8) }, // duplicate/overlapping row, e.g. a re-indexed segment
      ],
      { start: T0, end: T0 + min(10) },
    );
    expect(gaps).toEqual([]);
  });

  it("throws on an inverted range rather than silently returning nonsense", () => {
    expect(() => computeRecordingGaps([], { start: T0 + min(10), end: T0 })).toThrow();
  });
});
