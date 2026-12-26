import { describe, expect, it } from "vitest";
import { fractionAlongQuarterTurnedBar } from "@/features/camera/hooks/use-camera-fullscreen";

// The cover on an upright phone (coverViewportStyle): the container sits at
// left = viewport width, top = 0, and is turned 90deg clockwise about its own
// top-left corner. A point (x, y) on the container's own axes therefore lands
// on the screen at (viewportWidth - y, x).
const VIEWPORT = { width: 360, height: 780 };
function toScreen(local: { x: number; y: number }): { clientX: number; clientY: number } {
  return { clientX: VIEWPORT.width - local.y, clientY: local.x };
}

// The progress bar along the bottom of the turned picture: 44 px tall, from
// local x = 60 (after the pause button) to x = 640 (before the clock).
const BAR = { start: 60, end: 640, top: VIEWPORT.width - 52, height: 44 };
function screenBoxOfBar() {
  const corners = [
    toScreen({ x: BAR.start, y: BAR.top }),
    toScreen({ x: BAR.end, y: BAR.top + BAR.height }),
  ];
  const top = Math.min(...corners.map((corner) => corner.clientY));
  const bottom = Math.max(...corners.map((corner) => corner.clientY));
  return { top, height: bottom - top };
}

describe("a drag along the quarter-turned fullscreen progress bar", () => {
  it("follows the finger: further along the bar is later in the recording", () => {
    const box = screenBoxOfBar();
    const along = (localX: number) => fractionAlongQuarterTurnedBar(toScreen({ x: localX, y: BAR.top + 22 }).clientY, box);

    expect(along(BAR.start)).toBe(0);
    expect(along(BAR.end)).toBe(1);
    expect(along((BAR.start + BAR.end) / 2)).toBeCloseTo(0.5, 6);
    expect(along(200)).toBeLessThan(along(400));
  });

  it("ignores how far across the bar the finger is -- that is the axis the screen's clientX measures", () => {
    const box = screenBoxOfBar();
    const atTopEdge = fractionAlongQuarterTurnedBar(toScreen({ x: 300, y: BAR.top }).clientY, box);
    const atBottomEdge = fractionAlongQuarterTurnedBar(toScreen({ x: 300, y: BAR.top + BAR.height }).clientY, box);
    expect(atTopEdge).toBe(atBottomEdge);
  });

  it("clamps a finger that slides off either end, and a box with no length", () => {
    const box = screenBoxOfBar();
    expect(fractionAlongQuarterTurnedBar(toScreen({ x: BAR.start - 30, y: BAR.top }).clientY, box)).toBe(0);
    expect(fractionAlongQuarterTurnedBar(toScreen({ x: BAR.end + 30, y: BAR.top }).clientY, box)).toBe(1);
    expect(fractionAlongQuarterTurnedBar(100, { top: 100, height: 0 })).toBe(0);
  });
});
