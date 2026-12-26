import { describe, expect, it } from "vitest";
import { itemRunOffsets, locateMedia, newStreamClock, partOnRun, runSecondsAt, streamStartAt, withPart } from "@/domain/camera/stream-clock";
import type { VisitTimeline } from "@/domain/camera/visit-playback";

// Three files of 15 s, 21 s and 31 s laid end to end on the run's clock.
const run: VisitTimeline = {
  parts: [
    { key: "rec:a", startMs: 0, durationSeconds: 15, offsetSeconds: 0 },
    { key: "rec:b", startMs: 100_000, durationSeconds: 21, offsetSeconds: 15 },
    { key: "rec:c", startMs: 200_000, durationSeconds: 31, offsetSeconds: 36 },
  ],
  totalSeconds: 67,
};

describe("streamStartAt", () => {
  it("names only the file at the position, with the offset into it", () => {
    expect(streamStartAt(run, { index: 1, fileSeconds: 4.2504 })).toEqual({ firstPart: 1, key: "rec:b", startMs: 4250 });
  });

  it("keeps the offset inside the file and is null for a file the run does not have", () => {
    expect(streamStartAt(run, { index: 0, fileSeconds: 99 })?.startMs).toBe(15_000);
    expect(streamStartAt(run, { index: 3, fileSeconds: 0 })).toBeNull();
  });
});

describe("partOnRun", () => {
  const start = streamStartAt(run, { index: 1, fileSeconds: 0 })!;

  it("numbers go2rtc's SPART by its key on the run's files from the start on", () => {
    expect(partOnRun(run, start, { index: 1, key: "rec:c", mediaStartMs: 21_000, sourceStartMs: 0 })).toEqual({ index: 1, mediaStartMs: 21_000, sourceStartMs: 0 });
    // go2rtc counted a file the run does not have: rec:c is still the run's second item from the start.
    expect(partOnRun(run, start, { index: 2, key: "rec:c", mediaStartMs: 30_000, sourceStartMs: 0 })?.index).toBe(1);
  });

  it("is null for a file the run does not have, or one before the start", () => {
    expect(partOnRun(run, start, { index: 1, key: "rec:zzz", mediaStartMs: 21_000, sourceStartMs: 0 })).toBeNull();
    expect(partOnRun(run, start, { index: 0, key: "rec:a", mediaStartMs: 0, sourceStartMs: 0 })).toBeNull();
  });
});

describe("runSecondsAt", () => {
  const start = streamStartAt(run, { index: 1, fileSeconds: 4 })!;
  const offsets = itemRunOffsets(run, start);

  it("stands on the requested start until the first SPART arrives", () => {
    const clock = newStreamClock(run, start, 1);
    expect(offsets).toEqual([15, 36]);
    expect(runSecondsAt(clock, offsets, 0)).toBe(19);
    expect(runSecondsAt(clock, offsets, 2.5)).toBe(21.5);
  });

  it("follows the SPARTs: the keyframe a copy stream began on, and the next file's start on the media clock", () => {
    let clock = newStreamClock(run, start, 1);
    clock = withPart(clock, { index: 0, mediaStartMs: 0, sourceStartMs: 3_200 });
    clock = withPart(clock, { index: 1, mediaStartMs: 17_800, sourceStartMs: 0 });
    expect(runSecondsAt(clock, offsets, 1)).toBeCloseTo(15 + 4.2, 6);
    expect(runSecondsAt(clock, offsets, 17.7)).toBeCloseTo(15 + 20.9, 6);
    expect(runSecondsAt(clock, offsets, 17.8)).toBeCloseTo(36, 6);
    expect(runSecondsAt(clock, offsets, 20)).toBeCloseTo(38.2, 6);
  });

  it("holds the end of a file until the next file's SPART arrives", () => {
    const clock = withPart(newStreamClock(run, start, 1), { index: 0, mediaStartMs: 0, sourceStartMs: 4_000 });
    expect(runSecondsAt(clock, offsets, 40)).toBe(36);
  });

  it("counts N source seconds per media second at stream speed N", () => {
    const fast = withPart(newStreamClock(run, streamStartAt(run, { index: 0, fileSeconds: 0 })!, 10), { index: 0, mediaStartMs: 0, sourceStartMs: 0 });
    expect(locateMedia(fast, 1)).toEqual({ item: 0, sourceSeconds: 10 });
  });

  it("has no answer for a time that is not a number", () => {
    expect(runSecondsAt(newStreamClock(run, start, 1), offsets, Number.NaN)).toBeNull();
  });
});
