import { describe, expect, it } from "vitest";
import { buildVisitTimeline, formatRecordingClock, locateInVisit, recordingInstantAt, startPositionForInstant, visitSecondsAt, type VisitPlaybackEntry } from "@/domain/camera/visit-playback";

const T0 = Date.UTC(2026, 8, 26, 1, 0, 0);

function rec(offsetSeconds: number, durationSeconds: number): VisitPlaybackEntry {
  return { key: `rec:${new Date(T0 + offsetSeconds * 1000).toISOString()}`, kind: "media", startMs: T0 + offsetSeconds * 1000, durationMs: durationSeconds * 1000 };
}

// Three files of one visit with gaps between them, plus noise the day session
// also carries: a thumbnail, and a file from a different visit.
const entries: VisitPlaybackEntry[] = [
  rec(90, 20),
  { key: `thumb:${new Date(T0).toISOString()}`, kind: "image" },
  rec(0, 18),
  rec(200, 30),
  rec(4000, 15),
];
const visit = { start: T0, end: T0 + 230_000 };

describe("buildVisitTimeline", () => {
  it("keeps only this visit's recordings, in time order, with the gaps removed", () => {
    const timeline = buildVisitTimeline(entries, visit);

    expect(timeline.parts.map((part) => part.offsetSeconds)).toEqual([0, 18, 38]);
    expect(timeline.parts.map((part) => part.durationSeconds)).toEqual([18, 20, 30]);
    expect(timeline.totalSeconds).toBe(68);
  });

  it("is empty for a visit whose recordings the day session does not offer", () => {
    expect(buildVisitTimeline(entries, { start: T0 + 5000_000, end: T0 + 5100_000 })).toEqual({ parts: [], totalSeconds: 0 });
  });
});

describe("locateInVisit / visitSecondsAt", () => {
  const timeline = buildVisitTimeline(entries, visit);

  it("maps the visit clock into the right file and back", () => {
    expect(locateInVisit(timeline, 25)).toEqual({ index: 1, fileSeconds: 7 });
    expect(visitSecondsAt(timeline, 1, 7)).toBe(25);
  });

  it("puts a file boundary at the start of the later file", () => {
    expect(locateInVisit(timeline, 18)).toEqual({ index: 1, fileSeconds: 0 });
  });

  it("clamps outside the visit instead of failing", () => {
    expect(locateInVisit(timeline, -3)).toEqual({ index: 0, fileSeconds: 0 });
    expect(locateInVisit(timeline, 999)).toEqual({ index: 2, fileSeconds: 30 });
  });

  it("has nothing to locate in an empty visit", () => {
    expect(locateInVisit({ parts: [], totalSeconds: 0 }, 3)).toBeNull();
  });
});

describe("startPositionForInstant", () => {
  const timeline = buildVisitTimeline(entries, visit);

  it("starts inside the file that covers the instant", () => {
    expect(startPositionForInstant(timeline, T0 + 95_000)).toEqual({ index: 1, fileSeconds: 5 });
  });

  it("starts the following file when the instant falls in a gap", () => {
    expect(startPositionForInstant(timeline, T0 + 50_000)).toEqual({ index: 1, fileSeconds: 0 });
  });
});

describe("the progress bar's recording clock (user, 2026-10-08: 录像当时的时刻，而不是进度)", () => {
  const timeline = buildVisitTimeline(entries, visit);

  it("names the moment the picture was recorded, gaps between files included", () => {
    // 0-18 s is the first file; 18 s on the bar is the second file's first frame, 90 s after the visit began.
    expect(recordingInstantAt(timeline, 5)).toBe(T0 + 5_000);
    expect(recordingInstantAt(timeline, 18)).toBe(T0 + 90_000);
    expect(recordingInstantAt(timeline, 40)).toBe(T0 + 202_000);
  });

  it("ends at the last file's end, and clamps outside the bar", () => {
    expect(recordingInstantAt(timeline, timeline.totalSeconds)).toBe(T0 + 230_000);
    expect(recordingInstantAt(timeline, -3)).toBe(T0);
    expect(recordingInstantAt({ parts: [], totalSeconds: 0 }, 0)).toBeNull();
  });

  it("reads as Shanghai wall-clock time", () => {
    // T0 is 01:00:00 UTC.
    expect(formatRecordingClock(T0 + 5_000)).toBe("09:00:05");
  });
});
