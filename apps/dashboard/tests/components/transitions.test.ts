import { describe, expect, it } from "vitest";
import { MOTION_EASE, MOTION_TWEEN_MS, motionTransition, staggerDelay } from "@/components/motion/transitions";

// Pure-function unit coverage for the shared motion vocabulary (canonical
// cross-package contract per the coordinator's anti-duplication brief).
// The React components built on top of these (AnimatedNumber, StaggerReveal)
// are exercised in Playwright instead — this project's vitest config runs in
// a DOM-less node environment and only includes *.ts (never *.tsx).
describe("motionTransition (shared 300ms tween/morph language)", () => {
  it("returns the 300ms tween with the app's existing morph ease when motion is allowed", () => {
    expect(motionTransition(false)).toEqual({ type: "tween", duration: MOTION_TWEEN_MS / 1000, ease: MOTION_EASE });
  });

  it("collapses to an instant duration-0 snap under prefers-reduced-motion", () => {
    expect(motionTransition(true)).toEqual({ duration: 0 });
  });

  it("MOTION_TWEEN_MS matches the pre-existing 0.3s morph duration used elsewhere in the app", () => {
    expect(MOTION_TWEEN_MS).toBe(300);
  });
});

describe("staggerDelay (per-index reveal delay for scrolling month/day blocks)", () => {
  it("increases with index when motion is allowed", () => {
    const first = staggerDelay(0, false);
    const second = staggerDelay(1, false);
    const tenth = staggerDelay(10, false);
    expect(second).toBeGreaterThan(first);
    expect(tenth).toBeGreaterThan(second);
  });

  it("is always 0 under prefers-reduced-motion regardless of index", () => {
    expect(staggerDelay(0, true)).toBe(0);
    expect(staggerDelay(30, true)).toBe(0);
  });

  it("caps the delay so a long list (e.g. a 31-day month) never grows an absurd tail delay", () => {
    const capped = staggerDelay(1000, false);
    expect(capped).toBeLessThanOrEqual(500);
    expect(staggerDelay(1000, false)).toBe(staggerDelay(200, false));
  });
});
