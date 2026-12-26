import { describe, expect, it } from "vitest";
import { agentDvrThumbnailPath, fallbackVisitThumbnails } from "@/domain/camera/visit-thumbnail-fallback";

const T0 = Date.UTC(2026, 8, 27, 6, 0, 0);
const sec = (seconds: number) => seconds * 1_000;

function segment(offsetSeconds: number, name: string, lengthSeconds = 16) {
  return { start: T0 + sec(offsetSeconds), end: T0 + sec(offsetSeconds + lengthSeconds), filename: name };
}

describe("agentDvrThumbnailPath", () => {
  it("points at Agent DVR's own full-size frame for the segment", () => {
    expect(agentDvrThumbnailPath("2_2026-09-27_23-49-57_103.mkv")).toBe("thumbs/2_2026-09-27_23-49-57_103_large.jpg");
  });

  it("refuses anything that is not a bare recording filename", () => {
    for (const bad of ["", "noextension", ".mkv", "../x.mkv", "sub/x.mkv", "sub\\x.mkv"]) {
      expect(agentDvrThumbnailPath(bad), bad).toBeNull();
    }
  });
});

describe("fallbackVisitThumbnails", () => {
  it("gives each visit its first segment's frame, keyed by the visit's start", () => {
    // Two visits: 0s + 60s together, then one 30 minutes later.
    const segments = [segment(60, "b.mkv"), segment(0, "a.mkv"), segment(1_800, "c.mkv")];
    expect(fallbackVisitThumbnails(segments, new Set())).toEqual([
      { start: T0, path: "thumbs/a_large.jpg" },
      { start: T0 + sec(1_800), path: "thumbs/c_large.jpg" },
    ]);
  });

  it("leaves a visit that already has a described frame alone", () => {
    const segments = [segment(0, "a.mkv"), segment(1_800, "c.mkv")];
    expect(fallbackVisitThumbnails(segments, new Set([T0]))).toEqual([{ start: T0 + sec(1_800), path: "thumbs/c_large.jpg" }]);
  });

  it("skips a visit whose first segment has no usable filename", () => {
    expect(fallbackVisitThumbnails([segment(0, "../escape.mkv")], new Set())).toEqual([]);
  });
});
