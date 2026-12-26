import { describe, expect, it } from "vitest";
import { gapJumpTarget, landingTarget } from "@/domain/camera/buffer-gap";

const ranges = [[0, 10], [12.5, 30]] as const;

describe("landingTarget", () => {
  it("keeps a target that is already buffered", () => {
    expect(landingTarget(ranges, 5, false)).toBe(5);
    expect(landingTarget(ranges, 12.5, true)).toBe(12.5);
  });

  it("moves a target in a hole (or before everything) to the next range: a sequential stream never fills it", () => {
    expect(landingTarget(ranges, 11, false)).toBe(12.5);
    expect(landingTarget([[2, 5]], 0.5, false)).toBe(2);
  });

  it("waits for more media while the stream is still arriving", () => {
    expect(landingTarget(ranges, 45, false)).toBeNull();
    expect(landingTarget([], 3, true)).toBeNull();
  });

  it("settles just inside the end of the last range once everything has been buffered", () => {
    expect(landingTarget(ranges, 45, true)).toBeCloseTo(29.9, 6);
    expect(landingTarget([[0, 0.05]], 3, true)).toBe(0);
  });
});

describe("gapJumpTarget", () => {
  it("jumps to the start of the next range when playback stands at the end of a range", () => {
    expect(gapJumpTarget(ranges, 10)).toBe(12.5);
    expect(gapJumpTarget(ranges, 9.97)).toBe(12.5);
    expect(gapJumpTarget(ranges, 9.93)).toBe(12.5);
    expect(gapJumpTarget(ranges, 9.8)).toBe(12.5);
  });

  it("jumps from the middle of a hole too", () => {
    expect(gapJumpTarget(ranges, 11)).toBe(12.5);
  });

  it("stays put inside a range, and when no range lies ahead", () => {
    expect(gapJumpTarget(ranges, 5)).toBeNull();
    expect(gapJumpTarget(ranges, 9.7)).toBeNull();
    expect(gapJumpTarget(ranges, 20)).toBeNull();
    expect(gapJumpTarget(ranges, 30)).toBeNull();
    expect(gapJumpTarget([], 3)).toBeNull();
  });
});
