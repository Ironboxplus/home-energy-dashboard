import { describe, expect, it } from "vitest";
import { gapJumpTarget } from "@/domain/camera/buffer-gap";

const ranges = [[0, 10], [12.5, 30]] as const;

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
