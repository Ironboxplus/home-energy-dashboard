import { describe, expect, it } from "vitest";
import {
  DEFAULT_FIRST_FRAME_WATCHDOG_CONFIG,
  evaluateFirstFrameWatchdog,
  type FirstFrameSample,
} from "@/domain/camera/first-frame-watchdog";

// Every fixture below is built from the three real failure modes measured on
// 2026-09-08 (PLAN_CAMERA.md §9.2 point 8 and §10), not from invented shapes:
// a stream delivered but undecodable (profile mismatch), a session accepted
// with a dead pipeline behind it, and a slow-but-healthy start that must not
// be called broken. getStats() counters are cumulative, so each fixture is a
// plausible cumulative sequence -- the same shape the real caller supplies.

function sample(atMs: number, bytesReceived: number, framesDecoded: number): FirstFrameSample {
  return { atMs, bytesReceived, framesDecoded };
}

const BUDGET = DEFAULT_FIRST_FRAME_WATCHDOG_CONFIG.firstFrameBudgetMs;

describe("evaluateFirstFrameWatchdog", () => {
  it("reports insufficient evidence for an empty window rather than failing a connection that has not started", () => {
    expect(evaluateFirstFrameWatchdog([])).toEqual({ action: "none", reason: "insufficient-samples" });
  });

  it("keeps waiting while inside the budget, even with bytes arriving and nothing decoded yet", () => {
    // The measured p90 is 1315ms and the worst real observation 1666ms, so
    // this window is a normal slow start, not a fault.
    const window = [sample(0, 0, 0), sample(1000, 40_000, 0), sample(2000, 90_000, 0)];
    expect(evaluateFirstFrameWatchdog(window)).toEqual({ action: "none", reason: "within-budget" });
  });

  it("stops acting once any frame has decoded, even if later samples add none", () => {
    // Ongoing degradation after a successful start belongs to
    // evaluateRungSelection, not here.
    const window = [sample(0, 0, 0), sample(1000, 40_000, 1), sample(BUDGET + 5000, 40_000, 1)];
    expect(evaluateFirstFrameWatchdog(window)).toEqual({ action: "none", reason: "decoding" });
  });

  it("fails with bytes-without-frames when the stream is delivered but never decodes", () => {
    // The measured §9.2 point 8 mode: go2rtc answers 201 for an H.264 profile
    // it does not actually send, so bytes flow and the decoder rejects all of
    // them. framesDecoded never leaves 0 while bytesReceived climbs.
    const window = [sample(0, 0, 0), sample(2500, 120_000, 0), sample(BUDGET + 1, 260_000, 0)];
    expect(evaluateFirstFrameWatchdog(window)).toEqual({ action: "fail", reason: "bytes-without-frames" });
  });

  it("fails with no-bytes when signalling succeeded but nothing was ever sent", () => {
    // The measured camd mode: WHEP returns 201 and ICE reaches connected with
    // a dead pump behind it, so not one byte ever arrives.
    const window = [sample(0, 0, 0), sample(2500, 0, 0), sample(BUDGET + 1, 0, 0)];
    expect(evaluateFirstFrameWatchdog(window)).toEqual({ action: "fail", reason: "no-bytes" });
  });

  it("distinguishes the two failures by whether bytes EVER arrived, not by the latest interval", () => {
    // Bytes arrived early and then stopped entirely (the AU-pump freeze
    // shape). That is still "delivered but undecodable" evidence, not "never
    // sent" -- the far end demonstrably had a live path to us.
    const window = [sample(0, 0, 0), sample(2500, 80_000, 0), sample(BUDGET + 1, 80_000, 0)];
    expect(evaluateFirstFrameWatchdog(window)).toEqual({ action: "fail", reason: "bytes-without-frames" });
  });

  it("does not fail a window whose clock went backwards -- that window spans a reset and cannot be timed", () => {
    const window = [sample(10_000, 50_000, 0), sample(0, 0, 0)];
    expect(evaluateFirstFrameWatchdog(window)).toEqual({ action: "none", reason: "insufficient-samples" });
  });

  it("uses the caller's budget when one is supplied", () => {
    const window = [sample(0, 0, 0), sample(1200, 60_000, 0)];
    expect(evaluateFirstFrameWatchdog(window, { firstFrameBudgetMs: 1000 })).toEqual({
      action: "fail",
      reason: "bytes-without-frames",
    });
    expect(evaluateFirstFrameWatchdog(window, { firstFrameBudgetMs: 30_000 })).toEqual({
      action: "none",
      reason: "within-budget",
    });
  });

  it("treats a single sample as still within budget, never as a failure", () => {
    expect(evaluateFirstFrameWatchdog([sample(0, 0, 0)])).toEqual({ action: "none", reason: "within-budget" });
  });
});
