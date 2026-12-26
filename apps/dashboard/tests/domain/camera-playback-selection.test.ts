import { describe, expect, it } from "vitest";
import { selectPlaybackSegment, type PlaybackCandidate } from "@/domain/camera/playback-selection";
import { AGENT_DVR_DURATION_ROUNDING_MARGIN_MS } from "@/domain/camera/recording-timeline";

const START = Date.UTC(2026, 8, 10, 10, 7, 28, 594);

function candidate(overrides: Partial<PlaybackCandidate> = {}): PlaybackCandidate {
  // Shape and values taken from a real row on .11 (2026-09-10):
  // ('2_2026-09-10_10-07-28_594.mkv', DurationSeconds 18, SizeBytes 5430923)
  return { filename: "2_2026-09-10_10-07-28_594.mkv", startMs: START, durationSeconds: 18, sizeBytes: 5_430_923, ...overrides };
}

describe("selectPlaybackSegment", () => {
  it("resolves an instant inside a recording to that file and the offset into it", () => {
    const selection = selectPlaybackSegment([candidate()], START + 6_000);

    expect(selection).toMatchObject({ ok: true, filename: "2_2026-09-10_10-07-28_594.mkv", offsetSeconds: 6, durationSeconds: 18 });
  });

  it("starts at the beginning when the instant is the segment start", () => {
    expect(selectPlaybackSegment([candidate()], START)).toMatchObject({ ok: true, offsetSeconds: 0 });
  });

  it("reports no recording for an instant before anything was recorded", () => {
    expect(selectPlaybackSegment([candidate()], START - 1)).toEqual({ ok: false, reason: "no-recording" });
  });

  it("reports no recording for an instant in a gap after the segment ends", () => {
    const wellPastTheEnd = START + 18_000 + AGENT_DVR_DURATION_ROUNDING_MARGIN_MS + 1;

    expect(selectPlaybackSegment([candidate()], wellPastTheEnd)).toEqual({ ok: false, reason: "no-recording" });
  });

  it("reports no recording when there are no candidates at all", () => {
    expect(selectPlaybackSegment([], START)).toEqual({ ok: false, reason: "no-recording" });
  });

  /**
   * Agent DVR truncates DurationSeconds to whole seconds, so the real file runs
   * slightly longer than the stored value. Without the widening, the last
   * fraction of every segment would be unplayable even though the frames exist.
   */
  it("still resolves an instant inside the duration-rounding margin", () => {
    const insideTheMargin = START + 18_000 + 500;

    expect(selectPlaybackSegment([candidate()], insideTheMargin)).toMatchObject({ ok: true });
  });

  it("never seeks past the last frame, even from inside the rounding margin", () => {
    const insideTheMargin = START + 18_000 + 1_500;

    const selection = selectPlaybackSegment([candidate()], insideTheMargin);
    expect(selection).toMatchObject({ ok: true, offsetSeconds: 18 });
  });

  /**
   * The guard that matters. A row exists from the moment Agent DVR starts
   * writing, with SizeBytes 0 and a DurationSeconds that keeps growing --
   * measured on .11, where exactly 1 of 840 rows was in that state. Opening it
   * would hand Movi a file whose length and cues change underneath it.
   */
  it("refuses a recording that Agent DVR is still writing", () => {
    const stillRecording = candidate({ sizeBytes: 0, durationSeconds: 8 });

    expect(selectPlaybackSegment([stillRecording], START + 4_000)).toEqual({ ok: false, reason: "still-recording" });
  });

  it("distinguishes still-recording from no-recording, because the viewer messages differ", () => {
    const stillRecording = candidate({ sizeBytes: 0 });

    const inside = selectPlaybackSegment([stillRecording], START + 1_000);
    const outside = selectPlaybackSegment([stillRecording], START - 10_000);
    expect(inside).toEqual({ ok: false, reason: "still-recording" });
    expect(outside).toEqual({ ok: false, reason: "no-recording" });
  });

  it("picks the later segment when two cover the same instant", () => {
    const earlier = candidate({ filename: "earlier.mkv", startMs: START, durationSeconds: 120 });
    const later = candidate({ filename: "later.mkv", startMs: START + 60_000, durationSeconds: 60 });

    const selection = selectPlaybackSegment([earlier, later], START + 70_000);
    expect(selection).toMatchObject({ ok: true, filename: "later.mkv", offsetSeconds: 10 });
  });

  it("resolves against a long recording, not just the short ones", () => {
    // 64996700 B / 172.72 s, measured on .11 -- clips are not all 16-30s.
    const long = candidate({ filename: "2_2026-09-10_09-50-18_131.mkv", durationSeconds: 172, sizeBytes: 64_996_700 });

    expect(selectPlaybackSegment([long], START + 150_000)).toMatchObject({ ok: true, offsetSeconds: 150 });
  });

  describe("an instant in the gap between two files of one visit (forwardMs)", () => {
    const FORWARD_MS = 5 * 60_000;
    const first = candidate({ filename: "first.mkv" });
    const next = candidate({ filename: "next.mkv", startMs: START + 90_000 });
    const inTheGap = START + 40_000;

    it("plays the next file from its own start", () => {
      expect(selectPlaybackSegment([first, next], inTheGap, FORWARD_MS)).toMatchObject({ ok: true, filename: "next.mkv", offsetSeconds: 0 });
    });

    it("prefers a file that covers the instant over one that follows it", () => {
      expect(selectPlaybackSegment([first, next], START + 6_000, FORWARD_MS)).toMatchObject({ ok: true, filename: "first.mkv", offsetSeconds: 6 });
    });

    it("picks the nearest following file, not a later one", () => {
      const later = candidate({ filename: "later.mkv", startMs: START + 200_000 });
      expect(selectPlaybackSegment([later, next, first], inTheGap, FORWARD_MS)).toMatchObject({ ok: true, filename: "next.mkv" });
    });

    it("still says no recording when the next file is further away than forwardMs", () => {
      const distant = candidate({ filename: "distant.mkv", startMs: inTheGap + FORWARD_MS + 1 });
      expect(selectPlaybackSegment([first, distant], inTheGap, FORWARD_MS)).toEqual({ ok: false, reason: "no-recording" });
    });

    it("says still-recording when the following file is the one being written", () => {
      expect(selectPlaybackSegment([first, candidate({ filename: "live.mkv", startMs: START + 90_000, sizeBytes: 0 })], inTheGap, FORWARD_MS)).toEqual({ ok: false, reason: "still-recording" });
    });

    it("keeps the exact-instant behaviour when forwardMs is left at its default", () => {
      expect(selectPlaybackSegment([first, next], inTheGap)).toEqual({ ok: false, reason: "no-recording" });
    });
  });

  it("rejects a non-finite instant rather than resolving something arbitrary", () => {
    expect(() => selectPlaybackSegment([candidate()], Number.NaN)).toThrow(/invalid playback instant/);
  });
});
