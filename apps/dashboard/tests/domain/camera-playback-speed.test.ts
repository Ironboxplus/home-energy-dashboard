import { describe, expect, it } from "vitest";
import { PLAYBACK_SPEEDS, playbackSpeedButtonLabel, streamPlanFor } from "@/domain/camera/playback-speed";

describe("playback speeds", () => {
  it("offers 1x, 2x, 4x, 10x and 100x", () => {
    expect([...PLAYBACK_SPEEDS]).toEqual([1, 2, 4, 10, 100]);
  });

  it("plays 1x and 2x as a speed-1 stream of the preferred variant, faster in the <video>", () => {
    expect(streamPlanFor(1, "copy")).toEqual({ variant: "copy", streamSpeed: 1, playbackRate: 1 });
    expect(streamPlanFor(2, "copy")).toEqual({ variant: "copy", streamSpeed: 1, playbackRate: 2 });
    expect(streamPlanFor(2, "h264")).toEqual({ variant: "h264", streamSpeed: 1, playbackRate: 2 });
  });

  it("asks the server for h264 frame skipping at 4x and 10x, played at rate 1", () => {
    expect(streamPlanFor(4, "copy")).toEqual({ variant: "h264", streamSpeed: 4, playbackRate: 1 });
    expect(streamPlanFor(10, "h264")).toEqual({ variant: "h264", streamSpeed: 10, playbackRate: 1 });
    expect(streamPlanFor(100, "copy")).toEqual({ variant: "h264", streamSpeed: 100, playbackRate: 1 });
  });

  it("labels the button with the word at normal speed and the rate otherwise", () => {
    expect(playbackSpeedButtonLabel(1)).toBe("倍速");
    expect(playbackSpeedButtonLabel(10)).toBe("10×");
  });
});
