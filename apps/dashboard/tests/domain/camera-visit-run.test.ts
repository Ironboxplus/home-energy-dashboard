import { describe, expect, it } from "vitest";
import { buildVisitRun, nextVisitNotice, runStartPosition, runVisitIndexAt, visitTimelineOf } from "@/domain/camera/visit-run";
import type { VisitPlaybackEntry } from "@/domain/camera/visit-playback";

const T0 = Date.UTC(2026, 9, 10, 12, 0, 0);

function rec(offsetSeconds: number, durationSeconds: number): VisitPlaybackEntry {
  return { key: `rec:${new Date(T0 + offsetSeconds * 1000).toISOString()}`, kind: "media", startMs: T0 + offsetSeconds * 1000, durationMs: durationSeconds * 1000 };
}

// Visit A: two files with a gap (100 s of visit). Visit B an hour later: one file.
// Visit C has only a thumbnail, nothing to play, so it is not in the run.
// Visit D: one file, passed in first to check the run sorts visits by start.
const entries: VisitPlaybackEntry[] = [
  rec(0, 60),
  rec(100, 40),
  rec(3600, 30),
  rec(10800, 20),
  { key: `thumb:${new Date(T0 + 7200_000).toISOString()}`, kind: "image" },
];
const visitA = { start: T0, end: T0 + 200_000 };
const visitB = { start: T0 + 3600_000, end: T0 + 3700_000 };
const visitC = { start: T0 + 7200_000, end: T0 + 7300_000 };
const visitD = { start: T0 + 10800_000, end: T0 + 10900_000 };

const run = buildVisitRun(entries, [visitD, visitA, visitC, visitB]);

describe("buildVisitRun", () => {
  it("lays the playable visits end to end on one clock, with the gaps removed", () => {
    expect(run.timeline.parts.map((part) => part.offsetSeconds)).toEqual([0, 60, 100, 130]);
    expect(run.timeline.totalSeconds).toBe(150);
  });

  it("sorts visits by start, and leaves out a visit with nothing playable", () => {
    expect(run.visits).toEqual([
      { start: visitA.start, firstPart: 0, partCount: 2, offsetSeconds: 0, durationSeconds: 100 },
      { start: visitB.start, firstPart: 2, partCount: 1, offsetSeconds: 100, durationSeconds: 30 },
      { start: visitD.start, firstPart: 3, partCount: 1, offsetSeconds: 130, durationSeconds: 20 },
    ]);
  });

  it("is an empty run when no visit has anything playable", () => {
    const empty = buildVisitRun(entries, [visitC]);
    expect(empty.visits).toEqual([]);
    expect(empty.timeline).toEqual({ parts: [], totalSeconds: 0 });
  });
});

describe("runVisitIndexAt", () => {
  it("is the visit a run-clock moment falls in, a boundary belonging to the visit that starts there", () => {
    expect(runVisitIndexAt(run, 0)).toBe(0);
    expect(runVisitIndexAt(run, 99.9)).toBe(0);
    expect(runVisitIndexAt(run, 100)).toBe(1);
    expect(runVisitIndexAt(run, 129.9)).toBe(1);
    expect(runVisitIndexAt(run, 130)).toBe(2);
  });

  it("is the last visit past the end of the run", () => {
    expect(runVisitIndexAt(run, 10_000)).toBe(2);
  });
});

describe("visitTimelineOf", () => {
  it("is one visit's own files on its own clock, from zero", () => {
    expect(visitTimelineOf(run, 1)).toEqual({
      parts: [{ key: `rec:${new Date(visitB.start).toISOString()}`, startMs: visitB.start, durationSeconds: 30, offsetSeconds: 0 }],
      totalSeconds: 30,
    });
  });

  it("is empty for an index past the run", () => {
    expect(visitTimelineOf(run, 5)).toEqual({ parts: [], totalSeconds: 0 });
  });
});

describe("runStartPosition", () => {
  it("begins at the visit's first file when no moment was asked for", () => {
    expect(runStartPosition(run, visitA.start)).toEqual({ index: 0, fileSeconds: 0 });
    expect(runStartPosition(run, visitB.start)).toEqual({ index: 2, fileSeconds: 0 });
  });

  it("is null for a visit that is not in the run", () => {
    expect(runStartPosition(run, visitC.start)).toBeNull();
  });

  it("begins inside the file that covers the moment asked for", () => {
    expect(runStartPosition(run, visitA.start, T0 + 30_000)).toEqual({ index: 0, fileSeconds: 30 });
  });

  it("begins at the next file of the same visit when the moment is in a gap", () => {
    expect(runStartPosition(run, visitA.start, T0 + 70_000)).toEqual({ index: 1, fileSeconds: 0 });
  });

  it("does not follow a moment in a later visit: it starts the visit it was asked from", () => {
    expect(runStartPosition(run, visitA.start, visitB.start + 10_000)).toEqual({ index: 0, fileSeconds: 0 });
  });
});

describe("nextVisitNotice", () => {
  it("names the next visit by its start on the recording clock (Asia/Shanghai)", () => {
    expect(nextVisitNotice(Date.UTC(2026, 9, 10, 13, 8, 0))).toBe("下一次来访 21:08");
  });

  it("uses a 24-hour clock at midnight", () => {
    expect(nextVisitNotice(Date.UTC(2026, 9, 10, 16, 0, 0))).toBe("下一次来访 00:00");
  });
});
