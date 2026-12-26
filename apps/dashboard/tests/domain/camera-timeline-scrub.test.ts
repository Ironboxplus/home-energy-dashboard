import { describe, expect, it } from "vitest";
import { previewThumbnailEntry, snapToRecordedEntry } from "@/domain/camera/timeline-scrub";
import type { TimelineEntry, UnknownReason } from "@/domain/camera/timeline-coverage";

// Same convention as tests/domain/camera-timeline-density.test.ts: offsets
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

// PLAN_CAM_PLAYBACK_UI.md §3.5: dragging into a `quiet`/`unknown` stretch must
// select the first `recorded` entry AFTER it, falling back to the last one
// BEFORE it when nothing comes after -- never leaving the selection
// unmoved/undefined. This is the pure function the drag handler calls; the
// slider THUMB itself never snaps (only the selected list entry does), which
// is why this function's job is "which entry", not "which pixel position".
describe("snapToRecordedEntry", () => {
  it("returns the entry itself when the instant already lands inside a recorded entry", () => {
    const entries = [recorded(T0, T0 + min(10)), noRecording(T0 + min(10), T0 + min(20))];
    const result = snapToRecordedEntry(entries, T0 + min(5));
    expect(result).toEqual(recorded(T0, T0 + min(10)));
  });

  it("snaps forward to the next recorded entry when the instant lands in a quiet stretch", () => {
    const entries = [
      recorded(T0, T0 + min(5)),
      noRecording(T0 + min(5), T0 + min(20)),
      recorded(T0 + min(20), T0 + min(25)),
    ];
    const result = snapToRecordedEntry(entries, T0 + min(10));
    expect(result).toEqual(recorded(T0 + min(20), T0 + min(25)));
  });

  it("snaps forward the same way when the instant lands in an unknown stretch -- unknown is treated exactly like quiet for this purpose", () => {
    const entries = [
      unknown(T0, T0 + min(20), "outside-index-coverage"),
      recorded(T0 + min(20), T0 + min(25)),
    ];
    const result = snapToRecordedEntry(entries, T0 + min(10));
    expect(result).toEqual(recorded(T0 + min(20), T0 + min(25)));
  });

  it("falls back to the LAST recorded entry when dragged past the day's final quiet stretch -- must not stay unmoved", () => {
    const entries = [
      recorded(T0, T0 + min(5)),
      noRecording(T0 + min(5), T0 + min(60)),
    ];
    const result = snapToRecordedEntry(entries, T0 + min(50));
    expect(result).toEqual(recorded(T0, T0 + min(5)));
  });

  it("returns null when the day has no recorded entry at all", () => {
    const entries = [noRecording(T0, T0 + min(60))];
    expect(snapToRecordedEntry(entries, T0 + min(30))).toBeNull();
  });

  it("picks the NEAREST following recorded entry, not just any later one", () => {
    const entries = [
      noRecording(T0, T0 + min(10)),
      recorded(T0 + min(10), T0 + min(12)),
      noRecording(T0 + min(12), T0 + min(20)),
      recorded(T0 + min(20), T0 + min(22)),
    ];
    // Dragged into the very first quiet stretch: the nearest following
    // recorded entry is the one starting at +10min, not the one at +20min.
    const result = snapToRecordedEntry(entries, T0 + min(5));
    expect(result).toEqual(recorded(T0 + min(10), T0 + min(12)));
  });

  it("treats a recorded entry's own end instant as belonging to what comes next, not to itself", () => {
    const entries = [
      recorded(T0, T0 + min(10)),
      noRecording(T0 + min(10), T0 + min(20)),
      recorded(T0 + min(20), T0 + min(25)),
    ];
    const result = snapToRecordedEntry(entries, T0 + min(10));
    expect(result).toEqual(recorded(T0 + min(20), T0 + min(25)));
  });

  it("does not depend on input order -- unsorted entries produce the same answer as sorted ones", () => {
    const sorted = [
      recorded(T0, T0 + min(5)),
      noRecording(T0 + min(5), T0 + min(20)),
      recorded(T0 + min(20), T0 + min(25)),
    ];
    const shuffled = [sorted[2]!, sorted[0]!, sorted[1]!];
    expect(snapToRecordedEntry(shuffled, T0 + min(10))).toEqual(snapToRecordedEntry(sorted, T0 + min(10)));
  });

  it("returns null for an empty entries array", () => {
    expect(snapToRecordedEntry([], T0)).toBeNull();
  });
});

// User item: "拖动条的时候应该也实时展示缩略图". The bubble shows the SAME visit
// the list scrolls to. Since 2026-09-27 every recorded visit has a frame
// ("没有描述可以，没缩略图不合理吧") -- only a synthetic one has none.
describe("previewThumbnailEntry", () => {
  const described = (start: number, end: number): TimelineEntry => ({ kind: "recorded", start, end, segmentCount: 1, narration: "described", sentences: ["有人经过"] });

  it("returns the snapped visit when it has been described", () => {
    const entries = [described(T0, T0 + min(5)), noRecording(T0 + min(5), T0 + min(20))];
    expect(previewThumbnailEntry(entries, T0 + min(2))).toEqual(described(T0, T0 + min(5)));
  });

  it("returns a visit not described yet too -- Agent DVR's own frame stands in", () => {
    const entries = [recorded(T0, T0 + min(5))];
    expect(previewThumbnailEntry(entries, T0 + min(2))?.start).toBe(T0);
  });

  it("returns null for a synthetic visit, which has no recording to take a frame from yet", () => {
    const synthetic: TimelineEntry = { kind: "recorded", start: T0, end: T0 + min(5), segmentCount: 0, narration: "describing", sentences: [], synthetic: true };
    expect(previewThumbnailEntry([synthetic], T0 + min(2))).toBeNull();
  });

  it("follows the same snapping as the list, landing on the next described visit from a quiet stretch", () => {
    const entries = [described(T0, T0 + min(5)), noRecording(T0 + min(5), T0 + min(20)), described(T0 + min(20), T0 + min(25))];
    expect(previewThumbnailEntry(entries, T0 + min(10))?.start).toBe(T0 + min(20));
  });
});
