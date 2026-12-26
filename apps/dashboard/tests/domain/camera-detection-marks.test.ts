import { describe, expect, it } from "vitest";
import type { CameraDetectionMark } from "@/contracts/camera-detections";
import { FRESH_MARK_WINDOW_MS, freshToastMarks, isFreshMark, jumpStartFor, markAtVisitSecond, markClock, markReasonLine, markToastText, markUnderThumb, marksOnVisitTimeline, marksToPush, singleSegmentTimeline } from "@/domain/camera/detection-marks";
import { buildVisitTimeline, type VisitPlaybackEntry } from "@/domain/camera/visit-playback";

const T0 = Date.UTC(2026, 9, 8, 14, 0, 0);
const iso = (offsetSeconds: number) => new Date(T0 + offsetSeconds * 1000).toISOString();

function mark(fromSeconds: number, toSeconds: number, extra: Partial<CameraDetectionMark> = {}): CameraDetectionMark {
  return { start: iso(fromSeconds), end: iso(toSeconds), instant: iso(fromSeconds), patterns: ["person"], reason: "有人出现", confidence: 0.9, ...extra };
}

describe("isFreshMark / marksToPush", () => {
  it("a mark that started in the last ten minutes is fresh, an older one is backlog", () => {
    const now = T0 + 20 * 60_000;
    expect(isFreshMark(iso(20 * 60 - 5 * 60), now)).toBe(true);
    expect(isFreshMark(new Date(now - FRESH_MARK_WINDOW_MS).toISOString(), now)).toBe(true);
    expect(isFreshMark(new Date(now - FRESH_MARK_WINDOW_MS - 1).toISOString(), now)).toBe(false);
    expect(isFreshMark("not a date", now)).toBe(false);
    expect(isFreshMark(new Date(now - 2 * 3600_000).toISOString(), now)).toBe(false);
    expect(isFreshMark(new Date(now - 2 * 3600_000).toISOString(), now, 3 * 3600_000)).toBe(true);   // a widened window
  });

  it("pushes only marks that are both new and fresh", () => {
    const now = T0 + 3600_000;
    const freshNew = mark(3600 - 120, 3600 - 100);
    const freshOld = mark(3600 - 200, 3600 - 180);
    const backlogNew = mark(60, 80);
    const pushed = marksToPush([freshNew, freshOld, backlogNew], new Set([freshNew.start, backlogNew.start]), now);
    expect(pushed).toEqual([freshNew]);
  });
});

describe("markUnderThumb", () => {
  const marks = [mark(100, 160, { reason: "夜间有人 · 停留约 1 分钟", patterns: ["person", "person_linger", "person_night"] }), mark(300, 310)];
  // 1 px per second: 8 px of slop = 8 s
  const pxPerMs = 1 / 1000;

  it("is the mark whose span holds the thumb", () => {
    expect(markUnderThumb(marks, T0 + 130_000, pxPerMs)?.start).toBe(iso(100));
  });

  it("still finds it within 8 px outside either end", () => {
    expect(markUnderThumb(marks, T0 + 92_500, pxPerMs)?.start).toBe(iso(100));
    expect(markUnderThumb(marks, T0 + 167_500, pxPerMs)?.start).toBe(iso(100));
    expect(markUnderThumb(marks, T0 + 91_000, pxPerMs)).toBeNull();
    expect(markUnderThumb(marks, T0 + 169_000, pxPerMs)).toBeNull();
  });

  it("the slop is in pixels, so zooming out widens it in time", () => {
    expect(markUnderThumb(marks, T0 + 180_000, 1 / 5000)?.start).toBe(iso(100));
    expect(markUnderThumb(marks, T0 + 180_000, 1 / 1000)).toBeNull();
  });

  it("picks the nearest of two close marks", () => {
    const close = [mark(100, 110), mark(116, 120)];
    expect(markUnderThumb(close, T0 + 114_000, pxPerMs)?.start).toBe(iso(116));
    expect(markUnderThumb(close, T0 + 111_000, pxPerMs)?.start).toBe(iso(100));
  });

  it("gives nothing for no marks, a bad scale or a bad instant", () => {
    expect(markUnderThumb([], T0, pxPerMs)).toBeNull();
    expect(markUnderThumb(marks, T0 + 130_000, 0)).toBeNull();
    expect(markUnderThumb(marks, Number.NaN, pxPerMs)).toBeNull();
  });
});

function rec(offsetSeconds: number, durationSeconds: number): VisitPlaybackEntry {
  return { key: `rec:${iso(offsetSeconds)}`, kind: "media", startMs: T0 + offsetSeconds * 1000, durationMs: durationSeconds * 1000 };
}

describe("marksOnVisitTimeline", () => {
  // files [0,18) [90,110) [200,230) on the wall clock -> visit seconds [0,18) [18,38) [38,68)
  const timeline = buildVisitTimeline([rec(0, 18), rec(90, 20), rec(200, 30)], { start: T0, end: T0 + 230_000 });

  it("maps a mark inside one file onto the visit clock", () => {
    const [segment] = marksOnVisitTimeline([mark(5, 10)], timeline);
    expect(segment).toMatchObject({ fromSeconds: 5, toSeconds: 10 });
  });

  it("maps a mark inside the second file past the first one's length", () => {
    const [segment] = marksOnVisitTimeline([mark(95, 105)], timeline);
    expect(segment).toMatchObject({ fromSeconds: 23, toSeconds: 33 });
  });

  it("leaves the gap out of a mark that spans it", () => {
    const [segment] = marksOnVisitTimeline([mark(10, 100)], timeline);
    expect(segment).toMatchObject({ fromSeconds: 10, toSeconds: 28 });
  });

  it("sticks a mark that lies wholly in a gap to the next file's beginning", () => {
    const [segment] = marksOnVisitTimeline([mark(130, 150)], timeline);
    expect(segment!.fromSeconds).toBe(38);
    expect(segment!.toSeconds).toBeGreaterThan(38);
  });

  it("drops a mark outside the whole visit", () => {
    expect(marksOnVisitTimeline([mark(1000, 1010)], timeline)).toEqual([]);
    expect(marksOnVisitTimeline([mark(130, 150)], buildVisitTimeline([], { start: T0, end: T0 + 1000 }))).toEqual([]);
  });

  it("never runs past the end of the visit", () => {
    const [segment] = marksOnVisitTimeline([mark(228, 400)], timeline);
    expect(segment!.toSeconds).toBeLessThanOrEqual(timeline.totalSeconds);
  });
});

describe("markAtVisitSecond", () => {
  const timeline = buildVisitTimeline([rec(0, 18), rec(90, 20)], { start: T0, end: T0 + 120_000 });
  const segments = marksOnVisitTimeline([mark(5, 10, { reason: "有人出现" })], timeline);

  it("finds the mark under a visit second, with a little slop", () => {
    expect(markAtVisitSecond(segments, 7)?.reason).toBe("有人出现");
    expect(markAtVisitSecond(segments, 10.4)?.reason).toBe("有人出现");
    expect(markAtVisitSecond(segments, 12)).toBeNull();
    expect(markAtVisitSecond(segments, 1)).toBeNull();
  });
});

describe("toast helpers", () => {
  it("a mark pops once per page life, oldest first, and the input is not mutated", () => {
    const a = mark(10, 20);
    const b = mark(40, 50, { reason: "夜间有人" });
    const seen = new Set<string>();
    const first = freshToastMarks(seen, [b, a]);
    expect(first.marks.map((m) => m.start)).toEqual([a.start, b.start]);
    expect(seen.size).toBe(0);
    const again = freshToastMarks(first.seen, [a, b, mark(70, 80)]);
    expect(again.marks.map((m) => m.start)).toEqual([iso(70)]);   // the reconnect's snapshot repeats nothing
    expect(freshToastMarks(again.seen, [b]).marks).toEqual([]);
    expect(freshToastMarks(seen, [a, a]).marks).toHaveLength(1);   // twice in one batch is once
  });

  it("the sentence carries the clock, the reason and the call to tap", () => {
    const text = markToastText(mark(0, 30, { reason: "夜间有人 · 停留约 3 分钟" }));
    expect(text.startsWith("🟡 ")).toBe(true);
    expect(text).toContain(markClock(iso(0)));
    expect(text.endsWith("夜间有人 · 停留约 3 分钟 · 点此查看")).toBe(true);
    expect(markReasonLine({ reason: "有人出现" })).toBe("为什么标记：有人出现");
  });

  it("a tap starts three seconds before the instant, inside the visit only", () => {
    const visit = { start: T0, end: T0 + 60_000 };
    expect(jumpStartFor(T0 + 30_000, visit)).toBe(T0 + 27_000);
    expect(jumpStartFor(T0 + 2_000, visit)).toBeUndefined();      // would start before the visit: play from its start
    expect(jumpStartFor(T0 + 3_000, visit)).toBeUndefined();      // exactly the start is the start
    expect(jumpStartFor(T0 + 70_000, visit)).toBeUndefined();     // past the end
  });
});

describe("singleSegmentTimeline", () => {
  it("lets the same mark mapping work for the encoded tier's one file", () => {
    const timeline = singleSegmentTimeline(T0, 20);
    expect(timeline.totalSeconds).toBe(20);
    const [segment] = marksOnVisitTimeline([mark(5, 12)], timeline);
    expect([segment!.fromSeconds, segment!.toSeconds]).toEqual([5, 12]);
    expect(singleSegmentTimeline(T0, 0).parts).toEqual([]);
    expect(marksOnVisitTimeline([mark(5, 12)], singleSegmentTimeline(Number.NaN, 20))).toEqual([]);
  });
});
